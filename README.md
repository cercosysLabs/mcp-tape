# mcp-tape (v0.2)

**Charles Proxy for AI Agents & MCP** — an open-source, lightweight, zero-runtime-dependency Node.js + TypeScript CLI tool to **intercept**, **record**, **replay**, and **chaos-test** any **stdio** or **Streamable HTTP / SSE** [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server.

## Features

- **Transparent stdio MCP Proxy (`mcp-tape proxy -- <command>`)**:
  - Spawns any local MCP server as a child process and proxies newline-delimited JSON-RPC 2.0 over `stdin`/`stdout` without breaking MCP handshakes.
  - Logs every request, tool call, latency, and response neatly to `stderr` so `stdout` stays 100% pure for the MCP protocol.
- **Streamable HTTP / SSE Proxy (`mcp-tape http-proxy --target <url> --port <port>`)** *(v0.2)*:
  - Proxies standard HTTP `POST` JSON-RPC and streaming `text/event-stream` (SSE / Streamable HTTP) responses in real time without buffering or breaking streaming chunks.
  - Supports `--record`, `--replay`, `--max-retries`, and all chaos injection flags.
- **Per-Tool Chaos Injection & Config Rules**:
  - `--delay <ms>`: Add artificial latency before forwarding tool responses (e.g., `--delay 5000`).
  - `--fail-rate <0-1>`: Randomly inject a JSON-RPC error or simulated timeout response (`-32603` / `-32001`).
  - `--corrupt-json`: Mutate response payloads with `null` and missing fields to test silent schema drift handling.
  - `--chaos-tool <name,...>` *(v0.2)*: Restrict chaos injection to specific tools (repeatable or comma-separated) while leaving other tools untouched.
  - `--chaos-config <file.json>` *(v0.2)*: Fine-grained per-tool rules (`delayMs`, `failRate`, `corruptJson`, `errorCode`).
- **Retry-Loop Detection & CI/CD Exit Codes** *(v0.2)*:
  - `--max-retries <n>`: Detects when the same tool + identical arguments are retried more than `<n>` times within `--retry-window <ms>` (default `30000` ms).
  - Logs a clear `[LOOP DETECTED]` alert to `stderr`, records `loopDetected` in the `.tape.json`, and exits with code `1` so CI/CD pipelines fail automatically.
- **Deterministic Record & Replay**:
  - `--record <file.tape.json>`: Save all intercepted request/response pairs, transport metadata, latencies, and injected faults into a clean JSON tape file.
  - `--replay <file.tape.json>`: Serve responses directly from the tape file without running the real backend server, keeping CI/CD tests fast and deterministic.
- **Local Dark-Mode Web Viewer (`mcp-tape view <file.tape.json>`)**:
  - Zero-build dark-mode local HTTP UI with `STDIO` / `HTTP` transport badges, retry-loop warning banners, a **Faults Only** filter toggle, a **Copy Replay Command** button in the top bar, proportional latency bars, and syntax-highlighted JSON request/response inspection.

---

## Project Structure

```text
mcp-tape/
├── package.json
├── tsconfig.json
├── README.md
├── src/
│   ├── cli.ts         # CLI argument parser (`proxy`, `http-proxy`, and `view`)
│   ├── proxy.ts       # stdio MCP proxy, child lifecycle, chaos & record/replay orchestration
│   ├── http-proxy.ts  # Streamable HTTP & SSE proxy server
│   ├── chaos.ts       # Per-tool rule resolution, latency/error injection, schema drift corruption
│   ├── retry-loop.ts  # Sliding-window retry-loop detector for CI/CD enforcement
│   ├── tape.ts        # .tape.json recorder & deterministic canonical-JSON replay engine
│   ├── jsonrpc.ts     # Line-buffered JSON-RPC 2.0 stream parser & canonicalizer
│   ├── logger.ts      # Pure-stderr colorized traffic logger
│   ├── viewer.ts      # Local HTTP server + self-contained dark-mode web UI
│   └── types.ts       # TypeScript interfaces for JSON-RPC, tapes, and chaos options
├── examples/
│   └── mock-mcp-server.js   # Tiny dependency-free mock MCP server for immediate testing
└── test/
    └── mcp-tape.test.mjs    # Automated integration tests using node:test
```

---

## Quickstart & Build

```bash
npm install
npm run build
npm test
```

Optionally link `mcp-tape` globally so you can invoke `mcp-tape` directly anywhere:

```bash
npm link
```

*(If not linked globally, replace `mcp-tape` below with `node dist/cli.js`.)*

---

## Demo Commands

### 1. Record a stdio MCP session to `demo.tape.json`

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"demo","version":"1.0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_weather","arguments":{"city":"Tokyo"}}}' \
  '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"calculate_invoice","arguments":{"amount":200,"taxRate":0.15}}}' \
  | node dist/cli.js proxy --record demo.tape.json -- node examples/mock-mcp-server.js
```

### 2. Per-Tool Chaos Targeting (`--chaos-tool` & `--chaos-config`)

Target only `get_weather` with a 2s delay and failure rate while leaving `calculate_invoice` untouched:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_weather","arguments":{"city":"Berlin"}}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"calculate_invoice","arguments":{"amount":100,"taxRate":0.1}}}' \
  | node dist/cli.js proxy --chaos-tool get_weather --delay 2000 --fail-rate 0.5 -- node examples/mock-mcp-server.js
```

Or load fine-grained per-tool rules from a JSON config file (`chaos.json`):

```json
{
  "tools": {
    "get_weather": { "delayMs": 1500, "failRate": 0.5, "errorCode": -32001 },
    "calculate_invoice": { "corruptJson": true }
  }
}
```

```bash
node dist/cli.js proxy --chaos-config chaos.json --record chaos.tape.json -- node examples/mock-mcp-server.js
```

### 3. Streamable HTTP / SSE Proxy (`http-proxy`)

Proxy an upstream HTTP / SSE MCP server on `http://127.0.0.1:4120`:

```bash
node dist/cli.js http-proxy \
  --target http://127.0.0.1:3001/mcp \
  --port 4120 \
  --chaos-tool get_weather \
  --delay 1000 \
  --record http.tape.json
```

Replay an HTTP tape in CI without starting the upstream server:

```bash
node dist/cli.js http-proxy --replay http.tape.json --port 4120
```

### 4. Retry-Loop Detection for CI/CD (`--max-retries`)

Fail the process with exit code `1` and log `[LOOP DETECTED]` if an agent retries the same tool + arguments more than 2 times within 30s:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_weather","arguments":{"city":"Tokyo"}}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_weather","arguments":{"city":"Tokyo"}}}' \
  '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_weather","arguments":{"city":"Tokyo"}}}' \
  '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"get_weather","arguments":{"city":"Tokyo"}}}' \
  | node dist/cli.js proxy --max-retries 2 --record loop.tape.json -- node examples/mock-mcp-server.js
```

### 5. Deterministic Replay (stdio) & Local Web Viewer

```bash
# Deterministic stdio replay (no backend spawned)
printf '%s\n' \
  '{"jsonrpc":"2.0","id":"ci-1","method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":"ci-2","method":"tools/call","params":{"name":"calculate_invoice","arguments":{"taxRate":0.15,"amount":200}}}' \
  | node dist/cli.js proxy --replay demo.tape.json

# Open local dark-mode web viewer (http://127.0.0.1:4110)
node dist/cli.js view chaos.tape.json
```
