// assets/agent/media.js: a clicked /play that met an engine (re)start is sent once more when the
// engine is ready. The page parts run in one closure, as src/agent/index.ts assembles them, with a
// stand-in bridge, a stand-in MusicKit queue and fake timers; statuses are pushed by hand.
import fs from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PARTS = ["link", "media", "musickit", "seamless", "start"];
const code = PARTS.map((p) =>
  fs.readFileSync(path.join(__dirname, "..", "assets", "agent", `${p}.js`), "utf-8"),
).join("\n");

interface Item {
  id: string;
  type: string;
  title: string;
  playbackDuration: number;
  attributes: { url: string; name: string };
  playParams: { id: string };
}
interface Media extends EventTarget {
  src: string;
  play(): Promise<void>;
  pause(): void;
}
interface Page {
  media: Media;
  jobFor(item: Item): Record<string, unknown>;
  setMk(mk: unknown): void;
}
type Reply = Record<string, unknown>;
type Status = Record<string, unknown>;

const song = (id: string, durMs: number): Item => ({
  id, type: "songs", title: `Track ${id}`, playbackDuration: durMs,
  attributes: { url: `https://music.apple.com/gb/album/x/77?i=${id}`, name: `Track ${id}` },
  playParams: { id },
});
const A = song("101", 200_000);
const B = song("102", 150_000);

let page: Page;
let onStatus: (s: Status) => void;
let cmds: [string, Record<string, unknown>][];
let replies: Record<string, (() => Reply)[]>;
let events: string[];

function load(): void {
  const bridge = {
    cmd: vi.fn((name: string, arg?: Record<string, unknown>) => {
      cmds.push([name, arg ?? {}]);
      return Promise.resolve(replies[name]?.shift()?.() ?? { ok: true });
    }),
    onStatus: (fn: (s: Status) => void) => { onStatus = fn; },
    log: () => {},
  };
  const run = new Function(
    "cfg", "bridge", "window", "localStorage", "performance",
    "qualityEnsure", "qualityRender", "quality", "shuffleEnsure",
    `${code}\n;return { media, jobFor, setMk: (m) => { mk = m; } };`,
  ) as (...a: unknown[]) => Page;
  page = run({ storefront: "us", debug: false, seamless: true }, bridge, {}, {}, { now: () => Date.now() },
    () => {}, () => {}, { want: null }, () => {});
  const items = [A, B];
  page.setMk({
    queue: {
      items, position: 0,
      get currentItem() { return this.items[this.position]; },
      get nextPlayableItem() { return this.items[this.position + 1]; },
    },
    repeatMode: 0, continuous: true,
  });
  for (const t of ["playing", "error", "ended"]) page.media.addEventListener(t, () => { events.push(t); });
}

const srcOf = (item: Item): string => "amagent:" + encodeURIComponent(JSON.stringify(page.jobFor(item)));
const plays = (): unknown[] => cmds.filter(([n]) => n === "play").map(([, a]) => a.song);
const refused = (): Reply => ({ ok: false, error: "player not ready", retry: true });

function status(item: Item | null, extra: Status = {}): Status {
  return {
    engine: "ready", ready: true, playing: !!item, paused: false, volume: 0.5,
    nowPlaying: item ? { songId: item.id, title: item.title, positionMs: 0, durationMs: item.playbackDuration, queueItemId: `9${item.id}` } : null,
    upNext: [], crossfade: { on: false, seconds: 6 }, autoplay: false,
    ...extra,
  };
}

async function push(s: Status, ms = 300): Promise<void> {
  onStatus(s);
  await vi.advanceTimersByTimeAsync(ms);
}

/** sets the source and calls play(); the promise is settled (and caught) before it is returned */
function click(item: Item): Promise<unknown> {
  page.media.src = srcOf(item);
  return page.media.play().then(() => "played", (e: DOMException) => e.name);
}

beforeEach(() => {
  vi.useFakeTimers();
  cmds = [];
  replies = {};
  events = [];
  load();
  onStatus(status(null));               // the engine was ready when the page came up
});

afterEach(() => {
  vi.useRealTimers();
});

describe("retrying a /play after an engine restart", () => {
  it("sends the /play once more when the engine is ready, and plays", async () => {
    replies.play = [refused];
    const p = click(A);
    await push({ engine: "starting", gone: true }, 5000);
    expect(plays()).toEqual(["101"]);
    await push(status(null, { ready: false }), 1000);
    expect(plays()).toEqual(["101"]);               // ready:false: POSTs are still refused
    await push(status(null));
    expect(plays()).toEqual(["101", "101"]);
    await push(status(A));
    expect(await p).toBe("played");
    expect(events).toEqual(["playing"]);
  });

  it("fails once when the engine is not ready in time", async () => {
    replies.play = [refused];
    const p = click(A);
    await push({ engine: "starting", gone: true }, 91_000);
    expect(await p).toBe("NotSupportedError");
    expect(events).toEqual(["error"]);
    await push(status(null), 20_000);
    expect(plays()).toEqual(["101"]);
    expect(events).toEqual(["error"]);
  });

  it("does not retry when another item was picked meanwhile", async () => {
    replies.play = [refused];
    const p = click(A);
    await push({ engine: "starting", gone: true });
    const q = click(B);
    await push(status(null));
    await push(status(B));
    expect(await p).toBe("AbortError");
    expect(await q).toBe("played");
    expect(plays()).toEqual(["101", "102"]);
  });

  it("sends the /play once more when the service was lost before the track showed", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    expect(plays()).toEqual(["101"]);
    await push(status(null), 2000);                 // not playing yet
    await push({ engine: "starting", gone: true }, 3000);
    await push(status(null));                       // back, nothing playing
    expect(plays()).toEqual(["101", "101"]);
    await push(status(A));
    expect(await p).toBe("played");
  });

  it("waits as long as for a refused /play when the lost service takes over 15 s to come back", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(null), 2000);
    await push({ engine: "starting", gone: true }, 40_000);
    expect(plays()).toEqual(["101"]);
    await push(status(null));
    expect(plays()).toEqual(["101", "101"]);
    await push(status(A));
    expect(await p).toBe("played");
    expect(events).toEqual(["playing"]);
  });

  it("does not send the /play again after a status blip without gone", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(null), 2000);
    await push({ engine: "starting" }, 3000);
    await push(status(null));
    expect(plays()).toEqual(["101"]);
    await push(status(A));
    expect(await p).toBe("played");
  });

  it("retries at most once", async () => {
    replies.play = [refused, refused];
    const p = click(A);
    await push({ engine: "starting", gone: true });
    await push(status(null));
    expect(await p).toBe("NotSupportedError");
    await push({ engine: "starting", gone: true });
    await push(status(null), 20_000);
    expect(plays()).toEqual(["101", "101"]);
  });

  it("does not retry a /play that failed for another reason", async () => {
    replies.play = [() => ({ ok: false, error: "HTTP 404" })];
    const p = click(A);
    await push(status(null));
    expect(await p).toBe("NotSupportedError");
    await push(status(null), 20_000);
    expect(plays()).toEqual(["101"]);
  });

  it("keeps a paused item across a restart and plays it again from its position on resume", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, { nowPlaying: { songId: A.id, title: A.title, positionMs: 40_000, durationMs: A.playbackDuration, queueItemId: "9101" } }));
    expect(await p).toBe("played");
    page.media.pause();
    await push(status(A, { playing: false, paused: true, nowPlaying: { songId: A.id, title: A.title, positionMs: 41_000, durationMs: A.playbackDuration, queueItemId: "9101" } }), 1000);
    for (let i = 0; i < 6; i++) await push(status(null, { ready: false }), 250);   // the old one quitting
    await push({ engine: "starting", gone: true }, 5000);
    for (let i = 0; i < 20; i++) await push(status(null), 250);   // the new service plays nothing
    expect(events).not.toContain("ended");
    expect(plays()).toEqual(["101"]);
    const q = page.media.play().then(() => "played", (e: DOMException) => e.name);
    await vi.advanceTimersByTimeAsync(10);
    expect(plays()).toEqual(["101", "101"]);
    await push(status(A), 2000);
    expect(await q).toBe("played");
    expect(cmds.some(([n, a]) => n === "seek" && Number(a.ms) >= 40_000)).toBe(true);
  });

  const at = (item: Item, ms: number): Status => ({ songId: item.id, title: item.title, positionMs: ms, durationMs: item.playbackDuration, queueItemId: `9${item.id}` });

  it("plays a playing item again from the engine's last position after a restart", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, { nowPlaying: at(A, 60_000) }));
    expect(await p).toBe("played");
    await vi.advanceTimersByTimeAsync(500);       // past the 400 ms after a command in which statuses are not read
    await push(status(A, { nowPlaying: at(A, 61_000) }), 250);
    for (let i = 0; i < 6; i++) await push(status(null, { ready: false }), 250);   // the old one quitting
    await push({ engine: "starting", gone: true }, 8000);
    await push(status(null), 10);                  // the new service plays nothing
    expect(plays()).toEqual(["101", "101"]);
    for (let i = 0; i < 4; i++) await push(status(null), 250);
    await push(status(A), 2000);
    expect(events).not.toContain("ended");
    expect(events).not.toContain("error");
    expect(plays()).toEqual(["101", "101"]);
    const seeks = cmds.filter(([n]) => n === "seek").map(([, a]) => Number(a.ms));
    expect(seeks).toHaveLength(1);
    expect(seeks[0]).toBeGreaterThanOrEqual(61_000);
    expect(seeks[0]).toBeLessThan(63_000);         // not the time the engine was gone
  });

  it("ends a playing item that was in its last seconds when the service was lost", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, { nowPlaying: at(A, 198_000) }));
    expect(await p).toBe("played");
    await push({ engine: "starting", gone: true }, 5000);
    await push(status(null), 300);
    expect(events).toContain("ended");
    expect(plays()).toEqual(["101"]);
  });

  it("stops the clock while the service is gone and fails if it does not come back", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, { nowPlaying: at(A, 60_000) }));
    expect(await p).toBe("played");
    await vi.advanceTimersByTimeAsync(500);
    await push(status(A, { nowPlaying: at(A, 61_000) }), 250);
    let waiting = 0;
    page.media.addEventListener("waiting", () => { waiting++; });
    await push({ engine: "starting", gone: true }, 40_000);
    expect(waiting).toBe(1);
    expect(page.media.currentTime).toBeLessThan(62);   // not 40 s on
    await push({ engine: "failed", gone: true }, 60_000);
    expect(events).toContain("error");
    expect(events).not.toContain("ended");
    expect(plays()).toEqual(["101"]);
  });

  it("plays a item paused during the outage from where the engine was, not the outage's end", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, { nowPlaying: at(A, 60_000) }));
    expect(await p).toBe("played");
    await vi.advanceTimersByTimeAsync(500);
    await push(status(A, { nowPlaying: at(A, 61_000) }), 250);
    await push({ engine: "starting", gone: true }, 40_000);
    page.media.pause();
    await push(status(null), 500);
    const q = page.media.play().then(() => "played", (e: DOMException) => e.name);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A), 2000);
    expect(await q).toBe("played");
    const seeks = cmds.filter(([n]) => n === "seek").map(([, a]) => Number(a.ms));
    expect(seeks.at(-1)).toBeGreaterThanOrEqual(61_000);
    expect(seeks.at(-1)).toBeLessThan(63_000);
  });

  it("does not play again when the new service already plays the track", async () => {
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, { nowPlaying: at(A, 60_000) }));
    expect(await p).toBe("played");
    await vi.advanceTimersByTimeAsync(500);
    await push({ engine: "starting", gone: true }, 3000);
    await push(status(A, { nowPlaying: at(A, 61_000) }), 250);   // it restored the track
    for (let i = 0; i < 4; i++) await push(status(null), 250);   // later it moves on by itself
    expect(plays()).toEqual(["101"]);
    expect(events).toContain("ended");
  });
});

describe("a /play the engine did not start (started:false)", () => {
  const unstarted = (): Reply => ({ ok: true, started: false });
  const pauses = (): number => cmds.filter(([n]) => n === "pause").length;

  it("plays the song once more after a second and plays", async () => {
    replies.play = [unstarted, () => ({ ok: true })];
    const p = click(A);
    await vi.advanceTimersByTimeAsync(900);
    expect(plays()).toEqual(["101"]);
    await vi.advanceTimersByTimeAsync(300);
    expect(plays()).toEqual(["101", "101"]);
    await push(status(A));
    expect(await p).toBe("played");
    expect(events).toEqual(["playing"]);
  });

  it("sends no second /play when the song plays within the second (a late start)", async () => {
    replies.play = [unstarted];
    const p = click(A);
    await vi.advanceTimersByTimeAsync(300);
    await push(status(A), 100);
    await push(status(A), 300);
    expect(await p).toBe("played");
    await vi.advanceTimersByTimeAsync(3000);
    expect(plays()).toEqual(["101"]);
    expect(events).toEqual(["playing"]);
  });

  it("pauses the engine and fails when the second /play does not start either", async () => {
    replies.play = [unstarted, unstarted];
    const p = click(A);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await p).toBe("NotSupportedError");
    expect(events).toEqual(["error"]);
    expect(cmds.map(([n]) => n)).toEqual(["play", "play", "pause"]);
    await push(status(null), 20_000);
    expect(plays()).toEqual(["101", "101"]);
  });

  it("plays it once more, then pauses, when the user paused while /play ran", async () => {
    replies.play = [unstarted];
    const types: string[] = [];
    page.media.addEventListener("pause", () => { types.push("pause"); });
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    page.media.pause();
    await vi.advanceTimersByTimeAsync(1200);
    expect(plays()).toEqual(["101", "101"]);
    await push(status(A));
    expect(await p).toBe("played");
    expect(pauses()).toBe(1);
    expect(types).toContain("pause");
    expect(events).toEqual([]);
  });

  it("sends nothing for the old song when the item was replaced during the wait", async () => {
    replies.play = [unstarted];
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    const q = click(B);
    await vi.advanceTimersByTimeAsync(1500);
    expect(plays()).toEqual(["101", "102"]);
    await push(status(B));
    expect(await p).toBe("AbortError");
    expect(await q).toBe("played");
  });

  it("sends three /play at most when a replay after a restart is not started either", async () => {
    replies.play = [refused, unstarted, unstarted];
    const p = click(A);
    await push({ engine: "starting", gone: true });
    await push(status(null), 1500);
    expect(await p).toBe("NotSupportedError");
    await push(status(null), 20_000);
    expect(plays()).toEqual(["101", "101", "101"]);
  });

  it("does not play again after answers without started:false", async () => {
    replies.play = [() => ({ ok: true, retried: true })];
    const p = click(A);
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A), 3000);
    expect(await p).toBe("played");
    expect(plays()).toEqual(["101"]);
  });

  it("drops the item that went with the first /play and takes the next one along again", async () => {
    replies.play = [
      () => ({ ok: true, started: false, nextQueueItemId: "9102" }),
      () => ({ ok: true, nextQueueItemId: "9102b" }),
    ];
    onStatus(status(null, { quality: "aac", crossfade: { on: true, seconds: 6 }, upNext: [] }));
    const p = click(A);
    await vi.advanceTimersByTimeAsync(1500);
    expect(cmds.filter(([n]) => n === "play").map(([, a]) => a.next)).toEqual(["102", "102"]);
    await push(status(A, { quality: "aac", crossfade: { on: true, seconds: 6 }, upNext: [] }));
    expect(await p).toBe("played");
    expect(cmds.some(([n]) => n === "enqueue")).toBe(false);
  });
});
