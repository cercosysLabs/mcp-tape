import type {
  ChaosOptions,
  InjectedFault,
  JsonRpcMessage,
  JsonRpcResponse,
} from "./types.js";

const useColor = Boolean(process.stderr.isTTY && !process.env.NO_COLOR);

const c = {
  reset: useColor ? "\x1b[0m" : "",
  dim: useColor ? "\x1b[2m" : "",
  bold: useColor ? "\x1b[1m" : "",
  cyan: useColor ? "\x1b[36m" : "",
  green: useColor ? "\x1b[32m" : "",
  yellow: useColor ? "\x1b[33m" : "",
  red: useColor ? "\x1b[31m" : "",
  magenta: useColor ? "\x1b[35m" : "",
  blue: useColor ? "\x1b[34m" : "",
};

function formatTime(): string {
  const now = new Date();
  return now.toISOString().slice(11, 23);
}

function truncate(text: string, maxLen = 140): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + "...";
}

export class StderrLogger {
  private readonly verbose: boolean;

  constructor(verbose = false) {
    this.verbose = verbose;
  }

  private writeLine(line: string): void {
    process.stderr.write(line + "\n");
  }

  info(message: string): void {
    this.writeLine(`${c.dim}[${formatTime()}]${c.reset} ${c.cyan}[mcp-tape]${c.reset} ${message}`);
  }

  warn(message: string): void {
    this.writeLine(`${c.dim}[${formatTime()}]${c.reset} ${c.yellow}[mcp-tape WARN]${c.reset} ${message}`);
  }

  error(message: string): void {
    this.writeLine(`${c.dim}[${formatTime()}]${c.reset} ${c.red}[mcp-tape ERR]${c.reset} ${message}`);
  }

  banner(opts: {
    mode: "proxy" | "record" | "replay";
    transport?: "stdio" | "http";
    command?: string[];
    targetUrl?: string;
    listenUrl?: string;
    recordPath?: string;
    replayPath?: string;
    maxRetries?: number;
    chaos: ChaosOptions;
  }): void {
    const parts: string[] = [`mode=${c.bold}${opts.mode}${c.reset}`];
    if (opts.transport) {
      parts.push(`transport=${opts.transport}`);
    }
    if (opts.listenUrl) {
      parts.push(`listen=${opts.listenUrl}`);
    }
    if (opts.targetUrl) {
      parts.push(`target=${opts.targetUrl}`);
    }
    if (opts.command && opts.command.length > 0) {
      parts.push(`cmd=${JSON.stringify(opts.command.join(" "))}`);
    }
    if (opts.recordPath) {
      parts.push(`record=${opts.recordPath}`);
    }
    if (opts.replayPath) {
      parts.push(`replay=${opts.replayPath}`);
    }
    if (opts.maxRetries !== undefined) {
      parts.push(`maxRetries=${opts.maxRetries}`);
    }
    const chaosFlags: string[] = [];
    if (opts.chaos.delayMs > 0) chaosFlags.push(`delay=${opts.chaos.delayMs}ms`);
    if (opts.chaos.failRate > 0) chaosFlags.push(`failRate=${opts.chaos.failRate}`);
    if (opts.chaos.corruptJson) chaosFlags.push("corruptJson=true");
    if (opts.chaos.chaosTools.length > 0) {
      chaosFlags.push(`tools=[${opts.chaos.chaosTools.join(",")}]`);
    }
    if (opts.chaos.chaosConfig) {
      const configured = Object.keys(opts.chaos.chaosConfig.tools);
      chaosFlags.push(`config=[${configured.join(",")}]`);
    }
    if (opts.chaos.chaosAll) chaosFlags.push("scope=all");
    if (chaosFlags.length > 0) {
      parts.push(`${c.magenta}chaos=[${chaosFlags.join(", ")}]${c.reset}`);
    }
    this.info(parts.join(" | "));
  }

  logRequest(params: {
    direction: "C->S" | "S->C";
    id: string | number | null | undefined;
    method: string;
    toolName?: string;
    message: JsonRpcMessage;
    isNotification?: boolean;
  }): void {
    const tag = params.toolName
      ? `${c.bold}${params.method}${c.reset} ${c.cyan}[${params.toolName}]${c.reset}`
      : `${c.bold}${params.method}${c.reset}`;
    const idStr =
      params.isNotification || params.id === undefined
        ? `${c.dim}notify${c.reset}`
        : `id=${String(params.id)}`;

    let preview = "";
    if ("params" in params.message && params.message.params !== undefined) {
      const raw = JSON.stringify(params.message.params);
      preview = this.verbose ? ` params=${raw}` : ` ${c.dim}${truncate(raw, 110)}${c.reset}`;
    }

    this.writeLine(
      `${c.dim}[${formatTime()}]${c.reset} ${c.blue}${params.direction} -->${c.reset} ${tag} ${c.dim}(${idStr})${c.reset}${preview}`
    );
  }

  logResponse(params: {
    direction: "S->C" | "C->S";
    id: string | number | null;
    method: string;
    toolName?: string;
    durationMs: number;
    response: JsonRpcResponse;
    faults: InjectedFault[];
    replayed?: boolean;
  }): void {
    const tag = params.toolName
      ? `${params.method} ${c.cyan}[${params.toolName}]${c.reset}`
      : params.method;

    const isError = params.response.error !== undefined;
    const statusBadge = isError
      ? `${c.red}ERR(${params.response.error?.code})${c.reset}`
      : `${c.green}OK${c.reset}`;

    const replayBadge = params.replayed
      ? ` ${c.magenta}[REPLAY]${c.reset}`
      : "";

    const faultBadges =
      params.faults.length > 0
        ? " " +
          params.faults
            .map((f) => `${c.yellow}[CHAOS:${f.kind.toUpperCase()}]${c.reset}`)
            .join(" ")
        : "";

    const payloadRaw = JSON.stringify(
      isError ? params.response.error : params.response.result
    );
    const preview = this.verbose
      ? ` payload=${payloadRaw}`
      : ` ${c.dim}${truncate(payloadRaw ?? "", 110)}${c.reset}`;

    this.writeLine(
      `${c.dim}[${formatTime()}]${c.reset} ${c.green}${params.direction} <--${c.reset} ${tag} ${c.dim}(id=${String(
        params.id
      )}, ${params.durationMs}ms)${c.reset} ${statusBadge}${replayBadge}${faultBadges}${preview}`
    );
  }
}
