// Minimal MCP JSON-RPC client over the authenticated bridge (role "mcp").

import { WebSocket as WsWebSocket } from "ws";
import { waitFor } from "./support.mjs";

class McpClient {
  constructor(ws, rpcPort) {
    this.ws = ws;
    this.rpcPort = rpcPort;
    this.nextId = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "mcp" && msg.message && msg.message.id !== undefined) {
        const waiter = this.pending.get(msg.message.id);
        if (waiter) {
          this.pending.delete(msg.message.id);
          waiter(msg.message);
        }
      }
    });
    ws.addEventListener("close", () => {
      for (const [, waiter] of this.pending) waiter({ error: { message: "bridge connection closed" } });
      this.pending.clear();
    });
  }

  static async open(port, token) {
    const ws = new WsWebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((res, rej) => {
      ws.once("open", res);
      ws.once("error", rej);
    });
    const client = new McpClient(ws, port);
    ws.send(
      JSON.stringify({
        v: 1,
        type: "hello",
        token,
        role: "mcp",
        extensionVersion: "e2e",
        browser: { name: "e2e", version: "1" },
        instanceId: "e2e",
      }),
    );
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("no mcp-ready")), 4000);
      const onMsg = (ev) => {
        let m;
        try {
          m = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (m.type === "mcp-ready") {
          clearTimeout(timer);
          ws.removeEventListener("message", onMsg);
          res();
        } else if (m.type === "error") {
          clearTimeout(timer);
          ws.removeEventListener("message", onMsg);
          rej(new Error(`bridge rejected mcp hello: ${m.code || "error"}`));
        }
      };
      ws.addEventListener("message", onMsg);
    });
    await client.rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "inspect-e2e", version: "1" },
    });
    ws.send(JSON.stringify({ v: 1, type: "mcp", message: { jsonrpc: "2.0", method: "notifications/initialized" } }));
    return client;
  }

  async rpc(method, params) {
    const id = ++this.nextId;
    const result = await new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`rpc timeout: ${method}`));
      }, 8000);
      this.pending.set(id, (m) => {
        clearTimeout(timer);
        if (m.error) rej(new Error(`rpc error: ${m.error.message || "unknown"}`));
        else res(m.result);
      });
      this.ws.send(JSON.stringify({ v: 1, type: "mcp", message: { jsonrpc: "2.0", id, method, params } }));
    });
    return result;
  }

  async call(name, args = {}) {
    const res = await this.rpc("tools/call", { name, arguments: args });
    return {
      isError: res?.isError === true,
      text: res?.content?.[0]?.text ?? "",
      data: res?.structuredContent ?? {},
    };
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export async function openMcp(port, token, timeout = 12000) {
  return waitFor(
    async () => {
      try {
        return await McpClient.open(port, token);
      } catch {
        return null;
      }
    },
    "MCP bridge connection",
    timeout,
    150,
  );
}
