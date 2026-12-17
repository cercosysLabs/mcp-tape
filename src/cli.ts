#!/usr/bin/env node

import { loadChaosConfig } from "./chaos.js";
import { startHttpProxy } from "./http-proxy.js";
import { runProxy } from "./proxy.js";
import { startViewer } from "./viewer.js";
import type { ChaosOptions, HttpProxyOptions, ProxyOptions } from "./types.js";

const VERSION = "0.2.0";

function printHelp(): void {
  process.stderr.write(`mcp-tape v${VERSION} — Charles Proxy for AI Agents & MCP

USAGE:
  mcp-tape proxy [options] -- <command...>
  mcp-tape proxy --replay <file.tape.json> [options]
  mcp-tape http-proxy --target <url> [--port <port>] [options]
  mcp-tape http-proxy --replay <file.tape.json> [--port <port>] [options]
  mcp-tape view <file.tape.json> [--port <port>]

COMMANDS:
  proxy       Intercept stdio MCP JSON-RPC traffic, inject chaos, or record/replay tapes
  http-proxy  Intercept Streamable HTTP & SSE MCP traffic on a local HTTP proxy port
  view        Launch the local dark-mode web viewer for a .tape.json file

SHARED PROXY OPTIONS (proxy & http-proxy):
  --record <file.tape.json>   Save all intercepted request/response pairs to a tape file
  --replay <file.tape.json>   Serve responses deterministically from a tape file (no backend)
  --delay <ms>                Add artificial latency before forwarding tool responses
  --fail-rate <0-1>           Probability (0..1) of injecting a JSON-RPC error/timeout
  --corrupt-json              Mutate response payloads with null/missing fields (schema drift)
  --chaos-tool <name,...>     Target only specific tools (repeatable or comma-separated)
  --chaos-config <file.json>  Load fine-grained per-tool chaos rules JSON
  --chaos-all                 Apply chaos flags to all JSON-RPC methods (default: tools/call only)
  --max-retries <n>           Detect retry loops (same tool+args > n retries); logs [LOOP DETECTED] & exits 1
  --retry-window <ms>         Sliding window for retry-loop detection (default: 30000)
  -v, --verbose               Log full JSON payloads to stderr

HTTP-PROXY OPTIONS:
  --target <url>              Upstream MCP HTTP/SSE server URL (e.g. http://127.0.0.1:3001/mcp)
  --port <port>               Local port to listen on (default: 4120)

VIEW OPTIONS:
  --port <port>               Port for local web viewer (default: 4110)

GENERAL:
  -h, --help                  Show this help message
  -V, --version               Print version

EXAMPLES:
  mcp-tape proxy --record demo.tape.json -- node examples/mock-mcp-server.js
  mcp-tape proxy --chaos-tool get_weather --delay 2000 -- node examples/mock-mcp-server.js
  mcp-tape proxy --chaos-config chaos.json --max-retries 3 -- node examples/mock-mcp-server.js
  mcp-tape http-proxy --target http://127.0.0.1:3001/mcp --port 4120 --record http.tape.json
  mcp-tape view demo.tape.json
`);
}

function readFlagValue(
  args: string[],
  index: number,
  flag: string
): { value: string; nextIndex: number } {
  const current = args[index];
  const eqIdx = current.indexOf("=");
  if (eqIdx !== -1) {
    return { value: current.slice(eqIdx + 1), nextIndex: index };
  }
  if (index + 1 >= args.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: args[index + 1], nextIndex: index + 1 };
}

interface CommonFlagsResult {
  recordPath?: string;
  replayPath?: string;
  chaos: ChaosOptions;
  maxRetries?: number;
  retryWindowMs?: number;
  verbose: boolean;
  targetUrl?: string;
  port?: number;
}

function parseSharedFlags(
  flagArgs: string[],
  allowHttpFlags: boolean
): CommonFlagsResult {
  const chaos: ChaosOptions = {
    delayMs: 0,
    failRate: 0,
    corruptJson: false,
    chaosAll: false,
    chaosTools: [],
  };

  let recordPath: string | undefined;
  let replayPath: string | undefined;
  let maxRetries: number | undefined;
  let retryWindowMs: number | undefined;
  let verbose = false;
  let targetUrl: string | undefined;
  let port: number | undefined;

  for (let i = 0; i < flagArgs.length; i++) {
    const arg = flagArgs[i];
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;

    switch (flagName) {
      case "--delay": {
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--delay");
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error(`Invalid --delay value "${value}". Expected non-negative number.`);
        }
        chaos.delayMs = Math.floor(parsed);
        i = nextIndex;
        break;
      }
      case "--fail-rate": {
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--fail-rate");
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          throw new Error(`Invalid --fail-rate value "${value}". Expected number between 0 and 1.`);
        }
        chaos.failRate = parsed;
        i = nextIndex;
        break;
      }
      case "--corrupt-json":
        chaos.corruptJson = true;
        break;
      case "--chaos-all":
        chaos.chaosAll = true;
        break;
      case "--chaos-tool": {
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--chaos-tool");
        const names = value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (names.length === 0) {
          throw new Error(`Invalid --chaos-tool value "${value}".`);
        }
        for (const name of names) {
          if (!chaos.chaosTools.includes(name)) {
            chaos.chaosTools.push(name);
          }
        }
        i = nextIndex;
        break;
      }
      case "--chaos-config": {
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--chaos-config");
        chaos.chaosConfig = loadChaosConfig(value);
        i = nextIndex;
        break;
      }
      case "--max-retries": {
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--max-retries");
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new Error(`Invalid --max-retries value "${value}". Expected non-negative integer.`);
        }
        maxRetries = parsed;
        i = nextIndex;
        break;
      }
      case "--retry-window": {
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--retry-window");
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --retry-window value "${value}". Expected positive ms.`);
        }
        retryWindowMs = Math.floor(parsed);
        i = nextIndex;
        break;
      }
      case "--record": {
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--record");
        recordPath = value;
        i = nextIndex;
        break;
      }
      case "--replay": {
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--replay");
        replayPath = value;
        i = nextIndex;
        break;
      }
      case "--target": {
        if (!allowHttpFlags) {
          throw new Error(`--target is only valid with "http-proxy".`);
        }
        const { value, nextIndex } = readFlagValue(flagArgs, i, "--target");
        // Validate URL syntax
        new URL(value);
        targetUrl = value;
        i = nextIndex;
        break;
      }
      case "--port":
      case "-p": {
        if (!allowHttpFlags) {
          throw new Error(`${flagName} is only valid with "http-proxy" or "view".`);
        }
        const { value, nextIndex } = readFlagValue(flagArgs, i, flagName);
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`Invalid --port value "${value}".`);
        }
        port = parsed;
        i = nextIndex;
        break;
      }
      case "-v":
      case "--verbose":
        verbose = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    recordPath,
    replayPath,
    chaos,
    maxRetries,
    retryWindowMs,
    verbose,
    targetUrl,
    port,
  };
}

function parseProxyArgs(rawArgs: string[]): ProxyOptions {
  const sepIndex = rawArgs.indexOf("--");
  const flagArgs = sepIndex === -1 ? rawArgs : rawArgs.slice(0, sepIndex);
  const command = sepIndex === -1 ? [] : rawArgs.slice(sepIndex + 1);
  const shared = parseSharedFlags(flagArgs, false);

  return {
    command,
    recordPath: shared.recordPath,
    replayPath: shared.replayPath,
    chaos: shared.chaos,
    maxRetries: shared.maxRetries,
    retryWindowMs: shared.retryWindowMs,
    verbose: shared.verbose,
  };
}

function parseHttpProxyArgs(rawArgs: string[]): HttpProxyOptions {
  const shared = parseSharedFlags(rawArgs, true);
  return {
    targetUrl: shared.targetUrl,
    port: shared.port ?? 4120,
    recordPath: shared.recordPath,
    replayPath: shared.replayPath,
    chaos: shared.chaos,
    maxRetries: shared.maxRetries,
    retryWindowMs: shared.retryWindowMs,
    verbose: shared.verbose,
  };
}

function parseViewArgs(rawArgs: string[]): { filePath: string; port: number } {
  let filePath: string | undefined;
  let port = 4110;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;

    if (flagName === "--port" || flagName === "-p") {
      const { value, nextIndex } = readFlagValue(rawArgs, i, flagName);
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value "${value}".`);
      }
      port = parsed;
      i = nextIndex;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown view option: ${arg}`);
    } else if (!filePath) {
      filePath = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!filePath) {
    throw new Error("Missing tape file path. Usage: mcp-tape view <file.tape.json>");
  }

  return { filePath, port };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    printHelp();
    process.exit(argv.length === 0 ? 1 : 0);
  }

  if (argv.includes("-V") || argv.includes("--version")) {
    process.stdout.write(`mcp-tape v${VERSION}\n`);
    process.exit(0);
  }

  const [subcommand, ...rest] = argv;

  if (subcommand === "proxy") {
    const options = parseProxyArgs(rest);
    const code = await runProxy(options);
    process.exit(code);
  }

  if (subcommand === "http-proxy") {
    const options = parseHttpProxyArgs(rest);
    const running = await startHttpProxy(options);
    const code = await running.done;
    process.exit(code);
  }

  if (subcommand === "view") {
    const { filePath, port } = parseViewArgs(rest);
    const { server, url } = await startViewer(filePath, port);
    process.stderr.write(`[mcp-tape] Viewer listening at ${url}\n`);
    process.stderr.write(`[mcp-tape] Inspecting tape: ${filePath}\n`);
    process.stderr.write(`[mcp-tape] Press Ctrl+C to stop.\n`);

    const shutdown = () => {
      server.close(() => {
        process.exit(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  throw new Error(`Unknown command "${subcommand}". Run "mcp-tape --help" for usage.`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[mcp-tape ERR] ${message}\n`);
  process.exit(1);
});
