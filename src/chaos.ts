import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ChaosConfig,
  ChaosOptions,
  ChaosToolRule,
  InjectedFault,
  JsonRpcId,
  JsonRpcResponse,
} from "./types.js";

export interface ResolvedChaosRule {
  delayMs: number;
  failRate: number;
  corruptJson: boolean;
  errorCode?: number;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateRule(raw: unknown, label: string): ChaosToolRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid chaos rule for "${label}": expected an object.`);
  }
  const obj = raw as Record<string, unknown>;
  const rule: ChaosToolRule = {};

  if (obj.delayMs !== undefined) {
    if (typeof obj.delayMs !== "number" || !Number.isFinite(obj.delayMs) || obj.delayMs < 0) {
      throw new Error(`Invalid delayMs in chaos rule "${label}".`);
    }
    rule.delayMs = Math.floor(obj.delayMs);
  }
  if (obj.failRate !== undefined) {
    if (
      typeof obj.failRate !== "number" ||
      !Number.isFinite(obj.failRate) ||
      obj.failRate < 0 ||
      obj.failRate > 1
    ) {
      throw new Error(`Invalid failRate in chaos rule "${label}" (expected 0..1).`);
    }
    rule.failRate = obj.failRate;
  }
  if (obj.corruptJson !== undefined) {
    if (typeof obj.corruptJson !== "boolean") {
      throw new Error(`Invalid corruptJson in chaos rule "${label}" (expected boolean).`);
    }
    rule.corruptJson = obj.corruptJson;
  }
  if (obj.errorCode !== undefined) {
    if (typeof obj.errorCode !== "number" || !Number.isInteger(obj.errorCode)) {
      throw new Error(`Invalid errorCode in chaos rule "${label}" (expected integer).`);
    }
    rule.errorCode = obj.errorCode;
  }
  return rule;
}

export function loadChaosConfig(filePath: string): ChaosConfig {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Chaos config file not found: ${resolved}`);
  }
  const parsed = JSON.parse(fs.readFileSync(resolved, "utf8")) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid chaos config JSON: ${resolved}`);
  }

  const tools: Record<string, ChaosToolRule> = {};
  let defaultRule: ChaosToolRule | undefined;

  if (parsed.default !== undefined) {
    defaultRule = validateRule(parsed.default, "default");
  }

  if (parsed.tools !== undefined) {
    if (!parsed.tools || typeof parsed.tools !== "object" || Array.isArray(parsed.tools)) {
      throw new Error(`Invalid "tools" section in chaos config: ${resolved}`);
    }
    for (const [toolName, rawRule] of Object.entries(
      parsed.tools as Record<string, unknown>
    )) {
      tools[toolName] = validateRule(rawRule, toolName);
    }
  } else {
    // Allow shorthand { "<toolName>": { delayMs, failRate, corruptJson, errorCode } }
    for (const [key, value] of Object.entries(parsed)) {
      if (key === "default") continue;
      tools[key] = validateRule(value, key);
    }
  }

  return {
    ...(defaultRule ? { default: defaultRule } : {}),
    tools,
  };
}

export function resolveChaosForCall(
  method: string,
  toolName: string | undefined,
  chaos: ChaosOptions
): ResolvedChaosRule {
  if (method !== "tools/call") {
    if (chaos.chaosAll && chaos.chaosTools.length === 0) {
      return {
        delayMs: chaos.delayMs,
        failRate: chaos.failRate,
        corruptJson: chaos.corruptJson,
      };
    }
    return { delayMs: 0, failRate: 0, corruptJson: false };
  }

  // If --chaos-tool filter is specified, leave non-targeted tools completely untouched.
  if (chaos.chaosTools.length > 0) {
    if (!toolName || !chaos.chaosTools.includes(toolName)) {
      return { delayMs: 0, failRate: 0, corruptJson: false };
    }
  }

  const configDefault = chaos.chaosConfig?.default;
  let delayMs = chaos.delayMs > 0 ? chaos.delayMs : configDefault?.delayMs ?? 0;
  let failRate = chaos.failRate > 0 ? chaos.failRate : configDefault?.failRate ?? 0;
  let corruptJson = chaos.corruptJson || Boolean(configDefault?.corruptJson);
  let errorCode = configDefault?.errorCode;

  if (toolName && chaos.chaosConfig?.tools[toolName]) {
    const toolRule = chaos.chaosConfig.tools[toolName];
    if (toolRule.delayMs !== undefined) delayMs = toolRule.delayMs;
    if (toolRule.failRate !== undefined) failRate = toolRule.failRate;
    if (toolRule.corruptJson !== undefined) corruptJson = toolRule.corruptJson;
    if (toolRule.errorCode !== undefined) errorCode = toolRule.errorCode;
  }

  return { delayMs, failRate, corruptJson, errorCode };
}

export function shouldInjectFailure(rule: ResolvedChaosRule): boolean {
  if (rule.failRate <= 0) return false;
  if (rule.failRate >= 1) return true;
  return Math.random() < rule.failRate;
}

export function buildChaosFailureResponse(
  id: JsonRpcId,
  method: string,
  toolName?: string,
  configuredErrorCode?: number
): { response: JsonRpcResponse; fault: InjectedFault } {
  const isTimeout =
    configuredErrorCode !== undefined
      ? configuredErrorCode === -32001
      : Math.random() < 0.5;
  const errorCode =
    configuredErrorCode !== undefined
      ? configuredErrorCode
      : isTimeout
      ? -32001
      : -32603;
  const target = toolName ? `${method} (${toolName})` : method;
  const message = isTimeout
    ? `[mcp-tape chaos] Simulated timeout for ${target}`
    : `[mcp-tape chaos] Injected JSON-RPC error (${errorCode}) for ${target}`;

  const response: JsonRpcResponse = {
    jsonrpc: "2.0",
    id,
    error: {
      code: errorCode,
      message,
      data: {
        injectedBy: "mcp-tape",
        kind: isTimeout ? "timeout" : "error",
        method,
        ...(toolName ? { toolName } : {}),
      },
    },
  };

  const fault: InjectedFault = {
    kind: "fail",
    errorCode,
    detail: isTimeout
      ? `Injected simulated timeout (JSON-RPC ${errorCode})`
      : `Injected JSON-RPC error (${errorCode})`,
  };

  return { response, fault };
}

function mutateObjectDrift(
  obj: Record<string, unknown>
): { mutated: Record<string, unknown>; summary: string } {
  const clone: Record<string, unknown> = { ...obj };
  const keys = Object.keys(clone);

  if (keys.length === 0) {
    clone._corrupted = null;
    return { mutated: clone, summary: 'injected "_corrupted": null' };
  }

  const actions: string[] = [];
  const firstKey = keys[0];
  clone[firstKey] = null;
  actions.push(`set "${firstKey}"=null`);

  if (keys.length >= 2) {
    const secondKey = keys[1];
    delete clone[secondKey];
    actions.push(`deleted "${secondKey}"`);
  }

  return { mutated: clone, summary: actions.join(", ") };
}

/**
 * Clones and mutates a JSON-RPC response payload with null/missing fields
 * to simulate silent schema drift without breaking the JSON-RPC envelope.
 */
export function corruptResponsePayload(response: JsonRpcResponse): {
  response: JsonRpcResponse;
  fault: InjectedFault;
} {
  const cloned = structuredClone(response);

  if (cloned.error !== undefined || cloned.result === undefined) {
    return {
      response: cloned,
      fault: {
        kind: "corrupt",
        detail: "Skipped payload corruption (error or empty result)",
      },
    };
  }

  const result = cloned.result;
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    cloned.result = null;
    return {
      response: cloned,
      fault: {
        kind: "corrupt",
        detail: "Replaced primitive/array result with null",
      },
    };
  }

  const resultObj = result as Record<string, unknown>;
  const details: string[] = [];

  if (Array.isArray(resultObj.content) && resultObj.content.length > 0) {
    let mutatedJsonInsideText = false;
    for (let i = 0; i < resultObj.content.length; i++) {
      const item = resultObj.content[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const block = item as Record<string, unknown>;
        if (typeof block.text === "string") {
          try {
            const parsed = JSON.parse(block.text) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const { mutated, summary } = mutateObjectDrift(
                parsed as Record<string, unknown>
              );
              block.text = JSON.stringify(mutated);
              details.push(`content[${i}].text JSON (${summary})`);
              mutatedJsonInsideText = true;
            } else if (Array.isArray(parsed) && parsed.length > 0) {
              parsed[0] = null;
              block.text = JSON.stringify(parsed);
              details.push(`content[${i}].text JSON array[0]=null`);
              mutatedJsonInsideText = true;
            }
          } catch {
            // Plain text content; fall back to mutating the block fields below.
          }
        }
      }
    }

    if (!mutatedJsonInsideText) {
      const firstItem = resultObj.content[0];
      if (
        firstItem &&
        typeof firstItem === "object" &&
        !Array.isArray(firstItem)
      ) {
        const { mutated, summary } = mutateObjectDrift(
          firstItem as Record<string, unknown>
        );
        resultObj.content[0] = mutated;
        details.push(`content[0] (${summary})`);
      }
    }
  }

  if (
    resultObj.structuredContent &&
    typeof resultObj.structuredContent === "object" &&
    !Array.isArray(resultObj.structuredContent)
  ) {
    const { mutated, summary } = mutateObjectDrift(
      resultObj.structuredContent as Record<string, unknown>
    );
    resultObj.structuredContent = mutated;
    details.push(`structuredContent (${summary})`);
  }

  if (details.length === 0) {
    const { mutated, summary } = mutateObjectDrift(resultObj);
    cloned.result = mutated;
    details.push(`result (${summary})`);
  }

  return {
    response: cloned,
    fault: {
      kind: "corrupt",
      detail: `Schema drift injected: ${details.join("; ")}`,
    },
  };
}
