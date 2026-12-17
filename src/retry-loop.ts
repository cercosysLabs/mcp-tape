import { canonicalJson } from "./jsonrpc.js";
import type { JsonRpcRequest, LoopDetectionEvent } from "./types.js";

export class RetryLoopDetector {
  private readonly maxRetries: number;
  private readonly windowMs: number;
  private readonly history = new Map<string, number[]>();

  constructor(maxRetries: number, windowMs = 30_000) {
    this.maxRetries = maxRetries;
    this.windowMs = windowMs;
  }

  check(req: JsonRpcRequest): LoopDetectionEvent | null {
    if (req.method !== "tools/call") {
      return null;
    }

    const params =
      req.params && typeof req.params === "object" && !Array.isArray(req.params)
        ? (req.params as Record<string, unknown>)
        : {};
    const toolName =
      typeof params.name === "string" && params.name.length > 0
        ? params.name
        : "(unknown)";
    const argsKey = canonicalJson(params.arguments ?? {});
    const signature = `${toolName}::${argsKey}`;

    const now = Date.now();
    const cutoff = now - this.windowMs;
    const timestamps = (this.history.get(signature) ?? []).filter((t) => t >= cutoff);
    timestamps.push(now);
    this.history.set(signature, timestamps);

    const count = timestamps.length;
    const retries = count - 1;
    if (retries > this.maxRetries) {
      const spanMs = count > 1 ? now - timestamps[0] : 0;
      return {
        toolName,
        count,
        retries,
        maxRetries: this.maxRetries,
        windowMs: this.windowMs,
        timestamp: new Date(now).toISOString(),
        message: `[LOOP DETECTED] Tool "${toolName}" with identical arguments called ${count} times within ${spanMs}ms (retries=${retries} > max-retries=${this.maxRetries})`,
      };
    }

    return null;
  }
}
