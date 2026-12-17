import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(ROOT, "dist", "cli.js");
const MOCK_SERVER_PATH = path.join(ROOT, "examples", "mock-mcp-server.js");

function runProxySession(args, messages) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const proc = spawn(process.execPath, [CLI_PATH, "proxy", ...args], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      const elapsedMs = Date.now() - startedAt;
      const lines = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const parsed = lines.map((line) => {
        try {
          return JSON.parse(line);
        } catch (err) {
          throw new Error(`Non-JSON line written to stdout: ${line} (${err})`);
        }
      });
      resolve({ code, stdout, stderr, responses: parsed, elapsedMs });
    });

    for (const msg of messages) {
      proc.stdin.write(JSON.stringify(msg) + "\n");
    }
    proc.stdin.end();
  });
}

test("1. Transparent stdio MCP proxy passthrough keeps stdout pure JSON-RPC", async () => {
  const { code, stderr, responses } = await runProxySession(
    ["--", process.execPath, MOCK_SERVER_PATH],
    [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_weather", arguments: { city: "Tokyo" } },
      },
    ]
  );

  assert.equal(code, 0);
  assert.equal(responses.length, 3);
  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.serverInfo.name, "mock-mcp-server");
  assert.equal(responses[1].id, 2);
  assert.equal(responses[1].result.tools.length, 2);
  assert.equal(responses[2].id, 3);
  const weather = JSON.parse(responses[2].result.content[0].text);
  assert.equal(weather.city, "Tokyo");
  assert.equal(weather.temperatureC, 21);

  assert.match(stderr, /tools\/call \[get_weather\]/);
});

test("2. Chaos --delay adds artificial latency before tool responses", async () => {
  const { code, responses, elapsedMs, stderr } = await runProxySession(
    ["--delay", "250", "--", process.execPath, MOCK_SERVER_PATH],
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_weather", arguments: { city: "Berlin" } },
      },
    ]
  );

  assert.equal(code, 0);
  assert.equal(responses.length, 2);
  assert.ok(
    elapsedMs >= 230,
    `Expected elapsedMs >= 230ms with --delay 250, got ${elapsedMs}ms`
  );
  assert.match(stderr, /CHAOS:DELAY/);
});

test("3. Chaos --fail-rate 1 injects JSON-RPC error on tools/call without breaking handshake", async () => {
  const { code, responses, stderr } = await runProxySession(
    ["--fail-rate", "1", "--", process.execPath, MOCK_SERVER_PATH],
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "calculate_invoice", arguments: { amount: 50 } },
      },
    ]
  );

  assert.equal(code, 0);
  assert.equal(responses.length, 2);
  const initRes = responses.find((r) => r.id === 1);
  const callRes = responses.find((r) => r.id === 2);
  assert.ok(initRes?.result, "initialize handshake should succeed");
  assert.ok(callRes?.error, "tools/call should receive injected error");
  assert.ok(
    callRes.error.code === -32001 || callRes.error.code === -32603
  );
  assert.equal(callRes.error.data.injectedBy, "mcp-tape");
  assert.match(stderr, /CHAOS:FAIL/);
});

test("4. Chaos --corrupt-json mutates payload with null/missing fields (schema drift)", async () => {
  const { code, responses, stderr } = await runProxySession(
    ["--corrupt-json", "--", process.execPath, MOCK_SERVER_PATH],
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_weather", arguments: { city: "Paris" } },
      },
    ]
  );

  assert.equal(code, 0);
  assert.equal(responses.length, 2);
  const mutated = JSON.parse(responses[1].result.content[0].text);
  const values = Object.values(mutated);
  assert.ok(values.includes(null), "Expected at least one field set to null");
  assert.ok(
    Object.keys(mutated).length < 4,
    "Expected at least one field deleted to simulate schema drift"
  );
  assert.match(stderr, /CHAOS:CORRUPT/);
});

test("5. Deterministic --record and --replay work without spawning backend", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-tape-test-"));
  const tapePath = path.join(tmpDir, "session.tape.json");

  try {
    // Record session
    const rec = await runProxySession(
      ["--record", tapePath, "--", process.execPath, MOCK_SERVER_PATH],
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "recorder", version: "1.0" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "calculate_invoice",
            arguments: { amount: 200, taxRate: 0.15 },
          },
        },
      ]
    );

    assert.equal(rec.code, 0);
    assert.ok(fs.existsSync(tapePath), "Tape file should be created");

    const tape = JSON.parse(fs.readFileSync(tapePath, "utf8"));
    assert.equal(tape.version, 1);
    assert.equal(tape.entries.length, 4);

    // Replay session WITHOUT passing a child server command (different IDs + reordered argument keys)
    const rep = await runProxySession(
      ["--replay", tapePath],
      [
        {
          jsonrpc: "2.0",
          id: "ci-1",
          method: "initialize",
          params: { clientInfo: { name: "ci-runner", version: "2.0" } },
        },
        {
          jsonrpc: "2.0",
          id: "ci-2",
          method: "tools/call",
          params: {
            name: "calculate_invoice",
            arguments: { taxRate: 0.15, amount: 200 },
          },
        },
        {
          jsonrpc: "2.0",
          id: "ci-3",
          method: "tools/call",
          params: { name: "unrecorded_tool", arguments: {} },
        },
      ]
    );

    assert.equal(rep.code, 0);
    assert.equal(rep.responses.length, 3);
    assert.equal(rep.responses[0].id, "ci-1");
    assert.equal(rep.responses[0].result.serverInfo.name, "mock-mcp-server");

    assert.equal(rep.responses[1].id, "ci-2");
    const invoice = JSON.parse(rep.responses[1].result.content[0].text);
    assert.equal(invoice.total, 230);

    assert.equal(rep.responses[2].id, "ci-3");
    assert.equal(rep.responses[2].error.code, -32004);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("6. Local web viewer serves dark-mode UI and tape JSON API", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-tape-view-"));
  const tapePath = path.join(tmpDir, "view.tape.json");

  fs.writeFileSync(
    tapePath,
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      command: ["node", "examples/mock-mcp-server.js"],
      entries: [
        {
          index: 0,
          id: 1,
          method: "tools/call",
          toolName: "get_weather",
          kind: "request",
          direction: "client->server",
          timestamp: new Date().toISOString(),
          durationMs: 12,
          request: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "get_weather", arguments: { city: "NYC" } },
          },
          response: {
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "{\"city\":\"NYC\"}" }] },
          },
          faults: [{ kind: "delay", delayMs: 10, detail: "Added 10ms delay" }],
        },
      ],
    }),
    "utf8"
  );

  const proc = spawn(
    process.execPath,
    [CLI_PATH, "view", tapePath, "--port", "0"],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
  );

  try {
    const url = await new Promise((resolve, reject) => {
      let errBuf = "";
      const timer = setTimeout(
        () => reject(new Error(`Viewer startup timeout. stderr=${errBuf}`)),
        5000
      );
      proc.stderr.on("data", (chunk) => {
        errBuf += chunk.toString("utf8");
        const match = errBuf.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const htmlRes = await fetch(url + "/");
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /mcp-tape/);
    assert.match(html, /view\.tape\.json/);

    const apiRes = await fetch(url + "/api/tape");
    assert.equal(apiRes.status, 200);
    const tapeJson = await apiRes.json();
    assert.equal(tapeJson.entries.length, 1);
    assert.equal(tapeJson.entries[0].toolName, "get_weather");
  } finally {
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("close", r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("7. Per-tool chaos targeting (--chaos-tool) isolates faults to targeted tools", async () => {
  const { code, responses } = await runProxySession(
    ["--chaos-tool", "get_weather", "--fail-rate", "1", "--", process.execPath, MOCK_SERVER_PATH],
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_weather", arguments: { city: "Tokyo" } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "calculate_invoice", arguments: { amount: 100, taxRate: 0.1 } },
      },
    ]
  );

  assert.equal(code, 0);
  assert.equal(responses.length, 3);
  const weatherRes = responses.find((r) => r.id === 2);
  const invoiceRes = responses.find((r) => r.id === 3);

  assert.ok(weatherRes.error, "Targeted tool get_weather should fail");
  assert.equal(weatherRes.error.data.injectedBy, "mcp-tape");

  assert.ok(invoiceRes.result, "Non-targeted tool calculate_invoice should succeed untouched");
  const invoice = JSON.parse(invoiceRes.result.content[0].text);
  assert.equal(invoice.total, 110);
});

test("8. Fine-grained --chaos-config applies per-tool delayMs, corruptJson, and custom errorCode", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-tape-cfg-"));
  const cfgPath = path.join(tmpDir, "chaos.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      tools: {
        get_weather: { failRate: 1, errorCode: -32099 },
        calculate_invoice: { delayMs: 120, corruptJson: true },
      },
    }),
    "utf8"
  );

  try {
    const { code, responses, elapsedMs } = await runProxySession(
      ["--chaos-config", cfgPath, "--", process.execPath, MOCK_SERVER_PATH],
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get_weather", arguments: { city: "Rome" } },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "calculate_invoice", arguments: { amount: 50, taxRate: 0.2 } },
        },
      ]
    );

    assert.equal(code, 0);
    assert.ok(elapsedMs >= 100, `Expected elapsedMs >= 100ms, got ${elapsedMs}ms`);

    const weatherRes = responses.find((r) => r.id === 2);
    const invoiceRes = responses.find((r) => r.id === 3);

    assert.equal(weatherRes.error.code, -32099);
    const mutatedInvoice = JSON.parse(invoiceRes.result.content[0].text);
    assert.ok(Object.values(mutatedInvoice).includes(null));
    assert.ok(Object.keys(mutatedInvoice).length < 5);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("9. Streamable HTTP & SSE proxy (http-proxy) handles JSON POST, SSE streaming, chaos, record, and replay", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-tape-http-"));
  const tapePath = path.join(tmpDir, "http.tape.json");

  // Spin up mock upstream MCP HTTP + SSE server
  const upstream = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/mcp") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      if (msg.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "sess-42",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-03-26", serverInfo: { name: "mock-http-mcp" } },
          })
        );
        return;
      }

      if (msg.method === "tools/call" && msg.params?.name === "get_weather") {
        // Streamable HTTP SSE response with a progress notification + final response
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: { progress: 50, total: 100 },
          })}\n\n`
        );
        setTimeout(() => {
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ city: "London", temperatureC: 16, condition: "Rain" }),
                  },
                ],
              },
            })}\n\n`
          );
          res.end();
        }, 20);
        return;
      }

      if (msg.method === "tools/call" && msg.params?.name === "calculate_invoice") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ subtotal: 80, tax: 8, total: 88, currency: "USD" }),
                },
              ],
            },
          })
        );
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  const targetUrl = `http://127.0.0.1:${upstreamPort}/mcp`;

  const proxyProc = spawn(
    process.execPath,
    [
      CLI_PATH,
      "http-proxy",
      "--target",
      targetUrl,
      "--port",
      "0",
      "--chaos-tool",
      "get_weather",
      "--corrupt-json",
      "--record",
      tapePath,
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
  );

  let proxyErr = "";
  const listenUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`http-proxy timeout: ${proxyErr}`)), 5000);
    proxyProc.stderr.on("data", (chunk) => {
      proxyErr += chunk.toString("utf8");
      const m = proxyErr.match(/listen=(http:\/\/127\.0\.0\.1:\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proxyProc.on("error", reject);
  });

  try {
    // 1. Standard JSON POST (initialize)
    const initRes = await fetch(listenUrl + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get("mcp-session-id"), "sess-42");
    const initBody = await initRes.json();
    assert.equal(initBody.result.serverInfo.name, "mock-http-mcp");

    // 2. Non-targeted tool (calculate_invoice) passes through untouched
    const invRes = await fetch(listenUrl + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "calculate_invoice", arguments: { amount: 80 } },
      }),
    });
    const invBody = await invRes.json();
    const invParsed = JSON.parse(invBody.result.content[0].text);
    assert.equal(invParsed.total, 88);

    // 3. Targeted tool (get_weather) returns SSE stream with corrupted JSON payload
    const sseRes = await fetch(listenUrl + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_weather", arguments: { city: "London" } },
      }),
    });
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    const sseText = await sseRes.text();
    assert.match(sseText, /notifications\/progress/);
    const dataMatches = [...sseText.matchAll(/^data:\s*(.+)$/gm)].map((m) => JSON.parse(m[1]));
    const weatherEvent = dataMatches.find((d) => d.id === 3);
    assert.ok(weatherEvent, "Expected SSE response event for id=3");
    const mutatedWeather = JSON.parse(weatherEvent.result.content[0].text);
    assert.ok(Object.values(mutatedWeather).includes(null), "Expected schema drift corruption in SSE");
  } finally {
    proxyProc.kill("SIGTERM");
    await new Promise((r) => proxyProc.once("close", r));
    await new Promise((r) => upstream.close(r));
  }

  // Verify recorded HTTP tape
  const recorded = JSON.parse(fs.readFileSync(tapePath, "utf8"));
  assert.equal(recorded.transport, "http");
  assert.equal(recorded.targetUrl, targetUrl);
  assert.equal(recorded.entries.length, 3);
  assert.equal(recorded.entries[2].faults[0].kind, "corrupt");

  // 4. Replay recorded HTTP tape WITHOUT upstream target running
  const replayProc = spawn(
    process.execPath,
    [CLI_PATH, "http-proxy", "--replay", tapePath, "--port", "0"],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
  );
  let replayErr = "";
  const replayUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`http-proxy replay timeout: ${replayErr}`)), 5000);
    replayProc.stderr.on("data", (chunk) => {
      replayErr += chunk.toString("utf8");
      const m = replayErr.match(/listen=(http:\/\/127\.0\.0\.1:\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    replayProc.on("error", reject);
  });

  try {
    const repRes = await fetch(replayUrl + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "replay-1",
        method: "tools/call",
        params: { name: "calculate_invoice", arguments: { amount: 80 } },
      }),
    });
    const repJson = await repRes.json();
    assert.equal(repJson.id, "replay-1");
    assert.equal(JSON.parse(repJson.result.content[0].text).total, 88);
  } finally {
    replayProc.kill("SIGTERM");
    await new Promise((r) => replayProc.once("close", r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("10. Retry-loop detection (--max-retries) logs [LOOP DETECTED], records alert, and exits 1", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-tape-loop-"));
  const loopTapePath = path.join(tmpDir, "loop.tape.json");

  try {
    const { code, stderr } = await runProxySession(
      ["--max-retries", "2", "--record", loopTapePath, "--", process.execPath, MOCK_SERVER_PATH],
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_weather", arguments: { city: "Tokyo" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_weather", arguments: { city: "Tokyo" } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_weather", arguments: { city: "Tokyo" } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_weather", arguments: { city: "Tokyo" } } },
      ]
    );

    assert.equal(code, 1, "Process must exit with non-zero code 1 on retry loop");
    assert.match(stderr, /\[LOOP DETECTED\]/);

    const tape = JSON.parse(fs.readFileSync(loopTapePath, "utf8"));
    assert.ok(tape.loopDetected, "Tape should record loopDetected metadata");
    assert.equal(tape.loopDetected.toolName, "get_weather");
    assert.equal(tape.loopDetected.retries, 3);
    assert.equal(tape.loopDetected.maxRetries, 2);

    // Verify Viewer UI renders v0.2 features (transport badge, loop banner, Faults Only, Copy Replay Command)
    const viewProc = spawn(
      process.execPath,
      [CLI_PATH, "view", loopTapePath, "--port", "0"],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
    );
    try {
      const viewUrl = await new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error(`Viewer timeout: ${buf}`)), 5000);
        viewProc.stderr.on("data", (c) => {
          buf += c.toString("utf8");
          const m = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
          if (m) {
            clearTimeout(timer);
            resolve(m[0]);
          }
        });
      });

      const html = await (await fetch(viewUrl + "/")).text();
      assert.match(html, /transportBadge/);
      assert.match(html, /Copy Replay Command/);
      assert.match(html, /Faults Only/);
      assert.match(html, /RETRY LOOP DETECTED/);
    } finally {
      viewProc.kill("SIGTERM");
      await new Promise((r) => viewProc.once("close", r));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("11. HTTP proxy retry-loop detection (--max-retries) returns 429 and exits 1", async () => {
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const targetUrl = `http://127.0.0.1:${upstream.address().port}/mcp`;

  const proxyProc = spawn(
    process.execPath,
    [CLI_PATH, "http-proxy", "--target", targetUrl, "--port", "0", "--max-retries", "1"],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
  );

  let errBuf = "";
  const listenUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout: ${errBuf}`)), 5000);
    proxyProc.stderr.on("data", (c) => {
      errBuf += c.toString("utf8");
      const m = errBuf.match(/listen=(http:\/\/127\.0\.0\.1:\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
  });

  const exitPromise = new Promise((resolve) => proxyProc.once("close", resolve));

  try {
    const callBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_weather", arguments: { city: "NYC" } },
    });

    const r1 = await fetch(listenUrl + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: callBody,
    });
    assert.equal(r1.status, 200);

    const r2 = await fetch(listenUrl + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: callBody,
    });
    assert.equal(r2.status, 200);

    const r3 = await fetch(listenUrl + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: callBody,
    });
    assert.equal(r3.status, 429);
    const body3 = await r3.json();
    assert.equal(body3.error.code, -32005);

    const exitCode = await exitPromise;
    assert.equal(exitCode, 1);
    assert.match(errBuf, /\[LOOP DETECTED\]/);
  } finally {
    await new Promise((r) => upstream.close(r));
  }
});
