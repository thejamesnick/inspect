import WebSocket from "ws";

type Msg = Record<string, unknown>;

/** Minimal bridge client for tests: behaves like the extension / replay injector. */
export class TestBridgeClient {
  private queue: Msg[] = [];
  private waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void; timer: NodeJS.Timeout }> = [];
  private closed = false;
  closeInfo: { code?: number; reason?: string } = {};

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      let msg: Msg;
      try {
        msg = JSON.parse(String(data)) as Msg;
      } catch {
        return;
      }
      this.queue.push(msg);
      this.flush();
    });
    ws.on("close", (code, reason) => {
      this.closed = true;
      this.closeInfo = { code, reason: String(reason) };
    });
  }

  static async open(port: number, origin?: string): Promise<TestBridgeClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
    });
    return new TestBridgeClient(ws);
  }

  static async paired(port: number, token: string): Promise<TestBridgeClient> {
    const c = await TestBridgeClient.open(port);
    c.send({ type: "hello", token, extensionVersion: "0.1.0-test", browser: { name: "TestBrowser", version: "1" }, instanceId: "test" });
    const reply = await c.next((m) => m.type === "welcome" || m.type === "error");
    if (reply.type !== "welcome") throw new Error(`hello rejected: ${String(reply.code)}`);
    return c;
  }

  send(msg: Msg): void {
    this.ws.send(JSON.stringify({ v: 1, ...msg }));
  }

  next(pred: (m: Msg) => boolean, timeoutMs = 3000): Promise<Msg> {
    const idx = this.queue.findIndex(pred);
    if (idx >= 0) {
      const [m] = this.queue.splice(idx, 1);
      return Promise.resolve(m!);
    }
    return new Promise<Msg>((resolve, reject) => {
      const waiter = {
        pred,
        resolve: (m: Msg) => {
          clearTimeout(waiter.timer);
          resolve(m);
        },
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(new Error("timed out waiting for bridge message"));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  waitClosed(timeoutMs = 3000): Promise<{ code?: number; reason?: string }> {
    if (this.closed) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timed out waiting for close")), timeoutMs);
      this.ws.once("close", (code, reason) => {
        clearTimeout(t);
        resolve({ code, reason: String(reason) });
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    const done = new Promise<void>((resolve) => this.ws.once("close", () => resolve()));
    this.ws.close();
    await Promise.race([done, new Promise<void>((r) => setTimeout(r, 500))]);
  }

  private flush(): void {
    for (const w of Array.from(this.waiters)) {
      const idx = this.queue.findIndex(w.pred);
      if (idx >= 0) {
        const [m] = this.queue.splice(idx, 1);
        this.waiters = this.waiters.filter((x) => x !== w);
        w.resolve(m!);
      }
    }
  }
}
