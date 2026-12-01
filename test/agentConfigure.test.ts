// src/agent/index.ts: configure() (crossfade / autoplay set once per connection, retried when
// it fails), slow /status answers, and the autoplay restore at quit (and after a crash). The
// service and config modules are replaced; the settings are read when index.ts loads, so each
// test loads a fresh copy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const requestMock = vi.hoisted(() => vi.fn());
/** What findAgent() and startFailure() answer. */
const svc = vi.hoisted(() => ({ agent: null as string | null, failure: null as string | null }));
vi.mock("../src/agent/service", () => ({
  agentMissing: () => "missing",
  findAgent: () => svc.agent,
  isRefused: (e: unknown) => (e as { code?: string })?.code === "ECONNREFUSED",
  isTimeout: (e: unknown) => e instanceof Error && e.message === "timeout",
  PORT: 7654,
  request: requestMock,
  startFailure: () => svc.failure,
  startService: () => true,
  STOREFRONT: "us",
}));

/**
 * The parts of electron that index.ts uses, plus powerMonitor (not in test/setup.ts's
 * stand-in). Hoisted, so every fresh load() of index.ts gets the same objects.
 */
const electron = vi.hoisted(() => {
  const handlers = new Map<string, Set<() => void>>();
  const powerMonitor = {
    on: vi.fn((e: string, f: () => void) => handlers.set(e, (handlers.get(e) ?? new Set()).add(f))),
    removeListener: vi.fn((e: string, f: () => void) => handlers.get(e)?.delete(f)),
    emit: (e: string) => handlers.get(e)?.forEach((f) => f()),
    reset: () => handlers.clear(),
  };
  return {
    app: { getName: () => "Sidra", isPackaged: false, getPath: (n: string) => `/tmp/sidra-test/${n}`, on: vi.fn(), quit: vi.fn() },
    ipcMain: { on: vi.fn(), handle: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
    net: { fetch: vi.fn() },
    powerMonitor,
  };
});
vi.mock("electron", () => electron);

/** The stored marker: Sidra turned the engine's autoplay off (survives a load(), like a crash). */
const marker = vi.hoisted(() => ({ off: false }));
vi.mock("../src/config", () => ({
  getAgentAutoplayOff: () => marker.off,
  setAgentAutoplayOff: (off: boolean) => (marker.off = off),
}));

const ENV = ["AM_WEBUI_CROSSFADE", "AM_WEBUI_SEAMLESS", "AM_WEBUI_KEEP_SERVICE", "AM_WEBUI_ATMOS"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

const ok = (status = 200, json: Record<string, unknown> | null = { ok: true }) =>
  Promise.resolve({ status, json });
const refused = () => Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
const timeout = () => Promise.reject(new Error("timeout"));

/** A ready status; crossfade and autoplay as the engine has them. */
const status = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  engine: "ready",
  ready: true,
  crossfade: { on: true, seconds: 6 },
  autoplay: true,
  upNext: [],
  ...over,
});

const posts = (): string[] =>
  requestMock.mock.calls.filter((c) => c[0] === "POST").map((c) => c[1] as string);

async function load(env: Record<string, string> = {}) {
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, env);
  vi.resetModules();
  return import("../src/agent/index");
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  requestMock.mockReset();
  requestMock.mockImplementation(() => ok());
  marker.off = false;
  svc.agent = null;
  svc.failure = null;
});

afterEach(() => {
  vi.useRealTimers();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("configure", () => {
  it("turns autoplay off once when the engine's crossfade is on", async () => {
    const { configure } = await load();
    configure(status());
    await flush();
    configure(status());
    await flush();
    expect(posts()).toEqual(["/autoplay?on=0"]);
  });

  it("does not turn autoplay off with AM_WEBUI_CROSSFADE=0 although the engine's crossfade is on", async () => {
    const { configure } = await load({ AM_WEBUI_CROSSFADE: "0" });
    configure(status());
    await flush();
    configure(status({ crossfade: { on: false, seconds: 6 } }));
    await flush();
    expect(posts()).toEqual(["/crossfade?on=0"]);
  });

  it("sets crossfade first and autoplay after, with the crossfade just set", async () => {
    const { configure } = await load({ AM_WEBUI_CROSSFADE: "8" });
    configure(status({ crossfade: { on: false, seconds: 6 } }));
    await flush();
    expect(posts()).toEqual(["/crossfade?on=1&s=8"]);
    configure(status({ crossfade: { on: false, seconds: 6 } })); // status not updated yet
    await flush();
    expect(posts()).toEqual(["/crossfade?on=1&s=8", "/autoplay?on=0"]);
  });

  it("leaves autoplay alone with AM_WEBUI_SEAMLESS=0 or when it is off already", async () => {
    let m = await load({ AM_WEBUI_SEAMLESS: "0" });
    m.configure(status());
    await flush();
    m = await load();
    m.configure(status({ autoplay: false }));
    await flush();
    expect(posts()).toEqual([]);
  });

  it("sets the Atmos setting once with AM_WEBUI_ATMOS, and only on a service that has it", async () => {
    let m = await load({ AM_WEBUI_ATMOS: "off", AM_WEBUI_SEAMLESS: "0" });
    m.configure(status({ atmos: "auto" }));
    await flush();
    m.configure(status({ atmos: "auto" })); // status not updated yet
    await flush();
    m.configure(status({ atmos: "off" }));
    await flush();
    expect(posts()).toEqual(["/atmos?mode=off"]);
    m = await load({ AM_WEBUI_ATMOS: "off", AM_WEBUI_SEAMLESS: "0" });
    m.configure(status());
    m.configure(status({ atmos: "unknown" }));
    m = await load({ AM_WEBUI_SEAMLESS: "0" });
    m.configure(status({ atmos: "auto" }));
    await flush();
    expect(posts()).toEqual(["/atmos?mode=off"]);
  });

  it("turns the engine's shuffle and repeat off once, and again after a lost connection", async () => {
    const { configure } = await load({ AM_WEBUI_SEAMLESS: "0" });
    const on = { shuffle: "tracks", repeat: "one" };
    configure(status(on));
    await flush();
    configure(status(on)); // status not updated yet
    await flush();
    expect(posts()).toEqual(["/shuffle?mode=off", "/repeat?mode=off"]);
    configure({ engine: "starting" });
    configure(status({ shuffle: "albums", repeat: "all" }));
    await flush();
    expect(posts()).toHaveLength(4);
    expect(posts().slice(2)).toEqual(["/shuffle?mode=off", "/repeat?mode=off"]);
  });

  it("leaves shuffle and repeat alone when off, forced off or missing", async () => {
    const { configure } = await load({ AM_WEBUI_SEAMLESS: "0" });
    configure(status({ shuffle: "off", repeat: "off" }));
    configure(status({ shuffle: "forceoff", repeat: "off" }));
    configure(status());
    await flush();
    expect(posts()).toEqual([]);
  });

  it("waits while the modes are unknown, then turns them off", async () => {
    const { configure } = await load({ AM_WEBUI_SEAMLESS: "0" });
    configure(status({ shuffle: "unknown", repeat: "unknown" }));
    await flush();
    expect(posts()).toEqual([]);
    configure(status({ shuffle: "tracks", repeat: "all" }));
    await flush();
    expect(posts()).toEqual(["/shuffle?mode=off", "/repeat?mode=off"]);
  });

  it("retries shuffle off a bounded number of times", async () => {
    requestMock.mockImplementation(() => Promise.reject(new Error("boom")));
    const { configure } = await load({ AM_WEBUI_SEAMLESS: "0" });
    for (let i = 0; i < 80; i++) {
      configure(status({ shuffle: "tracks" }));
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(posts()).toEqual(Array(3).fill("/shuffle?mode=off"));
  });

  it("leaves a service without these settings alone", async () => {
    const { configure } = await load({ AM_WEBUI_CROSSFADE: "5" });
    configure({ engine: "ready", ready: true });
    configure(status({ crossfade: { on: false, seconds: 0 }, autoplay: undefined, upNext: undefined }));
    await flush();
    expect(posts()).toEqual([]);
  });

  it("sets everything again after the connection was lost", async () => {
    const { configure } = await load();
    configure(status());
    await flush();
    configure({ engine: "starting" });
    configure(status());
    await flush();
    expect(posts()).toEqual(["/autoplay?on=0", "/autoplay?on=0"]);
  });

  it("retries a failed or non-2xx request a bounded number of times, spaced apart", async () => {
    requestMock.mockImplementation(() => Promise.reject(new Error("boom")));
    const { configure } = await load();
    const poll = async (): Promise<void> => {
      configure(status());
      await flush();
    };
    await poll();
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(250); // the poll interval
      await poll();
    }
    expect(posts()).toHaveLength(3);
    requestMock.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    await poll();
    expect(posts()).toEqual([]);
  });

  it("waits for the crossfade request, and goes by the engine's crossfade once it was given up", async () => {
    requestMock.mockImplementation((_m: string, p: string) =>
      p.startsWith("/crossfade") ? ok(500, null) : ok(),
    );
    const { configure } = await load({ AM_WEBUI_CROSSFADE: "8" });
    for (let i = 0; i < 2; i++) {
      configure(status());
      await flush();
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(posts()).toEqual(["/crossfade?on=1&s=8", "/crossfade?on=1&s=8"]);
    configure(status());
    await flush();
    configure(status());
    await flush();
    expect(posts().slice(2)).toEqual(["/crossfade?on=1&s=8", "/autoplay?on=0"]);
  });

  it("does not send a setting again while its request is under way", async () => {
    requestMock.mockImplementation(() => new Promise(() => {}));
    const { configure } = await load();
    configure(status());
    await vi.advanceTimersByTimeAsync(20_000);
    configure(status());
    expect(posts()).toEqual(["/autoplay?on=0"]);
  });

  it("stops retrying once a request succeeds", async () => {
    requestMock.mockImplementationOnce(() => ok(500, null));
    const { configure } = await load();
    configure(status());
    await flush();
    configure(status()); // too early for a retry
    await flush();
    expect(posts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    configure(status());
    await flush();
    await vi.advanceTimersByTimeAsync(20_000);
    configure(status());
    await flush();
    expect(posts()).toEqual(["/autoplay?on=0", "/autoplay?on=0"]);
  });

  it("ignores the answer of a lost connection", async () => {
    let resolve!: (v: unknown) => void;
    requestMock.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const { configure } = await load();
    configure(status());
    configure({ engine: "starting" });
    resolve({ status: 200, json: {} });
    await flush();
    configure(status());
    await flush();
    expect(posts()).toEqual(["/autoplay?on=0", "/autoplay?on=0"]);
  });

  it("does not take a lost connection's crossfade for the new one's", async () => {
    let resolve!: (v: unknown) => void;
    requestMock.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    requestMock.mockImplementation(() => ok(500, null));
    const { configure } = await load({ AM_WEBUI_CROSSFADE: "8" });
    const off = status({ crossfade: { on: false, seconds: 6 } });
    configure(off);
    configure({ engine: "starting" });
    configure(off);
    resolve({ status: 200, json: {} });
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      configure(off);
    }
    // the new connection's attempts all failed: crossfade is off, so autoplay stays
    expect(posts()).toEqual(Array(4).fill("/crossfade?on=1&s=8"));
  });

  it("does not count crossfade as given up while its last request is under way", async () => {
    requestMock.mockImplementationOnce(() => ok(500)).mockImplementationOnce(() => ok(500));
    requestMock.mockImplementation(() => new Promise(() => {}));
    const { configure } = await load({ AM_WEBUI_CROSSFADE: "0" });
    for (let i = 0; i < 4; i++) {
      configure(status());
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(posts()).toEqual(Array(3).fill("/crossfade?on=0"));
  });
});

describe("poll", () => {
  const answer = (...steps: (() => Promise<unknown>)[]) => {
    for (const s of steps) requestMock.mockImplementationOnce(s);
  };
  const ready = () => ok(200, { ready: true, crossfade: { on: false, seconds: 6 } });

  it("reports a hung engine as lost after a bound, and sets up again", async () => {
    const { poll } = await load({ AM_WEBUI_CROSSFADE: "5" });
    answer(ready);
    await poll();
    await flush();
    answer(timeout);
    await poll(); // held
    await vi.advanceTimersByTimeAsync(61_000);
    answer(timeout);
    await poll(); // too long: starting, which resets
    answer(ready);
    await poll();
    await flush();
    expect(posts()).toEqual(["/crossfade?on=1&s=5", "/crossfade?on=1&s=5"]);
  });

  it("resets on a refused connection", async () => {
    const { poll } = await load({ AM_WEBUI_CROSSFADE: "5" });
    answer(ready);
    await poll();
    await flush();
    answer(refused, ready);
    await poll(); // refused: reset
    await poll();
    await flush();
    expect(posts()).toEqual(["/crossfade?on=1&s=5", "/crossfade?on=1&s=5"]);
  });

  it("does not reset on a timeout", async () => {
    const { poll } = await load({ AM_WEBUI_CROSSFADE: "5" });
    answer(ready);
    await poll();
    await flush();
    answer(timeout, ready);
    await poll();
    await poll();
    await flush();
    expect(posts()).toEqual(["/crossfade?on=1&s=5"]);
  });
});

describe("long-poll", () => {
  const gets = (): string[] =>
    requestMock.mock.calls.filter((c) => c[0] === "GET").map((c) => c[1] as string);
  const reply = (over: Record<string, unknown>) => () => ok(200, { ready: true, ...over });

  it("asks plainly first and without a rev, long-polls with one, plain again once refused", async () => {
    const { poll } = await load({ AM_WEBUI_SEAMLESS: "0" });
    requestMock.mockImplementationOnce(reply({}));
    await poll();
    requestMock.mockImplementationOnce(reply({ rev: 7 }));
    await poll();
    requestMock.mockImplementationOnce(refused); // the follow-up after 20 ms
    await vi.advanceTimersByTimeAsync(20);
    requestMock.mockImplementationOnce(reply({}));
    await poll();
    expect(gets()).toEqual(["/status", "/status", "/status?wait=250&rev=7", "/status"]);
  });

  it("starts the next poll 20 ms after an answer with a rev, not after one without", async () => {
    const { poll } = await load({ AM_WEBUI_SEAMLESS: "0" });
    requestMock.mockImplementationOnce(reply({}));
    await poll();
    await vi.advanceTimersByTimeAsync(100);
    expect(gets()).toHaveLength(1);
    requestMock.mockImplementationOnce(reply({ rev: 1 }));
    await poll();
    await vi.advanceTimersByTimeAsync(19);
    expect(gets()).toHaveLength(2);
    requestMock.mockImplementationOnce(refused);
    await vi.advanceTimersByTimeAsync(1);
    expect(gets()).toEqual(["/status", "/status", "/status?wait=250&rev=1"]);
  });
});

describe("poll and the page", () => {
  it("sends no status while a slow one is held, but says so when there was no connection", async () => {
    const { initAgent } = await load();
    const sent: unknown[] = [];
    const contents = {
      isDestroyed: () => false,
      send: (_c: string, s: { engine: string }) => sent.push(s.engine),
    };
    initAgent((() => ({ isDestroyed: () => false, webContents: contents })) as never);
    const step = async (how: () => Promise<unknown>): Promise<void> => {
      requestMock.mockImplementationOnce(how);
      await vi.advanceTimersByTimeAsync(250);
    };
    await step(timeout);
    expect(sent).toEqual(["starting"]);
    await step(() => ok(200, { ready: true }));
    await step(timeout);
    expect(sent).toEqual(["starting", "ready"]);
    // answered, then slow again much later: a new hold, not the end of the old one
    await step(() => ok(200, { ready: true }));
    vi.setSystemTime(Date.now() + 61_000);
    await step(timeout);
    expect(sent).toEqual(["starting", "ready", "ready"]);
  });
});

describe("autoplay after a crash", () => {
  it("marks autoplay as turned off from the request on", async () => {
    requestMock.mockImplementationOnce(timeout);
    const { configure } = await load();
    configure(status());
    await flush();
    expect(marker.off).toBe(true);
  });

  it("turns it back on at the next start when that start does not turn it off", async () => {
    marker.off = true;
    let m = await load({ AM_WEBUI_CROSSFADE: "0" });
    m.configure(status({ crossfade: { on: false, seconds: 6 }, autoplay: false }));
    await flush();
    m.configure(status({ crossfade: { on: false, seconds: 6 }, autoplay: false })); // status not updated yet
    await flush();
    expect(posts()).toEqual(["/autoplay?on=1"]);
    expect(marker.off).toBe(true); // cleared by a status that shows it on
    m.configure(status({ crossfade: { on: false, seconds: 6 }, autoplay: true }));
    expect(marker.off).toBe(false);
    marker.off = true;
    m = await load({ AM_WEBUI_SEAMLESS: "0" });
    m.configure(status({ autoplay: false }));
    await flush();
    m.configure(status({ autoplay: true }));
    expect(posts()).toEqual(["/autoplay?on=1", "/autoplay?on=1"]);
    expect(marker.off).toBe(false);
  });

  it("keeps the mark while the restore is pending (202: nothing played yet)", async () => {
    marker.off = true;
    requestMock.mockImplementation(() => ok(202, { ok: true, autoplay: false, pending: true }));
    const { configure } = await load({ AM_WEBUI_SEAMLESS: "0" });
    configure(status({ autoplay: false }));
    await flush();
    configure(status({ autoplay: false }));
    await flush();
    expect(posts()).toEqual(["/autoplay?on=1"]); // accepted: not sent again
    expect(marker.off).toBe(true);
    configure(status({ autoplay: true })); // something played
    expect(marker.off).toBe(false);
  });

  it("waits for the crossfade being set before it decides", async () => {
    marker.off = true;
    const { configure } = await load({ AM_WEBUI_CROSSFADE: "0" });
    configure(status({ autoplay: false })); // crossfade still on in the engine
    await flush();
    expect(posts()).toEqual(["/crossfade?on=0"]);
    configure(status({ crossfade: { on: false, seconds: 6 }, autoplay: false }));
    await flush();
    expect(posts()).toEqual(["/crossfade?on=0", "/autoplay?on=1"]);
  });

  it("keeps the mark while the restore fails, and drops it when autoplay is on anyway", async () => {
    marker.off = true;
    requestMock.mockImplementation(() => ok(500));
    const { configure } = await load({ AM_WEBUI_SEAMLESS: "0" });
    configure(status({ autoplay: false }));
    await flush();
    expect(posts()).toEqual(["/autoplay?on=1"]);
    expect(marker.off).toBe(true);
    configure(status({ autoplay: true }));
    await flush();
    expect(posts()).toEqual(["/autoplay?on=1"]);
    expect(marker.off).toBe(false);
  });

  it("restores it at quit when the next start keeps it off", async () => {
    marker.off = true;
    const { configure, stopEngine } = await load();
    configure(status({ autoplay: false }));
    await flush();
    expect(posts()).toEqual([]);
    await stopEngine();
    expect(posts()).toEqual(["/stop", "/autoplay?on=1", "/quit"]);
    expect(marker.off).toBe(false);
  });

  it("keeps the mark when the restore at quit is only pending", async () => {
    const { configure, stopEngine } = await load();
    configure(status());
    await flush();
    requestMock.mockImplementation((_m: string, p: string) =>
      p === "/autoplay?on=1" ? ok(202, { ok: true, autoplay: false, pending: true }) : ok(),
    );
    await stopEngine();
    expect(posts()).toEqual(["/autoplay?on=0", "/stop", "/autoplay?on=1", "/quit"]);
    expect(marker.off).toBe(true);
  });

  it("keeps the mark when the restore at quit fails", async () => {
    const { configure, stopEngine } = await load();
    configure(status());
    await flush();
    requestMock.mockImplementation((_m: string, p: string) => (p === "/autoplay?on=1" ? ok(500) : ok()));
    await stopEngine();
    expect(marker.off).toBe(true);
  });
});

describe("stopEngine", () => {
  it("keeps the quit budget when the engine hangs", async () => {
    const { configure, stopEngine } = await load();
    configure(status());
    await flush();
    requestMock.mockClear();
    requestMock.mockImplementation(
      (_m: string, _p: string, ms: number) =>
        new Promise((_r, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
    );
    let done = false;
    void stopEngine().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(3000);
    expect(done).toBe(true);
    expect(posts()).toEqual(["/stop", "/autoplay?on=1", "/quit"]);
    expect(requestMock.mock.calls[1][2]).toBe(1500); // /autoplay may wait for a pending answer (about 1 s)
    expect(requestMock.mock.calls[2][2]).toBe(1000); // the quit keeps a third
  });

  it("restores autoplay although the request that turned it off got no answer", async () => {
    requestMock.mockImplementationOnce(timeout);
    const { configure, stopEngine } = await load();
    configure(status());
    await flush();
    await stopEngine();
    expect(posts()).toEqual(["/autoplay?on=0", "/stop", "/autoplay?on=1", "/quit"]);
  });

  it("refuses page commands and quits once while the engine is being stopped", async () => {
    vi.resetModules();
    const { app, ipcMain } = await import("electron");
    vi.mocked(app.on).mockClear();
    vi.mocked(ipcMain.handle).mockClear();
    vi.mocked(app.quit).mockClear();
    const { initAgent } = await load();
    const contents = {
      isDestroyed: () => false,
      send: () => {},
      mainFrame: { url: "https://music.apple.com/us/new" },
    };
    initAgent((() => ({ isDestroyed: () => false, webContents: contents })) as never);
    const cmd = vi.mocked(ipcMain.handle).mock.calls[0][1];
    const event = { sender: contents, senderFrame: contents.mainFrame } as never;
    expect(await cmd(event, "pause", {})).toMatchObject({ ok: true }); // allowed before the quit
    let release!: () => void;
    requestMock.mockImplementation(() => new Promise((r) => (release = () => r({ status: 200, json: {} }))));
    const quit = vi.mocked(app.on).mock.calls.find((c) => (c[0] as string) === "before-quit")![1] as (
      e: unknown,
    ) => void;
    requestMock.mockClear();
    const e = { preventDefault: vi.fn() };
    quit(e);
    quit(e);
    expect(e.preventDefault).toHaveBeenCalledTimes(2);
    expect(await cmd(event, "resume", {})).toMatchObject({ ok: false });
    await vi.advanceTimersByTimeAsync(1000); // no poll either
    expect(requestMock.mock.calls.map((c) => c[1])).toEqual(["/quit"]);
    release();
    await flush();
    expect(app.quit).toHaveBeenCalledTimes(1);
  });

  it("only quits when Sidra did not turn autoplay off", async () => {
    const { stopEngine } = await load();
    await stopEngine();
    expect(posts()).toEqual(["/quit"]);
  });

  it("turns autoplay back on after the stop and before the quit", async () => {
    const { configure, stopEngine } = await load();
    configure(status());
    await flush();
    requestMock.mockClear();
    await stopEngine();
    expect(posts()).toEqual(["/stop", "/autoplay?on=1", "/quit"]);
  });

  it("does the same with AM_WEBUI_KEEP_SERVICE, and quits anyway when the restore fails", async () => {
    const { configure, stopEngine } = await load({ AM_WEBUI_KEEP_SERVICE: "1" });
    configure(status());
    await flush();
    requestMock.mockClear();
    requestMock.mockImplementation((_m: string, p: string) =>
      p.startsWith("/autoplay") ? Promise.reject(new Error("boom")) : ok(),
    );
    await stopEngine();
    expect(posts()).toEqual(["/stop", "/autoplay?on=1", "/stop"]);
  });

  it("leaves autoplay alone when the engine's was off already", async () => {
    const { configure, stopEngine } = await load();
    configure(status({ autoplay: false }));
    await flush();
    await stopEngine();
    expect(posts()).toEqual(["/quit"]);
  });
});

/** initAgent() with a stand-in window; cmd() sends a page command as the page would. */
async function withAgent(env: Record<string, string> = {}, onStatus?: (s: Record<string, unknown>) => void) {
  electron.ipcMain.handle.mockClear();
  electron.powerMonitor.reset(); // the listeners of earlier tests' initAgent()
  const m = await load(env);
  const contents = {
    isDestroyed: () => false,
    send: (_c: string, s: Record<string, unknown>) => onStatus?.(s),
    mainFrame: { url: "https://music.apple.com/us/new" },
  };
  m.initAgent((() => ({ isDestroyed: () => false, webContents: contents })) as never);
  const handler = electron.ipcMain.handle.mock.calls[0][1] as (...a: unknown[]) => Promise<Record<string, unknown>>;
  const event = { sender: contents, senderFrame: contents.mainFrame };
  return { ...m, cmd: (name: string, arg: unknown = {}) => handler(event, name, arg) };
}

/** Everything the agent logger got (all levels share one stand-in). */
const logged = async (): Promise<string[]> => {
  const { default: log } = await import("electron-log/main");
  return vi.mocked(log.scope("agent").info).mock.calls.map((c) => c.join(" "));
};

describe("retry marker", () => {
  const play = { song: "1", album: "2", storefront: "gb" };

  it("marks a 503 player not ready or service quitting, and nothing else", async () => {
    const { cmd } = await withAgent();
    requestMock.mockImplementationOnce(() => ok(503, { error: "player not ready" }));
    expect(await cmd("play", play)).toEqual({ ok: false, error: "player not ready", retry: true });
    requestMock.mockImplementationOnce(() => ok(503, { error: "the service is quitting" }));
    expect(await cmd("play", play)).toEqual({
      ok: false,
      error: "the service is quitting",
      retry: true,
    });
    requestMock.mockImplementationOnce(() => ok(503, { error: "busy" }));
    expect(await cmd("play", play)).toEqual({ error: "busy" });
    requestMock.mockImplementationOnce(() => ok(500, null));
    expect(await cmd("play", play)).toEqual({ ok: false, error: "HTTP 500" });
  });

  it("marks a refused connection while the service can be started", async () => {
    svc.agent = "/x/bin/amd";
    const { cmd } = await withAgent();
    requestMock.mockImplementation(refused);
    expect(await cmd("play", play)).toEqual({
      ok: false,
      error: "The player engine is not running yet.",
      retry: true,
    });
    svc.failure = "The player engine could not be started.";
    expect(await cmd("play", play)).toEqual({ ok: false, error: svc.failure });
    svc.agent = null;
    expect(await cmd("play", play)).toEqual({ ok: false, error: "missing" });
    requestMock.mockImplementation(timeout);
    expect(await cmd("play", play)).toEqual({ ok: false, error: "timeout" });
  });
});

describe("logs", () => {
  beforeEach(async () => {
    const { default: log } = await import("electron-log/main");
    vi.mocked(log.scope("agent").info).mockClear();
  });

  it("logs each command with its answer and time, without album or storefront", async () => {
    const { cmd } = await withAgent();
    requestMock.mockImplementation(
      () => new Promise((r) => setTimeout(() => r({ status: 200, json: { ok: true } }), 40)),
    );
    const done = cmd("play", { song: "11", album: "22", storefront: "gb", next: "33", nextAlbum: "44" });
    await vi.advanceTimersByTimeAsync(40);
    await done;
    requestMock.mockImplementation(refused);
    await cmd("pause");
    const lines = (await logged()).filter((l) => l.startsWith("POST"));
    expect(lines).toEqual([
      "POST /play?song=11&queue=single&next=33 -> HTTP 200 (40 ms)",
      "POST /pause failed after 0 ms: refused",
    ]);
  });

  it("logs changes of the engine's state once, not the position", async () => {
    const { poll } = await load();
    const np = (positionMs: number, songId = "7") => ({ songId, queueItemId: "100", positionMs });
    for (const s of [
      { ready: true, playing: true, nowPlaying: np(1000) },
      { ready: true, playing: true, nowPlaying: np(2000) },
      { ready: true, paused: true, nowPlaying: np(2500) },
      { ready: true, playing: true, nowPlaying: np(0, "8") },
    ]) {
      requestMock.mockImplementationOnce(() => ok(200, s));
      await poll();
    }
    requestMock.mockImplementationOnce(refused);
    await poll();
    expect((await logged()).filter((l) => l.startsWith("state:"))).toEqual([
      "state: engine ready, playing 7 (item 100) at 1.0 s",
      "state: engine ready, paused 7 (item 100) at 2.5 s",
      "state: engine ready, playing 8 (item 100) at 0.0 s",
      "state: engine starting",
    ]);
  });

  it("logs a suspend and a resume with the engine's state, and stops at quit", async () => {
    const { poll } = await withAgent();
    requestMock.mockImplementationOnce(() =>
      ok(200, { ready: true, paused: true, nowPlaying: { songId: "7", queueItemId: "9", positionMs: 195_000 } }),
    );
    await poll();
    electron.powerMonitor.emit("suspend");
    electron.powerMonitor.emit("resume");
    const lines = (await logged()).filter((l) => l.startsWith("system"));
    expect(lines).toEqual([
      "system suspending: engine ready, paused 7 (item 9) at 195.0 s",
      "system resumed: last status before it: engine ready, paused 7 (item 9) at 195.0 s",
    ]);
    for (const [e, f] of electron.app.on.mock.calls as unknown as [string, () => void][])
      if (e === "will-quit") f();
    expect(electron.powerMonitor.removeListener).toHaveBeenCalledWith("suspend", expect.any(Function));
    expect(electron.powerMonitor.removeListener).toHaveBeenCalledWith("resume", expect.any(Function));
  });
});

describe("crossfade before the first play", () => {
  const play = { song: "1", album: "2", storefront: "gb" };
  const ready = status({ crossfade: { on: false, seconds: 6 } });

  /** An agent whose /crossfade answer is held; poll() takes the ready status. */
  async function held() {
    const sent: Array<Record<string, unknown>> = [];
    let answer!: (r: unknown) => void;
    requestMock.mockImplementation((method: string, p: string) =>
      method === "POST" && p.startsWith("/crossfade")
        ? new Promise((r) => (answer = r))
        : p.startsWith("/status")
          ? ok(200, ready)
          : ok(),
    );
    const m = await withAgent({ AM_WEBUI_CROSSFADE: "8" }, (s) => sent.push(s));
    await vi.advanceTimersByTimeAsync(250);
    return { ...m, sent, answer: (r: unknown) => answer(r) };
  }
  const order = () => posts().map((p) => p.split("?")[0]).filter((p) => p !== "/autoplay");

  it("tells the page the crossfade that is being set, and the engine's value after", async () => {
    const { sent, answer } = await held();
    expect(sent.at(-1)?.crossfade).toEqual({ on: true, seconds: 8 });
    answer({ status: 400, json: null });
    await flush();
    await vi.advanceTimersByTimeAsync(250);
    expect(sent.at(-1)?.crossfade).toEqual({ on: false, seconds: 6 });
  });

  it("holds a play until /crossfade is answered", async () => {
    const { cmd, answer } = await held();
    const done = vi.fn();
    void cmd("play", play).then(done);
    await flush();
    expect(order()).toEqual(["/crossfade"]);
    answer({ status: 200, json: { ok: true } });
    await flush();
    expect(order()).toEqual(["/crossfade", "/play"]);
    expect(done).toHaveBeenCalled();
  });

  it("stops waiting after 2 s", async () => {
    const { cmd } = await held();
    void cmd("play", play);
    await vi.advanceTimersByTimeAsync(1900);
    expect(order()).toEqual(["/crossfade"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(order()).toEqual(["/crossfade", "/play"]);
  });

  it("does not wait, or change the status, when the crossfade already matches", async () => {
    requestMock.mockImplementation((_m: string, p: string) =>
      p.startsWith("/status") ? ok(200, status()) : ok(),
    );
    const m = await withAgent({ AM_WEBUI_CROSSFADE: "6" });
    await vi.advanceTimersByTimeAsync(250);
    void m.cmd("play", play);
    await flush();
    expect(order()).toEqual(["/play"]);
  });
});
