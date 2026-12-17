import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalJson } from "./jsonrpc.js";
import type {
  JsonRpcRequest,
  JsonRpcResponse,
  LoopDetectionEvent,
  TapeEntry,
  TapeFile,
  TransportMode,
} from "./types.js";

function normalizeParams(method: string, params: unknown): string {
  if (params === undefined || params === null) {
    return "null";
  }
  if (
    method === "tools/list" &&
    typeof params === "object" &&
    !Array.isArray(params) &&
    Object.keys(params as Record<string, unknown>).length === 0
  ) {
    return "null";
  }
  return canonicalJson(params);
}

function buildMatchKey(method: string, params: unknown): string {
  return `${method}::${normalizeParams(method, params)}`;
}

export interface TapeRecorderOptions {
  transport: TransportMode;
  command?: string[];
  targetUrl?: string;
}

export class TapeRecorder {
  private readonly filePath: string;
  private readonly tape: TapeFile;

  constructor(
    filePath: string,
    opts: TapeRecorderOptions | string[] = { transport: "stdio" }
  ) {
    this.filePath = path.resolve(filePath);
    const normalized: TapeRecorderOptions = Array.isArray(opts)
      ? { transport: "stdio", command: opts }
      : opts;

    this.tape = {
      version: 1,
      createdAt: new Date().toISOString(),
      transport: normalized.transport,
      ...(normalized.command && normalized.command.length > 0
        ? { command: normalized.command }
        : {}),
      ...(normalized.targetUrl ? { targetUrl: normalized.targetUrl } : {}),
      entries: [],
    };
  }

  record(entry: Omit<TapeEntry, "index">): TapeEntry {
    const fullEntry: TapeEntry = {
      index: this.tape.entries.length,
      transport: this.tape.transport,
      ...entry,
    };
    this.tape.entries.push(fullEntry);
    return fullEntry;
  }

  setLoopDetected(event: LoopDetectionEvent): void {
    this.tape.loopDetected = event;
  }

  getEntries(): readonly TapeEntry[] {
    return this.tape.entries;
  }

  flush(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.tape, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }
}

export class TapeReplayer {
  private readonly tape: TapeFile;
  private readonly buckets = new Map<string, TapeEntry[]>();
  private readonly cursors = new Map<string, number>();
  private readonly methodFallbacks = new Map<string, TapeEntry[]>();

  constructor(filePath: string) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Tape file not found: ${resolved}`);
    }
    const raw = fs.readFileSync(resolved, "utf8");
    const parsed = JSON.parse(raw) as TapeFile;
    if (!parsed || !Array.isArray(parsed.entries)) {
      throw new Error(`Invalid tape file format: ${resolved}`);
    }
    this.tape = parsed;

    for (const entry of parsed.entries) {
      if (entry.kind !== "request" || !entry.response) {
        continue;
      }
      const reqParams =
        "params" in entry.request ? entry.request.params : undefined;
      const key = buildMatchKey(entry.method, reqParams);
      const list = this.buckets.get(key) ?? [];
      list.push(entry);
      this.buckets.set(key, list);

      if (entry.method === "initialize" || entry.method === "tools/list") {
        const fallbackList = this.methodFallbacks.get(entry.method) ?? [];
        fallbackList.push(entry);
        this.methodFallbacks.set(entry.method, fallbackList);
      }
    }
  }

  getTape(): TapeFile {
    return this.tape;
  }

  match(req: JsonRpcRequest): {
    response: JsonRpcResponse;
    entry: TapeEntry;
  } | null {
    const key = buildMatchKey(req.method, req.params);
    let list = this.buckets.get(key);
    let cursorKey = key;

    if (!list || list.length === 0) {
      const fallback = this.methodFallbacks.get(req.method);
      if (fallback && fallback.length > 0) {
        list = fallback;
        cursorKey = `fallback::${req.method}`;
      }
    }

    if (!list || list.length === 0) {
      return null;
    }

    const idx = this.cursors.get(cursorKey) ?? 0;
    const picked = list[Math.min(idx, list.length - 1)];
    this.cursors.set(cursorKey, idx + 1);

    const clonedResponse = structuredClone(picked.response!);
    clonedResponse.id = req.id;

    return {
      response: clonedResponse,
      entry: picked,
    };
  }
}

export function loadTapeFile(filePath: string): TapeFile {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Tape file not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, "utf8");
  const parsed = JSON.parse(raw) as TapeFile;
  if (!parsed || !Array.isArray(parsed.entries)) {
    throw new Error(`Invalid tape file format: ${resolved}`);
  }
  return parsed;
}
