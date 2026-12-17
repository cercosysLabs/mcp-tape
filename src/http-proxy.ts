import * as http from "node:http";
import * as https from "node:https";
import {
  buildChaosFailureResponse,
  corruptResponsePayload,
  resolveChaosForCall,
  shouldInjectFailure,
  sleep,
} from "./chaos.js";
import {
  extractToolName,
  isNotification,
  isRequest,
  isResponse,
} from "./jsonrpc.js";
import { StderrLogger } from "./logger.js";
import { RetryLoopDetector } from "./retry-loop.js";
import { TapeRecorder, TapeReplayer } from "./tape.js";
import type {
  HttpProxyOptions,
  InjectedFault,
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  LoopDetectionEvent,
} from "./types.js";

export function resolveTargetUrl(targetBase: string, incomingUrl = "/"): URL {
  const base = new URL(targetBase);
  const incoming = new URL(incomingUrl, "http://localhost");

  const basePath = base.pathname.replace(/\/+$/, "");
  const reqPath = incoming.pathname;

  if (reqPath === "/" || reqPath === "") {
    base.pathname = basePath || "/";
  } else if (basePath && (reqPath === basePath || reqPath.startsWith(basePath + "/"))) {
    base.pathname = reqPath;
  } else {
    base.pathname = `${basePath}${reqPath.startsWith("/") ? "" : "/"}${reqPath}`;
  }

  if (incoming.search) {
    base.search = incoming.search;
  }
  return base;
}

function copySafeHeaders(
  headers: http.IncomingHttpHeaders,
  overrides: Record<string, string> = {}
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      lower === "host" ||
      lower === "connection" ||
      lower === "content-length" ||
      lower === "transfer-encoding"
    ) {
      continue;
    }
    result[key] = value;
  }
  for (const [k, v] of Object.entries(overrides)) {
    result[k] = v;
  }
  return result;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJsonResponse(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string | string[]> = {}
): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(json)),
  });
  res.end(json);
}

interface ParsedSseBlock {
  rawLines: string[];
  dataPayload: string;
}

function parseSseBlock(blockText: string): ParsedSseBlock {
  const lines = blockText.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  return {
    rawLines: lines,
    dataPayload: dataLines.join("\n"),
  };
}

function rebuildSseBlockWithData(rawLines: string[], newData: string): string {
  const outLines: string[] = [];
  let replaced = false;
  for (const line of rawLines) {
    if (line.startsWith("data:")) {
      if (!replaced) {
        outLines.push(`data: ${newData}`);
        replaced = true;
      }
    } else {
      outLines.push(line);
    }
  }
  if (!replaced) {
    outLines.push(`data: ${newData}`);
  }
  return outLines.join("\n") + "\n\n";
}

function forwardRawRequest(
  targetUrl: URL,
  method: string,
  headers: http.IncomingHttpHeaders,
  body: Buffer | null
): Promise<http.IncomingMessage> {
  const lib = targetUrl.protocol === "https:" ? https : http;
  const outHeaders = copySafeHeaders(headers);
  if (body !== null) {
    outHeaders["content-length"] = String(body.length);
  }

  return new Promise((resolve, reject) => {
    const upstreamReq = lib.request(
      targetUrl,
      {
        method,
        headers: outHeaders,
      },
      (upstreamRes) => resolve(upstreamRes)
    );
    upstreamReq.on("error", reject);
    if (body !== null && body.length > 0) {
      upstreamReq.write(body);
    }
    upstreamReq.end();
  });
}

export interface RunningHttpProxy {
  server: http.Server;
  url: string;
  done: Promise<number>;
  close: () => Promise<void>;
}

export async function startHttpProxy(
  options: HttpProxyOptions
): Promise<RunningHttpProxy> {
  const logger = new StderrLogger(options.verbose);
  const recorder = options.recordPath
    ? new TapeRecorder(options.recordPath, {
        transport: "http",
        targetUrl: options.targetUrl,
      })
    : null;
  const replayer = options.replayPath
    ? new TapeReplayer(options.replayPath)
    : null;
  const loopDetector =
    options.maxRetries !== undefined
      ? new RetryLoopDetector(options.maxRetries, options.retryWindowMs)
      : null;

  if (!replayer && !options.targetUrl) {
    throw new Error(
      "Missing --target <url>. Usage: mcp-tape http-proxy --target <url> [--port <port>]"
    );
  }

  const flushRecorder = () => {
    if (!recorder) return;
    try {
      recorder.flush();
    } catch (err) {
      logger.error(`Failed to write tape file: ${(err as Error).message}`);
    }
  };

  let resolveDone!: (code: number) => void;
  let finished = false;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const finishWithCode = (code: number) => {
    if (finished) return;
    finished = true;
    flushRecorder();
    server.close(() => {
      resolveDone(code);
    });
    // Ensure keep-alive sockets don't block shutdown
    server.closeAllConnections?.();
  };

  const triggerLoopAbort = (
    loopEvent: LoopDetectionEvent,
    reqId: JsonRpcRequest["id"],
    res: http.ServerResponse
  ) => {
    logger.error(loopEvent.message);
    if (recorder) {
      recorder.setLoopDetected(loopEvent);
      flushRecorder();
    }
    sendJsonResponse(res, 429, {
      jsonrpc: "2.0",
      id: reqId,
      error: {
        code: -32005,
        message: loopEvent.message,
        data: loopEvent,
      },
    });
    setImmediate(() => finishWithCode(1));
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers": "content-type, accept, mcp-session-id, authorization",
      });
      res.end();
      return;
    }

    try {
      if (method !== "POST") {
        if (!options.targetUrl) {
          sendJsonResponse(res, 404, {
            error: "No upstream --target configured in replay mode for non-POST request",
          });
          return;
        }
        const targetUrl = resolveTargetUrl(options.targetUrl, req.url);
        const upstreamRes = await forwardRawRequest(
          targetUrl,
          method,
          req.headers,
          null
        );
        const resHeaders = copySafeHeaders(upstreamRes.headers);
        res.writeHead(upstreamRes.statusCode ?? 200, resHeaders);

        const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
        if (contentType.includes("text/event-stream")) {
          let sseBuffer = "";
          upstreamRes.on("data", (chunk: Buffer) => {
            res.write(chunk);
            sseBuffer += chunk.toString("utf8");
            let sepIdx = sseBuffer.search(/\r?\n\r?\n/);
            while (sepIdx !== -1) {
              const blockText = sseBuffer.slice(0, sepIdx);
              const matchLen = sseBuffer.slice(sepIdx).match(/^\r?\n\r?\n/)![0].length;
              sseBuffer = sseBuffer.slice(sepIdx + matchLen);
              const { dataPayload } = parseSseBlock(blockText);
              if (dataPayload.trim()) {
                try {
                  const parsed = JSON.parse(dataPayload) as JsonRpcMessage;
                  if (isNotification(parsed)) {
                    logger.logRequest({
                      direction: "S->C",
                      id: undefined,
                      method: parsed.method,
                      message: parsed,
                      isNotification: true,
                    });
                    if (recorder) {
                      recorder.record({
                        id: null,
                        method: parsed.method,
                        kind: "notification",
                        direction: "server->client",
                        transport: "http",
                        timestamp: new Date().toISOString(),
                        durationMs: 0,
                        request: parsed,
                        faults: [],
                      });
                      flushRecorder();
                    }
                  }
                } catch {
                  // Non-JSON SSE event (e.g. legacy MCP endpoint event)
                }
              }
              sepIdx = sseBuffer.search(/\r?\n\r?\n/);
            }
          });
          upstreamRes.on("end", () => res.end());
          upstreamRes.on("error", () => res.end());
        } else {
          upstreamRes.pipe(res);
        }
        return;
      }

      // POST handler
      const rawBody = await readBody(req);
      let parsedMsg: JsonRpcMessage | null = null;
      try {
        const candidate = JSON.parse(rawBody.toString("utf8")) as unknown;
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsedMsg = candidate as JsonRpcMessage;
        }
      } catch {
        parsedMsg = null;
      }

      if (!parsedMsg || (!isRequest(parsedMsg) && !isNotification(parsedMsg))) {
        if (!options.targetUrl) {
          sendJsonResponse(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Invalid JSON-RPC payload" },
          });
          return;
        }
        const targetUrl = resolveTargetUrl(options.targetUrl, req.url);
        const upstreamRes = await forwardRawRequest(
          targetUrl,
          "POST",
          req.headers,
          rawBody
        );
        res.writeHead(upstreamRes.statusCode ?? 200, copySafeHeaders(upstreamRes.headers));
        upstreamRes.pipe(res);
        return;
      }

      if (isNotification(parsedMsg)) {
        logger.logRequest({
          direction: "C->S",
          id: undefined,
          method: parsedMsg.method,
          message: parsedMsg,
          isNotification: true,
        });
        if (recorder) {
          recorder.record({
            id: null,
            method: parsedMsg.method,
            kind: "notification",
            direction: "client->server",
            transport: "http",
            timestamp: new Date().toISOString(),
            durationMs: 0,
            request: parsedMsg,
            faults: [],
          });
          flushRecorder();
        }
        if (replayer) {
          res.writeHead(202, { "content-length": "0" });
          res.end();
          return;
        }
        const targetUrl = resolveTargetUrl(options.targetUrl!, req.url);
        const upstreamRes = await forwardRawRequest(
          targetUrl,
          "POST",
          req.headers,
          rawBody
        );
        res.writeHead(upstreamRes.statusCode ?? 202, copySafeHeaders(upstreamRes.headers));
        upstreamRes.pipe(res);
        return;
      }

      // JSON-RPC Request
      const jsonReq = parsedMsg;
      const toolName = extractToolName(jsonReq);
      const startedAt = Date.now();
      const timestamp = new Date().toISOString();

      logger.logRequest({
        direction: "C->S",
        id: jsonReq.id,
        method: jsonReq.method,
        toolName,
        message: jsonReq,
      });

      if (loopDetector) {
        const loopEvent = loopDetector.check(jsonReq);
        if (loopEvent) {
          triggerLoopAbort(loopEvent, jsonReq.id, res);
          return;
        }
      }

      const chaosRule = resolveChaosForCall(jsonReq.method, toolName, options.chaos);

      if (shouldInjectFailure(chaosRule)) {
        const { response: failResp, fault } = buildChaosFailureResponse(
          jsonReq.id,
          jsonReq.method,
          toolName,
          chaosRule.errorCode
        );
        const faults: InjectedFault[] = [fault];
        if (chaosRule.delayMs > 0) {
          await sleep(chaosRule.delayMs);
          faults.push({
            kind: "delay",
            delayMs: chaosRule.delayMs,
            detail: `Added ${chaosRule.delayMs}ms artificial latency`,
          });
        }
        const durationMs = Date.now() - startedAt;
        logger.logResponse({
          direction: "S->C",
          id: jsonReq.id,
          method: jsonReq.method,
          toolName,
          durationMs,
          response: failResp,
          faults,
          replayed: Boolean(replayer),
        });
        if (recorder) {
          recorder.record({
            id: jsonReq.id,
            method: jsonReq.method,
            toolName,
            kind: "request",
            direction: "client->server",
            transport: "http",
            timestamp,
            durationMs,
            request: jsonReq,
            response: failResp,
            replayed: Boolean(replayer) || undefined,
            faults,
          });
          flushRecorder();
        }
        sendJsonResponse(res, 200, failResp);
        return;
      }

      if (replayer) {
        const matched = replayer.match(jsonReq);
        let finalResp: JsonRpcResponse = matched
          ? matched.response
          : {
              jsonrpc: "2.0",
              id: jsonReq.id,
              error: {
                code: -32004,
                message: `[mcp-tape replay] No recorded entry matching ${jsonReq.method}${
                  toolName ? ` (${toolName})` : ""
                }`,
              },
            };
        const faults: InjectedFault[] = [];
        if (matched) {
          if (chaosRule.delayMs > 0) {
            await sleep(chaosRule.delayMs);
            faults.push({
              kind: "delay",
              delayMs: chaosRule.delayMs,
              detail: `Added ${chaosRule.delayMs}ms artificial latency`,
            });
          }
          if (chaosRule.corruptJson && finalResp.error === undefined) {
            const corrupted = corruptResponsePayload(finalResp);
            finalResp = corrupted.response;
            faults.push(corrupted.fault);
          }
        }
        const durationMs = Date.now() - startedAt;
        logger.logResponse({
          direction: "S->C",
          id: jsonReq.id,
          method: jsonReq.method,
          toolName,
          durationMs,
          response: finalResp,
          faults,
          replayed: true,
        });
        if (recorder) {
          recorder.record({
            id: jsonReq.id,
            method: jsonReq.method,
            toolName,
            kind: "request",
            direction: "client->server",
            transport: "http",
            timestamp,
            durationMs,
            request: jsonReq,
            response: finalResp,
            replayed: true,
            faults,
          });
          flushRecorder();
        }
        sendJsonResponse(res, 200, finalResp);
        return;
      }

      // Live upstream forwarding
      const targetUrl = resolveTargetUrl(options.targetUrl!, req.url);
      const upstreamRes = await forwardRawRequest(
        targetUrl,
        "POST",
        req.headers,
        rawBody
      );
      const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
      const upstreamStatus = upstreamRes.statusCode ?? 200;
      const upstreamHeaders = copySafeHeaders(upstreamRes.headers);

      if (contentType.includes("text/event-stream")) {
        const faults: InjectedFault[] = [];
        if (chaosRule.delayMs > 0) {
          await sleep(chaosRule.delayMs);
          faults.push({
            kind: "delay",
            delayMs: chaosRule.delayMs,
            detail: `Added ${chaosRule.delayMs}ms artificial latency`,
          });
        }

        res.writeHead(upstreamStatus, {
          ...upstreamHeaders,
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });

        let sseBuffer = "";
        let recordedPrimary = false;

        const processBlock = (blockText: string) => {
          const { rawLines, dataPayload } = parseSseBlock(blockText);
          if (!dataPayload.trim()) {
            res.write(blockText + "\n\n");
            return;
          }

          let parsedData: JsonRpcMessage | null = null;
          try {
            parsedData = JSON.parse(dataPayload) as JsonRpcMessage;
          } catch {
            parsedData = null;
          }

          if (parsedData && isResponse(parsedData) && parsedData.id === jsonReq.id) {
            let finalResp = parsedData;
            const blockFaults = [...faults];
            if (chaosRule.corruptJson && finalResp.error === undefined) {
              const corrupted = corruptResponsePayload(finalResp);
              finalResp = corrupted.response;
              blockFaults.push(corrupted.fault);
            }
            const durationMs = Date.now() - startedAt;
            logger.logResponse({
              direction: "S->C",
              id: jsonReq.id,
              method: jsonReq.method,
              toolName,
              durationMs,
              response: finalResp,
              faults: blockFaults,
            });
            if (recorder) {
              recorder.record({
                id: jsonReq.id,
                method: jsonReq.method,
                toolName,
                kind: "request",
                direction: "client->server",
                transport: "http",
                timestamp,
                durationMs,
                request: jsonReq,
                response: finalResp,
                faults: blockFaults,
              });
              flushRecorder();
            }
            recordedPrimary = true;
            res.write(rebuildSseBlockWithData(rawLines, JSON.stringify(finalResp)));
            return;
          }

          if (parsedData && isNotification(parsedData)) {
            logger.logRequest({
              direction: "S->C",
              id: undefined,
              method: parsedData.method,
              message: parsedData,
              isNotification: true,
            });
          }

          res.write(blockText + "\n\n");
        };

        upstreamRes.on("data", (chunk: Buffer) => {
          sseBuffer += chunk.toString("utf8");
          let sepIdx = sseBuffer.search(/\r?\n\r?\n/);
          while (sepIdx !== -1) {
            const blockText = sseBuffer.slice(0, sepIdx);
            const matchLen = sseBuffer.slice(sepIdx).match(/^\r?\n\r?\n/)![0].length;
            sseBuffer = sseBuffer.slice(sepIdx + matchLen);
            processBlock(blockText);
            sepIdx = sseBuffer.search(/\r?\n\r?\n/);
          }
        });

        upstreamRes.on("end", () => {
          if (sseBuffer.trim().length > 0) {
            processBlock(sseBuffer.replace(/\r?\n+$/, ""));
            sseBuffer = "";
          }
          if (!recordedPrimary && recorder) {
            recorder.record({
              id: jsonReq.id,
              method: jsonReq.method,
              toolName,
              kind: "request",
              direction: "client->server",
              transport: "http",
              timestamp,
              durationMs: Date.now() - startedAt,
              request: jsonReq,
              faults,
            });
            flushRecorder();
          }
          res.end();
        });

        upstreamRes.on("error", (err) => {
          logger.error(`Upstream SSE error: ${err.message}`);
          res.end();
        });
        return;
      }

      // Standard JSON HTTP response
      const upstreamChunks: Buffer[] = [];
      for await (const chunk of upstreamRes) {
        upstreamChunks.push(chunk as Buffer);
      }
      const upstreamBody = Buffer.concat(upstreamChunks);
      const faults: InjectedFault[] = [];

      if (chaosRule.delayMs > 0) {
        await sleep(chaosRule.delayMs);
        faults.push({
          kind: "delay",
          delayMs: chaosRule.delayMs,
          detail: `Added ${chaosRule.delayMs}ms artificial latency`,
        });
      }

      let parsedResp: JsonRpcResponse | null = null;
      try {
        const candidate = JSON.parse(upstreamBody.toString("utf8")) as JsonRpcMessage;
        if (candidate && isResponse(candidate)) {
          parsedResp = candidate;
        }
      } catch {
        parsedResp = null;
      }

      if (parsedResp) {
        let finalResp = parsedResp;
        if (chaosRule.corruptJson && finalResp.error === undefined) {
          const corrupted = corruptResponsePayload(finalResp);
          finalResp = corrupted.response;
          faults.push(corrupted.fault);
        }
        const durationMs = Date.now() - startedAt;
        logger.logResponse({
          direction: "S->C",
          id: jsonReq.id,
          method: jsonReq.method,
          toolName,
          durationMs,
          response: finalResp,
          faults,
        });
        if (recorder) {
          recorder.record({
            id: jsonReq.id,
            method: jsonReq.method,
            toolName,
            kind: "request",
            direction: "client->server",
            transport: "http",
            timestamp,
            durationMs,
            request: jsonReq,
            response: finalResp,
            faults,
          });
          flushRecorder();
        }
        sendJsonResponse(res, upstreamStatus, finalResp, upstreamHeaders);
        return;
      }

      // Non-JSON-RPC upstream body passthrough
      res.writeHead(upstreamStatus, {
        ...upstreamHeaders,
        "content-length": String(upstreamBody.length),
      });
      res.end(upstreamBody);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`HTTP proxy error: ${msg}`);
      if (!res.headersSent) {
        sendJsonResponse(res, 502, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32002, message: `[mcp-tape http-proxy] Upstream error: ${msg}` },
        });
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : options.port;
  const listenUrl = `http://127.0.0.1:${actualPort}`;

  const mode = replayer ? "replay" : recorder ? "record" : "proxy";
  logger.banner({
    mode,
    transport: "http",
    listenUrl,
    targetUrl: options.targetUrl,
    recordPath: options.recordPath,
    replayPath: options.replayPath,
    maxRetries: options.maxRetries,
    chaos: options.chaos,
  });

  const onSig = () => finishWithCode(0);
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  void done.finally(() => {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
  });

  return {
    server,
    url: listenUrl,
    done,
    close: async () => {
      finishWithCode(0);
      await done;
    },
  };
}
