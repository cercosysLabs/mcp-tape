#!/usr/bin/env node

import * as readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const TOOLS = [
  {
    name: "get_weather",
    description: "Returns current mock weather metrics for a city.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City name" },
      },
      required: ["city"],
    },
  },
  {
    name: "calculate_invoice",
    description: "Calculates line-item subtotal, tax, and total in USD.",
    inputSchema: {
      type: "object",
      properties: {
        amount: { type: "number" },
        taxRate: { type: "number" },
      },
      required: ["amount"],
    },
  },
];

process.stderr.write("[mock-mcp-server] Ready on stdio\n");

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Notifications have no id
  if (req.id === undefined) {
    return;
  }

  switch (req.method) {
    case "initialize": {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp-server", version: "0.1.0" },
        },
      });
      break;
    }

    case "ping": {
      send({ jsonrpc: "2.0", id: req.id, result: {} });
      break;
    }

    case "tools/list": {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: { tools: TOOLS },
      });
      break;
    }

    case "tools/call": {
      const name = req.params?.name;
      const args = req.params?.arguments ?? {};

      if (name === "get_weather") {
        const city = String(args.city ?? "San Francisco");
        const payload = {
          city,
          temperatureC: 21,
          condition: "Clear",
          humidityPct: 58,
        };
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        });
        break;
      }

      if (name === "calculate_invoice") {
        const amount = Number(args.amount ?? 100);
        const taxRate = Number(args.taxRate ?? 0.1);
        const tax = Number((amount * taxRate).toFixed(2));
        const total = Number((amount + tax).toFixed(2));
        const payload = {
          subtotal: amount,
          taxRate,
          tax,
          total,
          currency: "USD",
        };
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        });
        break;
      }

      send({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32602,
          message: `Unknown tool: ${String(name)}`,
        },
      });
      break;
    }

    default: {
      send({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32601,
          message: `Method not found: ${req.method}`,
        },
      });
    }
  }
});
