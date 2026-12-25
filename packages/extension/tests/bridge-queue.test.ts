// Offline queue cap and reconnect backoff of the service-worker bridge client, with fake timers
// and a fake WebSocket. No network and no real token.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "../src/lib/protocol.js";

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
  accept(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ type: "welcome", serverVersion: "0.1.0" }) });
  }
}

const latest = (): FakeSocket => FakeSocket.all[FakeSocket.all.length - 1]!;
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

async function loadBridge(): Promise<typeof import("../src/background/bridge.js")> {
  vi.resetModules();
  return import("../src/background/bridge.js");
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  const local: Record<string, unknown> = { [STORAGE_KEYS.token]: "not-a-real-token-for-unit-test" };
  const area = {
    get: async (key: string) => (key in local ? { [key]: local[key] } : {}),
    set: async (items: Record<string, unknown>) => void Object.assign(local, items),
    remove: async (key: string) => void delete local[key],
  };
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("chrome", {
    storage: { local: area, session: area },
    runtime: { sendMessage: async () => undefined },
    tabs: { query: async () => [] },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("bridge client while the daemon is away", () => {
  it("retries after 1, 2, 4, 8 then 15 s, and starts again at 1 s after a successful connection", async () => {
    const bridge = await loadBridge();
    await bridge.ensureConnected();
    expect(latest().url).toBe("ws://127.0.0.1:43190");

    const expectRetryAfter = async (delay: number): Promise<void> => {
      const before = FakeSocket.all.length;
      latest().close();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(FakeSocket.all.length, `no retry before ${delay} ms`).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeSocket.all.length, `one retry at ${delay} ms`).toBe(before + 1);
    };
    for (const delay of [1000, 2000, 4000, 8000, 15000, 15000]) await expectRetryAfter(delay);

    latest().accept();
    await settle();
    expect(bridge.connectionView().state).toBe("connected");
    await expectRetryAfter(1000);
  });

  it("keeps the newest 500 queued frames and flushes them once, in order, after the hello", async () => {
    const bridge = await loadBridge();
    await bridge.ensureConnected();
    for (let n = 1; n <= 620; n++) bridge.sendFrame({ type: "event", n });
    expect(latest().sent).toHaveLength(0);

    latest().accept();
    await settle();
    expect(latest().sent[0]!.type).toBe("hello");
    const events = latest().sent.filter((f) => f.type === "event").map((f) => f.n);
    expect(events).toEqual(Array.from({ length: 500 }, (_, i) => 121 + i));

    latest().close();
    await vi.advanceTimersByTimeAsync(1000);
    latest().accept();
    await settle();
    expect(latest().sent.filter((f) => f.type === "event")).toHaveLength(0);
  });

  it("stops retrying when the token is rejected", async () => {
    const bridge = await loadBridge();
    await bridge.ensureConnected();
    const sock = latest();
    sock.readyState = FakeSocket.OPEN;
    sock.onopen?.();
    sock.onmessage?.({ data: JSON.stringify({ type: "error", code: "AUTH_FAILED" }) });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(bridge.connectionView().state).toBe("rejected");
    expect(FakeSocket.all).toHaveLength(1);
  });
});
