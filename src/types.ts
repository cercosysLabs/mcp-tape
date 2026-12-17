export type JsonRpcId = string | number | null;
export type TransportMode = "stdio" | "http";

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown> | unknown[];
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  id?: never;
  method: string;
  params?: Record<string, unknown> | unknown[];
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

export type FaultKind = "delay" | "fail" | "corrupt";

export interface InjectedFault {
  kind: FaultKind;
  detail: string;
  delayMs?: number;
  errorCode?: number;
}

export interface LoopDetectionEvent {
  toolName: string;
  count: number;
  retries: number;
  maxRetries: number;
  windowMs: number;
  timestamp: string;
  message: string;
}

export interface TapeEntry {
  index: number;
  id: JsonRpcId | null;
  method: string;
  toolName?: string;
  kind: "request" | "notification";
  direction: "client->server" | "server->client";
  transport?: TransportMode;
  timestamp: string;
  durationMs: number;
  request: JsonRpcMessage;
  response?: JsonRpcResponse;
  replayed?: boolean;
  faults: InjectedFault[];
}

export interface TapeFile {
  version: 1;
  createdAt: string;
  transport?: TransportMode;
  command?: string[];
  targetUrl?: string;
  loopDetected?: LoopDetectionEvent;
  entries: TapeEntry[];
}

export interface ChaosToolRule {
  delayMs?: number;
  failRate?: number;
  corruptJson?: boolean;
  errorCode?: number;
}

export interface ChaosConfig {
  default?: ChaosToolRule;
  tools: Record<string, ChaosToolRule>;
}

export interface ChaosOptions {
  delayMs: number;
  failRate: number;
  corruptJson: boolean;
  chaosAll: boolean;
  chaosTools: string[];
  chaosConfig?: ChaosConfig;
}

export interface ProxyOptions {
  command: string[];
  recordPath?: string;
  replayPath?: string;
  chaos: ChaosOptions;
  maxRetries?: number;
  retryWindowMs?: number;
  verbose: boolean;
}

export interface HttpProxyOptions {
  targetUrl?: string;
  port: number;
  recordPath?: string;
  replayPath?: string;
  chaos: ChaosOptions;
  maxRetries?: number;
  retryWindowMs?: number;
  verbose: boolean;
}
