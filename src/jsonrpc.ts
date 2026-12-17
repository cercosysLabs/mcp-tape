import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";
import type {
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./types.js";

export function isRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return (
    typeof msg === "object" &&
    msg !== null &&
    "method" in msg &&
    typeof msg.method === "string" &&
    "id" in msg &&
    msg.id !== undefined
  );
}

export function isNotification(
  msg: JsonRpcMessage
): msg is JsonRpcNotification {
  return (
    typeof msg === "object" &&
    msg !== null &&
    "method" in msg &&
    typeof msg.method === "string" &&
    (!("id" in msg) || msg.id === undefined)
  );
}

export function isResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return (
    typeof msg === "object" &&
    msg !== null &&
    !("method" in msg) &&
    "id" in msg &&
    msg.id !== undefined &&
    ("result" in msg || "error" in msg)
  );
}

export function extractToolName(msg: JsonRpcMessage): string | undefined {
  if (!("method" in msg) || msg.method !== "tools/call") {
    return undefined;
  }
  const params = msg.params;
  if (params && typeof params === "object" && !Array.isArray(params)) {
    const name = (params as Record<string, unknown>).name;
    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }
  return undefined;
}

/**
 * Produces deterministic JSON stringification with recursively sorted object keys
 * so request parameter matching in replay mode is order-independent.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return (
    "{" +
    keys
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
      .join(",") +
    "}"
  );
}

export function writeJsonRpcLine(
  stream: Writable,
  message: JsonRpcMessage
): void {
  if (!stream.writableEnded) {
    stream.write(JSON.stringify(message) + "\n");
  }
}

export interface LineStreamCallbacks {
  onMessage: (message: JsonRpcMessage, rawLine: string) => void;
  onInvalidLine?: (rawLine: string, error: unknown) => void;
  onClose?: () => void;
}

/**
 * Attaches a newline-delimited JSON-RPC 2.0 parser to a readable stream.
 * Handles partial chunks and multi-byte UTF-8 boundaries safely.
 */
export function attachJsonRpcReader(
  stream: Readable,
  callbacks: LineStreamCallbacks
): void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const processLine = (line: string) => {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed.length === 0) {
      return;
    }
    try {
      const parsed = JSON.parse(trimmed) as JsonRpcMessage;
      if (parsed && typeof parsed === "object") {
        callbacks.onMessage(parsed, trimmed);
      }
    } catch (err) {
      callbacks.onInvalidLine?.(trimmed, err);
    }
  };

  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      processLine(line);
      newlineIndex = buffer.indexOf("\n");
    }
  });

  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      processLine(buffer);
      buffer = "";
    }
    callbacks.onClose?.();
  });
}
