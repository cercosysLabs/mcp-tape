import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  attachJsonRpcReader,
  extractToolName,
  isNotification,
  isRequest,
  isResponse,
  writeJsonRpcLine,
} from "./jsonrpc.js";
import {
  buildChaosFailureResponse,
  corruptResponsePayload,
  resolveChaosForCall,
  shouldInjectFailure,
  sleep,
  type ResolvedChaosRule,
} from "./chaos.js";
import { StderrLogger } from "./logger.js";
import { RetryLoopDetector } from "./retry-loop.js";
import { TapeRecorder, TapeReplayer } from "./tape.js";
import type {
  InjectedFault,
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  ProxyOptions,
} from "./types.js";

interface PendingRequest {
  req: JsonRpcRequest;
  method: string;
  toolName?: string;
  startedAt: number;
  timestamp: string;
  chaosRule: ResolvedChaosRule;
}

function idKey(id: unknown): string {
  return JSON.stringify(id);
}

export async function runProxy(options: ProxyOptions): Promise<number> {
  const logger = new StderrLogger(options.verbose);
  const recorder = options.recordPath
    ? new TapeRecorder(options.recordPath, {
        transport: "stdio",
        command: options.command,
      })
    : null;
  const replayer = options.replayPath
    ? new TapeReplayer(options.replayPath)
    : null;
  const loopDetector =
    options.maxRetries !== undefined
      ? new RetryLoopDetector(options.maxRetries, options.retryWindowMs)
      : null;

  const mode = replayer ? "replay" : recorder ? "record" : "proxy";
  logger.banner({
    mode,
    transport: "stdio",
    command: options.command,
    recordPath: options.recordPath,
    replayPath: options.replayPath,
    maxRetries: options.maxRetries,
    chaos: options.chaos,
  });

  if (!replayer && options.command.length === 0) {
    logger.error("No MCP server command provided. Usage: mcp-tape proxy [flags] -- <command...>");
    return 1;
  }

  let inFlightHandlers = 0;
  let stdinEnded = false;
  let childExited = replayer !== null;
  let childExitCode: number | null = replayer !== null ? 0 : null;
  let child: ChildProcessWithoutNullStreams | null = null;
  let finalized = false;

  const pendingClientRequests = new Map<string, PendingRequest>();
  const pendingServerRequests = new Map<string, PendingRequest>();

  let resolveDone!: (code: number) => void;
  const donePromise = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const flushRecorder = () => {
    if (!recorder) return;
    try {
      recorder.flush();
    } catch (err) {
      logger.error(`Failed to write tape file: ${(err as Error).message}`);
    }
  };

  const maybeFinish = () => {
    if (finalized) return;
    const allPendingClear =
      pendingClientRequests.size === 0 && pendingServerRequests.size === 0;

    if (replayer) {
      if (stdinEnded && inFlightHandlers === 0) {
        finalized = true;
        flushRecorder();
        resolveDone(0);
      }
      return;
    }

    if (childExited && inFlightHandlers === 0 && (stdinEnded || allPendingClear)) {
      finalized = true;
      flushRecorder();
      resolveDone(childExitCode ?? 0);
    }
  };

  const deliverResponseToClient = async (params: {
    pending: PendingRequest;
    baseResponse: JsonRpcResponse;
    faults: InjectedFault[];
    replayed: boolean;
    skipDelayAndCorrupt?: boolean;
  }) => {
    inFlightHandlers++;
    try {
      let response = params.baseResponse;
      const faults = [...params.faults];
      const rule = params.pending.chaosRule;

      if (!params.skipDelayAndCorrupt) {
        if (rule.delayMs > 0) {
          await sleep(rule.delayMs);
          faults.push({
            kind: "delay",
            delayMs: rule.delayMs,
            detail: `Added ${rule.delayMs}ms artificial latency`,
          });
        }

        if (rule.corruptJson && response.error === undefined) {
          const corrupted = corruptResponsePayload(response);
          response = corrupted.response;
          faults.push(corrupted.fault);
        }
      }

      if (finalized) return;

      const durationMs = Date.now() - params.pending.startedAt;
      writeJsonRpcLine(process.stdout, response);

      logger.logResponse({
        direction: "S->C",
        id: params.pending.req.id,
        method: params.pending.method,
        toolName: params.pending.toolName,
        durationMs,
        response,
        faults,
        replayed: params.replayed,
      });

      if (recorder) {
        recorder.record({
          id: params.pending.req.id,
          method: params.pending.method,
          toolName: params.pending.toolName,
          kind: "request",
          direction: "client->server",
          transport: "stdio",
          timestamp: params.pending.timestamp,
          durationMs,
          request: params.pending.req,
          response,
          replayed: params.replayed || undefined,
          faults,
        });
        flushRecorder();
      }
    } finally {
      inFlightHandlers--;
      maybeFinish();
    }
  };

  if (!replayer) {
    const [cmd, ...args] = options.command;
    child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    child.on("error", (err) => {
      logger.error(`Failed to start server "${cmd}": ${err.message}`);
      childExited = true;
      childExitCode = 1;
      maybeFinish();
    });

    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
    });

    attachJsonRpcReader(child.stdout, {
      onInvalidLine: (rawLine) => {
        logger.warn(`Non-JSON line from child stdout ignored: ${rawLine}`);
      },
      onMessage: (msg: JsonRpcMessage) => {
        if (finalized) return;
        if (isResponse(msg)) {
          const key = idKey(msg.id);
          const pending = pendingClientRequests.get(key);
          if (!pending) {
            writeJsonRpcLine(process.stdout, msg);
            return;
          }
          pendingClientRequests.delete(key);
          void deliverResponseToClient({
            pending,
            baseResponse: msg,
            faults: [],
            replayed: false,
          });
          return;
        }

        if (isRequest(msg)) {
          const toolName = extractToolName(msg);
          pendingServerRequests.set(idKey(msg.id), {
            req: msg,
            method: msg.method,
            toolName,
            startedAt: Date.now(),
            timestamp: new Date().toISOString(),
            chaosRule: { delayMs: 0, failRate: 0, corruptJson: false },
          });
          logger.logRequest({
            direction: "S->C",
            id: msg.id,
            method: msg.method,
            toolName,
            message: msg,
          });
          writeJsonRpcLine(process.stdout, msg);
          return;
        }

        if (isNotification(msg)) {
          logger.logRequest({
            direction: "S->C",
            id: undefined,
            method: msg.method,
            message: msg,
            isNotification: true,
          });
          if (recorder) {
            recorder.record({
              id: null,
              method: msg.method,
              kind: "notification",
              direction: "server->client",
              transport: "stdio",
              timestamp: new Date().toISOString(),
              durationMs: 0,
              request: msg,
              faults: [],
            });
            flushRecorder();
          }
          writeJsonRpcLine(process.stdout, msg);
        }
      },
    });

    child.on("close", (code, signal) => {
      if (!finalized) {
        if (signal) {
          logger.warn(`Child server exited via signal ${signal}`);
        } else {
          logger.info(`Child server exited with code ${code ?? 0}`);
        }
      }
      childExited = true;
      childExitCode = code ?? (signal ? 1 : 0);
      maybeFinish();
    });
  }

  attachJsonRpcReader(process.stdin, {
    onInvalidLine: (rawLine) => {
      logger.warn(`Invalid JSON-RPC from client stdin ignored: ${rawLine}`);
    },
    onMessage: (msg: JsonRpcMessage) => {
      if (finalized) return;

      if (isResponse(msg)) {
        const key = idKey(msg.id);
        const pending = pendingServerRequests.get(key);
        if (pending) {
          pendingServerRequests.delete(key);
          logger.logResponse({
            direction: "C->S",
            id: msg.id,
            method: pending.method,
            toolName: pending.toolName,
            durationMs: Date.now() - pending.startedAt,
            response: msg,
            faults: [],
          });
        }
        if (child && !child.stdin.writableEnded) {
          writeJsonRpcLine(child.stdin, msg);
        }
        return;
      }

      if (isRequest(msg)) {
        const toolName = extractToolName(msg);
        const chaosRule = resolveChaosForCall(msg.method, toolName, options.chaos);
        const pending: PendingRequest = {
          req: msg,
          method: msg.method,
          toolName,
          startedAt: Date.now(),
          timestamp: new Date().toISOString(),
          chaosRule,
        };

        logger.logRequest({
          direction: "C->S",
          id: msg.id,
          method: msg.method,
          toolName,
          message: msg,
        });

        if (loopDetector) {
          const loopEvent = loopDetector.check(msg);
          if (loopEvent) {
            logger.error(loopEvent.message);
            if (recorder) {
              recorder.setLoopDetected(loopEvent);
              flushRecorder();
            }
            writeJsonRpcLine(process.stdout, {
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32005,
                message: loopEvent.message,
                data: loopEvent,
              },
            });
            finalized = true;
            if (child && !childExited) {
              child.kill("SIGTERM");
            }
            resolveDone(1);
            return;
          }
        }

        if (shouldInjectFailure(chaosRule)) {
          const { response, fault } = buildChaosFailureResponse(
            msg.id,
            msg.method,
            toolName,
            chaosRule.errorCode
          );
          const faults: InjectedFault[] = [fault];
          inFlightHandlers++;
          void (async () => {
            try {
              if (chaosRule.delayMs > 0) {
                await sleep(chaosRule.delayMs);
                faults.push({
                  kind: "delay",
                  delayMs: chaosRule.delayMs,
                  detail: `Added ${chaosRule.delayMs}ms artificial latency`,
                });
              }
              await deliverResponseToClient({
                pending,
                baseResponse: response,
                faults,
                replayed: Boolean(replayer),
                skipDelayAndCorrupt: true,
              });
            } finally {
              inFlightHandlers--;
              maybeFinish();
            }
          })();
          return;
        }

        if (replayer) {
          const matched = replayer.match(msg);
          if (!matched) {
            const missResponse: JsonRpcResponse = {
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32004,
                message: `[mcp-tape replay] No recorded entry matching ${msg.method}${
                  toolName ? ` (${toolName})` : ""
                }`,
              },
            };
            void deliverResponseToClient({
              pending,
              baseResponse: missResponse,
              faults: [],
              replayed: true,
              skipDelayAndCorrupt: true,
            });
            return;
          }
          void deliverResponseToClient({
            pending,
            baseResponse: matched.response,
            faults: [],
            replayed: true,
          });
          return;
        }

        pendingClientRequests.set(idKey(msg.id), pending);
        if (child && !child.stdin.writableEnded) {
          writeJsonRpcLine(child.stdin, msg);
        }
        return;
      }

      if (isNotification(msg)) {
        logger.logRequest({
          direction: "C->S",
          id: undefined,
          method: msg.method,
          message: msg,
          isNotification: true,
        });
        if (recorder) {
          recorder.record({
            id: null,
            method: msg.method,
            kind: "notification",
            direction: "client->server",
            transport: "stdio",
            timestamp: new Date().toISOString(),
            durationMs: 0,
            request: msg,
            faults: [],
          });
          flushRecorder();
        }
        if (child && !child.stdin.writableEnded) {
          writeJsonRpcLine(child.stdin, msg);
        }
      }
    },
    onClose: () => {
      stdinEnded = true;
      if (child && !child.stdin.writableEnded) {
        child.stdin.end();
      }
      maybeFinish();
    },
  });

  const handleSignal = (sig: NodeJS.Signals) => {
    logger.warn(`Received ${sig}, flushing tape and shutting down...`);
    flushRecorder();
    if (child && !childExited) {
      child.kill(sig);
    } else if (!finalized) {
      finalized = true;
      resolveDone(0);
    }
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const exitCode = await donePromise;
  process.off("SIGINT", handleSignal);
  process.off("SIGTERM", handleSignal);
  return exitCode;
}
