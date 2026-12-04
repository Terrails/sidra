// assets/agent/: the hand-over between two engine-played queue items (seamless.js with
// media.js). The page parts run in one closure, as src/agent/index.ts assembles them, with a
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
interface Job { song: string; album: string; cc: string }
interface Media extends EventTarget {
  src: string;
  currentTime: number;
  play(): Promise<void>;
  pause(): void;
}
interface Page {
  media: Media;
  seam: { q: { song: string; qid?: string }[]; handoff: unknown; stale: unknown[]; off: boolean; noEnd: boolean; bad: string | null };
  jobFor(item: Item): Job;
  setMk(mk: unknown): void;
  seamReset(why: string): void;
}
type Reply = Record<string, unknown>;
type Status = Record<string, unknown>;

const song = (id: string, durMs: number): Item => ({
  id, type: "songs", title: `Track ${id}`, playbackDuration: durMs,
  attributes: { url: `https://music.apple.com/gb/album/x/77?i=${id}`, name: `Track ${id}` },
  playParams: { id },
});

let page: Page;
let onStatus: (s: Status) => void;
let cmds: [string, Record<string, unknown>][];
let replies: Record<string, (arg: Record<string, unknown>) => Reply>;
let mk: { queue: { items: Item[]; position: number; currentItem?: Item; nextPlayableItem?: Item }; repeatMode: number; continuous: boolean };
let ended: number;

function load(seamless = true): void {
  const bridge = {
    cmd: vi.fn((name: string, arg?: Record<string, unknown>) => {
      cmds.push([name, arg ?? {}]);
      return Promise.resolve(replies[name]?.(arg ?? {}) ?? { ok: true });
    }),
    onStatus: (fn: (s: Status) => void) => { onStatus = fn; },
    log: () => {},
  };
  const cfg = { storefront: "us", debug: false, seamless };
  const run = new Function(
    "cfg", "bridge", "window", "localStorage", "performance",
    "qualityEnsure", "qualityRender", "quality", "shuffleEnsure",
    `${code}\n;return { media, seam, seamReset, jobFor, setMk: (m) => { mk = m; } };`,
  ) as (...a: unknown[]) => Page;
  page = run(cfg, bridge, {}, {}, { now: () => Date.now() }, () => {}, () => {}, { want: null }, () => {});
  page.setMk(mk);
  page.media.addEventListener("ended", () => { ended++; });
}

const srcOf = (item: Item): string => "amagent:" + encodeURIComponent(JSON.stringify(page.jobFor(item)));
const names = (): string[] => cmds.map(([n]) => n);

function status(item: Item | null, posS: number, extra: Status = {}): Status {
  return {
    engine: "ready", ready: true, playing: !!item, paused: false, volume: 0.5,
    nowPlaying: item ? { songId: item.id, title: item.title, positionMs: posS * 1000, durationMs: item.playbackDuration, queueItemId: `9${item.id}` } : null,
    upNext: [], crossfade: { on: false, seconds: 6 }, autoplay: false,
    ...extra,
  };
}

/** a status, then enough time for the page to act on the next one (commands hold it 400 ms) */
async function push(s: Status, ms = 500): Promise<void> {
  onStatus(s);
  await vi.advanceTimersByTimeAsync(ms);
}

async function start(item: Item): Promise<void> {
  page.media.src = srcOf(item);
  const p = page.media.play();
  await vi.advanceTimersByTimeAsync(10);
  await push(status(item, 0));
  await p;
}

const A = song("101", 200_000);
const B = song("102", 199_000);   // within 2.5 s of A: matches()' duration fallback takes it for A
const C = song("103", 150_000);
const D = song("104", 180_000);
const E = song("105", 170_000);
const upNext = (item: Item, qid = `9${item.id}`) => [{ songId: item.id, queueItemId: qid, section: "next-added" }];

beforeEach(() => {
  vi.useFakeTimers();
  cmds = [];
  ended = 0;
  replies = { enqueue: (arg) => ({ ok: true, hresult: "00000000", queueItemId: `9${String(arg.song)}`, loadMs: 900 }) };
  const items = [A, B, C, D, E];
  mk = {
    queue: {
      items, position: 0,
      get currentItem() { return this.items[this.position]; },
      get nextPlayableItem() { return this.items[this.position + 1]; },
    },
    repeatMode: 0, continuous: true,
  };
});

afterEach(() => {
  vi.useRealTimers();
});

describe("seamless hand-over", () => {
  it("enqueues the next item, lets the engine go on and adopts the playing track", async () => {
    load();
    await start(A);
    await push(status(A, 170));                       // 30 s left: too early (lead 25 s)
    expect(names()).toEqual(["play"]);
    await push(status(A, 181));                       // 19 s left
    expect(cmds[1]).toEqual(["enqueue", { song: "102", album: "77", storefront: "gb" }]);
    await push(status(A, 185, { upNext: upNext(B) }));
    await push(status(A, 199.6, { upNext: upNext(B) }), 300);
    await push(status(B, 0.2), 0);                    // the engine went on by itself
    await vi.advanceTimersByTimeAsync(10);
    expect(ended).toBe(1);
    // MusicKit's next item
    mk.queue.position = 1;
    let playing = 0;
    page.media.addEventListener("playing", () => { playing++; });
    page.media.src = srcOf(B);
    await page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    expect(playing).toBe(1);
    expect(page.media.currentTime).toBeCloseTo(0.2, 0);
    await push(status(B, 5));
    await vi.advanceTimersByTimeAsync(6000);
    expect(names()).toEqual(["play", "enqueue"]);   // no pause, no second play
    expect(ended).toBe(1);
  });

  it("hands over early with crossfade and fires ended once", async () => {
    load();
    const xf = { crossfade: { on: true, seconds: 8 } };
    await start(A);
    await push(status(A, 166, xf));                   // 34 s left, lead is 8 + 25 = 33 s
    expect(names()).toEqual(["play"]);
    await push(status(A, 172, xf));
    expect(names()).toEqual(["play", "enqueue"]);
    await push(status(A, 190, { ...xf, upNext: upNext(B) }));
    await push(status(B, 0.1, xf));                   // 8 s before A's end
    await push(status(B, 0.6, xf));
    await push(status(B, 1.1, xf));
    expect(ended).toBe(1);
    expect(names()).toEqual(["play", "enqueue"]);
  });

  it("keeps the pause at the end with a service without a queue API", async () => {
    load();
    const old = { upNext: undefined, crossfade: undefined };
    await start(A);
    await push({ ...status(A, 185), ...old });
    await push({ ...status(A, 199.5), ...old }, 1000);
    expect(ended).toBe(1);
    expect(names()).toEqual(["play", "pause"]);
  });

  it("keeps the pause at the end with AM_WEBUI_SEAMLESS=0", async () => {
    load(false);
    await start(A);
    await push(status(A, 185));
    await push(status(A, 199.5), 1000);
    expect(names()).toEqual(["play", "pause"]);
  });

  it("does not enqueue with repeat-one, nor after the last item", async () => {
    load();
    mk.repeatMode = 1;
    await start(A);
    await push(status(A, 185));
    mk.repeatMode = 0;
    mk.queue.items = [A];
    await push(status(A, 186));
    expect(names()).toEqual(["play"]);
  });

  it("takes the item out again when MusicKit's next item changes, and enqueues the new one", async () => {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B) }));
    mk.queue.items = [A, C, B];                       // shuffle, or the user moved C up
    await push(status(A, 183, { upNext: upNext(B) }));
    await push(status(A, 184, { upNext: upNext(B) }));
    await push(status(A, 185));
    expect(cmds.slice(1)).toEqual([
      ["enqueue", { song: "102", album: "77", storefront: "gb" }],
      ["dequeue", { id: "9102" }],
      ["enqueue", { song: "103", album: "77", storefront: "gb" }],
    ]);
  });

  it("skips into the enqueued item with /next, without /play or a dequeue", async () => {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B) }));
    mk.queue.position = 1;
    page.media.src = srcOf(B);                        // the user skips to it
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    await push(status(B, 0));                         // the engine went on into its queue item 9102
    await push(status(B, 1));
    await p;
    expect(names()).toEqual(["play", "enqueue", "next"]);
    expect(page.seam.q).toEqual([]);
    expect(ended).toBe(0);
  });

  it("plays the item with /play when the engine does not show it after /next", async () => {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B) }));
    mk.queue.position = 1;
    page.media.src = srcOf(B);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, 183), 10_500);               // still A: /next did nothing
    const fresh = (st: Status): Status => ({ ...st, nowPlaying: { ...(st.nowPlaying as Status), queueItemId: "9900" } });
    await push(fresh(status(B, 0)));
    await p;
    await push(fresh(status(B, 1)));
    expect(names()).toEqual(["play", "enqueue", "next", "play", "dequeue"]);
    expect(cmds[4][1]).toEqual({ id: "9102" });
  });

  it("plays a skipped-to item with /play before the engine has listed the enqueued one", async () => {
    load();
    await start(A);
    await push(status(A, 181));                       // enqueued, not yet in upNext
    mk.queue.position = 1;
    page.media.src = srcOf(B);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    const fresh = (st: Status): Status => ({ ...st, nowPlaying: { ...(st.nowPlaying as Status), queueItemId: "9900" } });
    await push(fresh(status(B, 0)));
    await p;
    await push(fresh(status(B, 1)));
    expect(names()).toEqual(["play", "enqueue", "play", "dequeue"]);
  });

  it("pauses at the end when the engine never shows the item as next", async () => {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 199.5), 1000);
    expect(ended).toBe(1);
    await push(status(A, 199.9, { playing: false, paused: true }));
    expect(names()).toEqual(["play", "enqueue", "pause", "dequeue"]);
  });

  it("finds an item the service answered without an ID by its song, and takes only that out", async () => {
    load();
    replies.enqueue = () => ({ ok: true, hresult: "00000000", queueItemId: "", loadMs: 5900 });
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B, "9555") }));
    mk.queue.items = [A, C, B];
    await push(status(A, 183, { upNext: upNext(B, "9555") }));
    await push(status(A, 184, { upNext: upNext(B, "9555") }));
    expect(cmds.slice(1, 3)).toEqual([
      ["enqueue", { song: "102", album: "77", storefront: "gb" }],
      ["dequeue", { id: "9555" }],
    ]);
  });

  it("finds the item by its song when it was dropped before the engine showed it", async () => {
    load();
    replies.enqueue = () => ({ ok: true, hresult: "00000000", queueItemId: "", loadMs: 5900 });
    await start(A);
    await push(status(A, 181));
    mk.queue.items = [A, C, B];
    await push(status(A, 182));                       // dropped, upNext does not have it yet
    await push(status(A, 183, { upNext: upNext(B, "9555") }));
    expect(cmds.slice(1, 3)).toEqual([
      ["enqueue", { song: "102", album: "77", storefront: "gb" }],
      ["dequeue", { id: "9555" }],
    ]);
  });

  it("does not enqueue when too close to the end for a slow /enqueue", async () => {
    load();
    await start(A);
    await push(status(A, 185));                       // 15 s left
    await push(status(A, 199.5), 1000);
    expect(names()).toEqual(["play", "pause"]);
  });

  it("pauses at the end after all when the item is dropped with the end timer armed", async () => {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 185, { upNext: upNext(B) }));
    await push(status(A, 198.7, { upNext: upNext(B) }), 100);   // armed for the hand-over
    mk.repeatMode = 1;                                 // the user turns on repeat-one
    await push(status(A, 199.0, { upNext: upNext(B) }), 1000);
    expect(ended).toBe(1);
    expect(names()).toEqual(["play", "enqueue", "pause"]);
  });

  it("waits for MusicKit's play() of a skipped-to item before the dequeue", async () => {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B) }));
    mk.queue.position = 2;
    page.media.src = srcOf(C);                        // set now, play() a moment later
    await push(status(A, 182.3, { upNext: upNext(B) }), 300);
    expect(names()).toEqual(["play", "enqueue"]);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    await push({ ...status(C, 0), nowPlaying: { ...(status(C, 0).nowPlaying as Status), queueItemId: "9901" } });
    await p;
    await push({ ...status(C, 1), nowPlaying: { ...(status(C, 1).nowPlaying as Status), queueItemId: "9901" } });
    expect(names()).toEqual(["play", "enqueue", "play", "dequeue"]);
  });

  it("stops trying when the service does not know /enqueue", async () => {
    load();
    replies.enqueue = () => ({ error: "unknown endpoint" });
    await start(A);
    await push(status(A, 181));
    expect(page.seam.off).toBe(true);
    await push(status(A, 199.5), 1000);
    expect(names()).toEqual(["play", "enqueue", "pause"]);
  });
});

// With quality "aac" and crossfade on, Sidra stays two items ahead: the next item, then the one
// after it with at=end.
describe("two items ahead (AAC with crossfade)", () => {
  const xf = { quality: "aac", crossfade: { on: true, seconds: 8 } };
  const up = (...items: Item[]) => items.map((i) => ({ songId: i.id, queueItemId: `9${i.id}`, section: "next-added" }));
  const enq = (song: string, at?: string) => ["enqueue", { song, album: "77", storefront: "gb", ...(at && { at }) }];

  /** A plays, B is queued (no at), then C (at=end); the engine lists both */
  async function two(): Promise<void> {
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await push(status(A, 14, { ...xf, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue"]);      // not within 3 s of the last command
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    await push(status(A, 18, { ...xf, upNext: up(B, C) }));
  }

  it("queues B, then C with at=end once B is listed first and things have settled", async () => {
    load();
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 2, xf));                      // within 3 s of the track's start
    expect(names()).toEqual(["play"]);
    await push(status(A, 4, xf));                      // also inside the previous item's fade-out
    expect(cmds[1]).toEqual(enq("102"));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    expect(cmds.slice(1)).toEqual([enq("102"), enq("103", "end")]);
    expect(page.seam.q.map((e) => e.song)).toEqual(["102", "103"]);
  });

  it.each([
    ["lossless", { quality: "lossless", crossfade: { on: true, seconds: 8 } }],
    ["hires", { quality: "hires", crossfade: { on: true, seconds: 8 } }],
    ["aac without crossfade", { quality: "aac", crossfade: { on: false, seconds: 8 } }],
  ])("keeps one item and the window with %s", async (_n, extra) => {
    load();
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, extra));
    expect(names()).toEqual(["play"]);
    await push(status(A, 175, extra));
    expect(cmds[1]).toEqual(enq("102"));
    await push(status(A, 176, { ...extra, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 180, { ...extra, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue"]);
  });

  it("does not count the crossfade at lossless: a seek to 10 s before the end still enqueues", async () => {
    load();
    const extra = { quality: "lossless", crossfade: { on: true, seconds: 8 }, duringEnqueue: false };
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 190, extra));
    expect(cmds[1]).toEqual(enq("102"));
  });

  it("queues nothing without upNext or with AM_WEBUI_SEAMLESS=0", async () => {
    load(false);
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    expect(names()).toEqual(["play"]);
    load();
    cmds = [];
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push({ ...status(A, 12, xf), upNext: undefined });
    expect(names()).toEqual(["play"]);
  });

  it("goes through early hand-overs one after the other without play, pause or dequeue", async () => {
    load();
    await two();
    await push(status(B, 0.2, { ...xf, upNext: up(C) }));   // the engine switched 8 s early
    await vi.advanceTimersByTimeAsync(10);
    expect(ended).toBe(1);
    expect(page.seam.q.map((e) => e.song)).toEqual(["103"]);
    mk.queue.position = 1;
    page.media.src = "";
    page.media.src = srcOf(B);
    await page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    expect(page.media.currentTime).toBeCloseTo(0.2, 0);
    await push(status(B, 5, { ...xf, upNext: up(C) }));
    await push(status(B, 6, { ...xf, upNext: up(C) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(B, 12, { ...xf, upNext: up(C) }));
    expect(cmds.slice(1)).toEqual([enq("102"), enq("103", "end"), enq("104", "end")]);
    await push(status(B, 13, { ...xf, upNext: up(C, D) }));
    await push(status(C, 0.3, { ...xf, upNext: up(D) }));
    expect(ended).toBe(2);
    mk.queue.position = 2;
    page.media.src = srcOf(C);
    await page.media.play();
    expect(names()).toEqual(["play", "enqueue", "enqueue", "enqueue"]);
    expect(page.seam.q.map((e) => e.song)).toEqual(["104"]);
  });

  it("keeps C when the engine's upNext is empty for a moment, and queues D once confirmed", async () => {
    load();
    await two();
    await push(status(B, 0.2, { ...xf, upNext: [] }));
    expect(ended).toBe(1);
    mk.queue.position = 1;
    page.media.src = srcOf(B);
    await page.media.play();
    await push(status(B, 5, { ...xf, upNext: [] }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(B, 12, { ...xf, upNext: up(C) }));
    expect(cmds.filter(([n]) => n === "enqueue").length).toBe(3);
    expect(page.seam.q.map((e) => e.song)).toEqual(["103", "104"]);
  });

  it("takes C and then B out when B changes, and starts again", async () => {
    load();
    await two();
    mk.queue.items = [A, C, B, D, E];
    await push(status(A, 19, { ...xf, upNext: up(B, C) }));
    await push(status(A, 20, { ...xf, upNext: up(B, C) }));
    await push(status(A, 21, { ...xf, upNext: up(B) }));
    expect(cmds.slice(3)).toEqual([["dequeue", { id: "9103" }], ["dequeue", { id: "9102" }]]);
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 25, { ...xf, upNext: [] }));
    expect(cmds[5]).toEqual(enq("103"));
  });

  it("takes only C out when only C changes", async () => {
    load();
    await two();
    mk.queue.items = [A, B, D, C, E];
    await push(status(A, 19, { ...xf, upNext: up(B, C) }));
    await push(status(A, 20, { ...xf, upNext: up(B, C) }));
    expect(cmds.slice(3)).toEqual([["dequeue", { id: "9103" }]]);
    await push(status(A, 21, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 25, { ...xf, upNext: up(B) }));
    expect(cmds.slice(4)).toEqual([enq("104", "end")]);
  });

  it("takes both out with repeat-one and pauses at the end", async () => {
    load();
    await two();
    mk.repeatMode = 1;
    await push(status(A, 19, { ...xf, upNext: up(B, C) }));
    await push(status(A, 20, { ...xf, upNext: up(B, C) }));
    await push(status(A, 21, { ...xf, upNext: up(B, C) }));
    expect(names().slice(3)).toEqual(["dequeue", "dequeue"]);
    await push(status(A, 199.5, { ...xf, upNext: [] }), 1000);
    expect(names().slice(5)).toEqual(["pause"]);
  });

  it("takes the item after along with /next when only B was queued", async () => {
    load();
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 4, xf));
    await push(status(A, 5, { ...xf, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue"]);       // B only: C waits 3 s after the command
    replies.next = () => ({ ok: true, hresult: "00000000", loadMs: 1600, nextQueueItemId: "9103" });
    mk.queue.position = 1;
    page.media.src = srcOf(B);                         // the user skips to B at once
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    await push(status(B, 0, { ...xf, upNext: up(C) }));
    await push(status(B, 1, { ...xf, upNext: up(C) }));
    await p;
    expect(cmds[2]).toEqual(["next", { next: "103", nextAlbum: "77", storefront: "gb" }]);
    expect(page.seam.q).toMatchObject([{ song: "103", qid: "9103" }]);
  });

  it("skips into B with /next and keeps C queued, so B can crossfade into C", async () => {
    load();
    await two();
    mk.queue.position = 1;
    page.media.src = srcOf(B);                         // the user skips to B
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    await push(status(B, 0, { ...xf, upNext: up(C) }));
    await push(status(B, 1, { ...xf, upNext: up(C) }));
    await p;
    await push(status(B, 2, { ...xf, upNext: up(C) }));
    expect(names().slice(3)).toEqual(["next"]);
    expect(page.seam.q.map((e) => e.song)).toEqual(["103"]);
    // and D is queued behind C once things have settled
    await vi.advanceTimersByTimeAsync(10_000);
    await push(status(B, 13, { ...xf, upNext: up(C) }));
    expect(cmds.slice(4)).toEqual([enq("104", "end")]);
  });

  it("plays a skipped-to item first, then takes both out", async () => {
    load();
    await two();
    mk.queue.position = 3;
    page.media.src = srcOf(D);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    const fresh = (x: number): Status => ({ ...status(D, x, xf), nowPlaying: { ...(status(D, x).nowPlaying as Status), queueItemId: "9900" } });
    await push(fresh(0));
    await p;
    await push(fresh(1));
    await push(fresh(2));
    expect(names().slice(3)).toEqual(["play", "dequeue", "dequeue"]);
    expect(cmds.slice(4).map(([, a]) => a.id)).toEqual(["9103", "9102"]);
  });

  it("plays C, not the hand-over, when MusicKit goes elsewhere after the early switch", async () => {
    load();
    await two();
    await push(status(B, 0.2, { ...xf, upNext: up(C) }));
    expect(ended).toBe(1);
    mk.queue.position = 2;
    page.media.src = srcOf(C);                         // the user skipped in the overlap
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    const fresh = (x: number): Status => ({ ...status(C, x, xf), nowPlaying: { ...(status(C, x).nowPlaying as Status), queueItemId: "9900" } });
    await push(fresh(0));
    await p;
    await push(fresh(1));
    expect(names().slice(3)).toEqual(["play", "dequeue"]);
    expect(cmds[3]).toEqual(["play", { song: "103", album: "77", storefront: "gb", next: "104", nextAlbum: "77" }]);
    expect(cmds[4]).toEqual(["dequeue", { id: "9103" }]);
  });

  /** a status with crossfade, then a fresh /play of A (a new queue) */
  async function playFresh(reply: Reply): Promise<{ p: Promise<void> }> {
    replies.play = () => reply;
    await push(status(null, 0, xf));
    page.media.src = srcOf(A);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    return { p };
  }

  it("takes MusicKit's next item along with a /play, then queues C behind it", async () => {
    load();
    const { p } = await playFresh({ ok: true, hresult: "00000000", loadMs: 900, nextQueueItemId: "9102" });
    await push(status(A, 1, { ...xf, upNext: up(B) }));
    await p;
    expect(cmds[0]).toEqual(["play", { song: "101", album: "77", storefront: "gb", next: "102", nextAlbum: "77" }]);
    expect(page.seam.q).toMatchObject([{ song: "102", qid: "9102" }]);
    await vi.advanceTimersByTimeAsync(12_000);
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await push(status(A, 14, { ...xf, upNext: up(B) }));
    expect(cmds.slice(1)).toEqual([enq("103", "end")]);
  });

  it("queues B later as before when the /play did not queue it", async () => {
    load();
    const { p } = await playFresh({ ok: true, hresult: "00000000", loadMs: 900, nextQueued: false });
    await push(status(A, 1, xf));
    await p;
    expect(page.seam.q).toEqual([]);
    await vi.advanceTimersByTimeAsync(12_000);
    await push(status(A, 13, xf));
    expect(cmds.slice(1)).toEqual([enq("102")]);
  });

  it("queues B later as before with a service that ignores next=", async () => {
    load();
    const { p } = await playFresh({ ok: true, hresult: "00000000", loadMs: 900 });
    await push(status(A, 1, xf));
    await p;
    expect(page.seam.q).toEqual([]);
  });

  it("does not take the next item along without crossfade", async () => {
    load();
    replies.play = () => ({ ok: true });
    await push(status(null, 0, { crossfade: { on: false, seconds: 8 }, quality: "aac" }));
    page.media.src = srcOf(A);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, 1));
    await p;
    expect(cmds[0]).toEqual(["play", { song: "101", album: "77", storefront: "gb" }]);
  });

  it("takes the next item out again when MusicKit moved on during the /play", async () => {
    load();
    let answer: (r: Reply) => void = () => {};
    replies.play = () => new Promise<Reply>((res) => { answer = res; }) as unknown as Reply;
    await push(status(null, 0, xf));
    page.media.src = srcOf(A);
    void page.media.play().catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    expect(page.seam.q).toMatchObject([{ song: "102" }]);
    mk.queue.position = 3;
    replies.play = () => ({ ok: true });
    page.media.src = srcOf(D);                         // the user picks D meanwhile
    expect(page.seam.q).toEqual([]);
    answer({ ok: true, nextQueueItemId: "9102" });
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    const fresh = (x: number): Status => ({ ...status(D, x, xf), nowPlaying: { ...(status(D, x).nowPlaying as Status), queueItemId: "9900" } });
    await push(fresh(0));
    await p;
    await push(fresh(1));
    await push(fresh(2));
    expect(names()).toContain("dequeue");
    expect(cmds.find(([n]) => n === "dequeue")?.[1]).toEqual({ id: "9102" });
  });

  it.each([
    ["the end of the queue", () => { mk.queue.items = [A, B]; }],
    ["a repeat-all wrap to the same song", () => { mk.queue.items = [A, B, A]; }],
    ["the same song twice", () => { mk.queue.items = [A, B, B]; }],
    ["an unplayable item", () => { mk.queue.items = [A, B, { ...C, isPlayable: false } as Item]; }],
    ["an item without play parameters", () => { mk.queue.items = [A, B, { ...C, playParams: undefined } as unknown as Item]; }],
    ["a next item the list does not show", () => { mk.queue.items = [A, D, C]; Object.defineProperty(mk.queue, "nextPlayableItem", { get: () => C }); }],
    ["no list", () => { Object.defineProperty(mk.queue, "items", { value: undefined, writable: true }); Object.defineProperty(mk.queue, "currentItem", { value: A }); Object.defineProperty(mk.queue, "nextPlayableItem", { value: B }); }],
  ])("queues one only with %s", async (_n, arrange) => {
    load();
    arrange();
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    await push(status(A, 18, { ...xf, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue"]);
  });

  it("queues an item that MusicKit has loaded later", async () => {
    load();
    mk.queue.items = [A, B];
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    mk.queue.items = [A, B, D];
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    expect(cmds[2]).toEqual(enq("104", "end"));
  });

  it("queues one only when B is short", async () => {
    load();
    mk.queue.items = [A, song("102", 10_000), C, D];
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue"]);
  });

  it("does not retry a failed B and pauses at the end", async () => {
    load();
    replies.enqueue = () => ({ ok: false, error: "HTTP 404" });
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, xf));
    await push(status(A, 199.5, xf), 1000);
    expect(names()).toEqual(["play", "enqueue", "pause"]);
  });

  it("lets B hand over when C fails, and does not send C as the first item", async () => {
    load();
    replies.enqueue = (arg) => (arg.at === "end" ? { ok: false, error: "HTTP 404" } : { ok: true, queueItemId: "9102" });
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    await push(status(A, 18, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 22, { ...xf, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);
    expect(page.seam.bad).toBe("103");
    await push(status(B, 0.2, { ...xf, upNext: [] }));
    expect(ended).toBe(1);
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);
    mk.queue.position = 1;
    page.media.src = srcOf(B);
    await page.media.play();
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(B, 12, { ...xf, upNext: [] }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(B, 17, { ...xf, upNext: [] }));
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);   // C failed: not sent as the first item
  });

  it("stops using Add to Queue when the app has none, and goes back to the window", async () => {
    load();
    replies.enqueue = (arg) => (arg.at === "end" ? { ok: false, hresult: "80004001" } : { ok: true, queueItemId: "9102" });
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    expect(page.seam.noEnd).toBe(true);
    await push(status(B, 0.2, { ...xf, upNext: [] }));
    mk.queue.position = 1;
    page.media.src = srcOf(B);
    await page.media.play();
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(B, 12, { ...xf, upNext: [] }));
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);   // not before the window
    await push(status(B, 170, { ...xf, upNext: [] }));
    expect(cmds[3]).toEqual(enq("103"));
  });

  it("does not resend C that was answered without an ID, and finds it by its song", async () => {
    load();
    replies.enqueue = (arg) => ({ ok: true, queueItemId: arg.at === "end" ? "" : "9102" });
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    await push(status(A, 18, { ...xf, upNext: up(B, C) }));
    expect(page.seam.q[1].qid).toBe("9103");
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 23, { ...xf, upNext: up(B, C) }));
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);
  });

  it("takes both out after the new /play when the item is replaced while C is being added", async () => {
    load();
    let done!: (r: Reply) => void;
    replies.enqueue = (arg) => (arg.at === "end" ? (new Promise((res) => { done = res; }) as unknown as Reply) : { ok: true, queueItemId: "9102" });
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);
    mk.queue.position = 3;
    page.media.src = srcOf(D);
    const p = page.media.play();
    done({ ok: true, queueItemId: "9103" });
    await vi.advanceTimersByTimeAsync(10);
    const fresh = (x: number): Status => ({ ...status(D, x, xf), nowPlaying: { ...(status(D, x).nowPlaying as Status), queueItemId: "9900" } });
    await push(fresh(0));
    await p;
    await push(fresh(1));
    await push(fresh(2));
    expect(names().slice(2)).toEqual(["enqueue", "play", "dequeue", "dequeue"]);
    expect(cmds.slice(4).map(([, a]) => a.id).sort()).toEqual(["9102", "9103"]);
  });

  it("hands over normally after quality or crossfade is switched while both are queued", async () => {
    load();
    await two();
    const off = { quality: "lossless", crossfade: { on: false, seconds: 8 } };
    await push(status(A, 20, { ...off, upNext: up(B, C) }));
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 190, { ...off, upNext: up(B, C) }));
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);
    await push(status(B, 0.1, { ...off, upNext: up(C) }));
    expect(ended).toBe(1);
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);
  });

  it("pauses at the end when the engine's first item is not ours", async () => {
    load();
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    const foreign = [{ songId: "999", queueItemId: "9999", section: "next-added" }];
    await push(status(A, 13, { ...xf, upNext: foreign }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: foreign }));
    expect(names()).toEqual(["play", "enqueue"]);
    await push(status(A, 199.5, { ...xf, upNext: foreign }), 1000);
    expect(names()).toEqual(["play", "enqueue", "pause"]);
  });

  it("waits for the resume when the engine switched while paused", async () => {
    load();
    await two();
    page.media.pause();
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(500);
    await push(status(B, 0.1, { ...xf, upNext: up(C), playing: false, paused: true }));
    expect(ended).toBe(0);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    await p;
    await vi.advanceTimersByTimeAsync(500);
    await push(status(B, 0.3, { ...xf, upNext: up(C) }));
    expect(ended).toBe(1);
    expect(names()).not.toContain("dequeue");
  });

  it("dequeues C and queues the new next item when the queue changes after an adoption", async () => {
    load();
    await two();
    await push(status(B, 0.2, { ...xf, upNext: up(C) }));
    mk.queue.position = 1;
    page.media.src = "";
    page.media.src = srcOf(B);
    await page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    mk.queue.items = [A, B, D, C, E];                  // the user moved D up behind B
    for (let t = 1; t <= 20; t++) await push(status(B, 4 + t * 0.5, { ...xf, upNext: up(C) }), 250);
    expect(cmds.slice(3).map((c) => c[0])).toContain("dequeue");
    expect(cmds.find((c) => c[0] === "dequeue")).toEqual(["dequeue", { id: "9103" }]);
    expect(cmds.filter((c) => c[0] === "enqueue").pop()?.[1]).toMatchObject({ song: "104" });
  });

  it("ends the item at once when the engine switched while paused with lossless", async () => {
    load();
    await two();
    page.media.pause();
    await vi.advanceTimersByTimeAsync(500);
    await push(status(B, 0.1, { ...xf, quality: "lossless", upNext: up(C), playing: false, paused: true }));
    expect(ended).toBe(1);
  });

  it("ends the item when the engine plays C directly", async () => {
    load();
    await two();
    await push(status(C, 0.5, { ...xf, upNext: [] }));
    expect(ended).toBe(1);
    expect(names().slice(3)).toEqual(["pause"]);
  });

  it("drops the list when the hand-over is not taken in 30 s", async () => {
    load();
    await two();
    await push(status(B, 0.2, { ...xf, upNext: up(C) }));
    expect(ended).toBe(1);
    await vi.advanceTimersByTimeAsync(31000);
    await push(status(B, 31, { ...xf, upNext: up(C) }));
    expect(page.seam.q).toEqual([]);
    await push(status(B, 32, { ...xf, upNext: up(C) }));
    expect(names().slice(3)).toEqual(["dequeue"]);
  });

  it("falls back to /play and drops the list when the engine left the handed-over item", async () => {
    load();
    await two();
    await push(status(B, 0.2, { ...xf, upNext: up(C) }));
    await push({ ...status(null, 0, xf), playing: false });   // the engine stopped before MusicKit's play()
    mk.queue.position = 1;
    page.media.src = srcOf(B);
    const p = page.media.play();
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    expect(names().slice(3)).toEqual(["play"]);
    expect(page.seam.q).toEqual([]);
  });

  it("does not pause when the engine switched early with the end timer armed", async () => {
    load();
    await two();
    await push(status(A, 198.7, { ...xf, upNext: up(B, C) }), 100);
    await push(status(B, 0.1, { ...xf, upNext: up(C) }));
    await vi.advanceTimersByTimeAsync(6000);
    expect(ended).toBe(1);
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);
  });

  it("keeps C when MusicKit has no next item for a moment after an adoption, drops it later", async () => {
    load();
    await two();
    await push(status(B, 0.2, { ...xf, upNext: up(C) }));
    mk.queue.position = 1;
    page.media.src = srcOf(B);
    await page.media.play();
    const items = mk.queue.items;
    mk.queue.items = [A, B];                           // MusicKit's next item is not set yet
    await push(status(B, 1, { ...xf, upNext: up(C) }), 100);
    expect(page.seam.q.length).toBe(1);
    await vi.advanceTimersByTimeAsync(2500);
    await push(status(B, 4, { ...xf, upNext: up(C) }));
    expect(page.seam.q.length).toBe(0);
    mk.queue.items = items;
  });

  it("ends the item when the engine switches into an item that was just dropped", async () => {
    load();
    await two();
    mk.queue.items = [A, D, E];
    await push(status(A, 193, { ...xf, upNext: up(B, C) }));   // both dropped, C leaves first
    await push(status(A, 193, { ...xf, upNext: up(B, C) }));
    expect(cmds.at(-1)).toEqual(["dequeue", { id: "9103" }]);
    await push(status(B, 0, { ...xf, upNext: [] }));           // B lasts nearly as long as A
    expect(ended).toBe(1);
    expect(names().at(-1)).toBe("pause");
  });

  it("keeps a pause when the engine switched into a dropped item, and ends on the resume", async () => {
    load();
    await two();
    mk.queue.items = [A, D, E];
    await push(status(A, 193, { ...xf, upNext: up(B, C) }));
    await push(status(A, 193, { ...xf, upNext: up(B, C) }));
    page.media.pause();
    await vi.advanceTimersByTimeAsync(500);
    const paused = { ...xf, upNext: [], playing: false, paused: true };
    await push(status(B, 1, paused));
    await push(status(B, 1, paused));
    expect(ended).toBe(0);
    await page.media.play();
    await push(status(B, 1, { ...xf, upNext: [] }));
    expect(ended).toBe(1);
  });

  it("does not retry a failed /enqueue in the window with lossless", async () => {
    load();
    replies.enqueue = () => ({ ok: false, error: "item not found on the album page" });
    await start(A);
    for (const at of [176, 177, 178, 179]) await push(status(A, at, { upNext: [] }));
    expect(names()).toEqual(["play", "enqueue"]);
  });

  it("does not send a second /enqueue when one status has no upNext", async () => {
    load();
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push({ ...status(A, 13, xf), upNext: undefined });
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue"]);
  });
});

// After a lost service (a status that is not "ready"), the queue item IDs belong to the old process.
describe("a lost service", () => {
  it("forgets queued items when the service is lost and dequeues none of them", async () => {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B) }));
    expect(page.seam.q).toHaveLength(1);
    await push({ engine: "starting", gone: true });
    expect(page.seam.q).toEqual([]);
    for (let i = 0; i < 4; i++) await push(status(null, 0, { upNext: upNext(C, "9102") }));
    expect(ended).toBe(0);                          // A was playing: played again from where it was
    expect(names().filter((n) => n === "play")).toHaveLength(2);
    await push(status(null, 0, { upNext: upNext(C, "9102") }));
    expect(names()).not.toContain("dequeue");
    expect(page.seam.stale).toEqual([]);
  });

  it("ignores the answer of an /enqueue sent to the lost service", async () => {
    load();
    let answer: (r: Reply) => void = () => {};
    replies.enqueue = () => new Promise<Reply>((r) => { answer = r; }) as unknown as Reply;
    await start(A);
    await push(status(A, 181));
    expect(names()).toEqual(["play", "enqueue"]);
    await push({ engine: "starting", gone: true });
    answer({ ok: true, hresult: "00000000", queueItemId: "9102" });
    await vi.advanceTimersByTimeAsync(10);
    for (let i = 0; i < 5; i++) await push(status(null, 0, { upNext: upNext(C, "9102") }));
    expect(names()).not.toContain("dequeue");
    expect(page.seam.q).toEqual([]);
    expect(page.seam.stale).toEqual([]);
  });

  it("keeps the queue over a status that is not ready without gone (a held or failed /status)", async () => {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B) }));
    expect(page.seam.q).toHaveLength(1);
    await push({ engine: "starting" });
    expect(page.seam.q).toHaveLength(1);
    await push(status(A, 183, { upNext: upNext(B) }));
    expect(page.seam.q).toHaveLength(1);
  });

  it("forgets a missing Add to Queue and a failed song too", async () => {
    load();
    page.seam.noEnd = true;
    page.seam.bad = "102";
    await start(A);
    await push({ engine: "failed", gone: true, error: "x" });
    expect(page.seam.noEnd).toBe(false);
    expect(page.seam.bad).toBeNull();
  });
});

// A service with status.duringEnqueue answers /pause, /resume and /volume during an /enqueue:
// link.js sends them at once, and the enqueue window reaches closer to the end.
describe("commands during an /enqueue", () => {
  const fast = { duringEnqueue: false };
  let answer: (r: Reply) => void;
  const slowEnqueue = (): void => {
    answer = () => {};
    replies.enqueue = (arg) => new Promise<Reply>((r) => {
      answer = (x) => r({ ok: true, hresult: "00000000", queueItemId: `9${String(arg.song)}`, ...x });
    }) as unknown as Reply;
  };

  it("enqueues as late as 10 s before the end, but not at 3 s", async () => {
    load();
    await start(A);
    await push(status(A, 190, fast));                 // 10 s left
    expect(names()).toEqual(["play", "enqueue"]);
    load();
    cmds = [];
    await start(A);
    await push(status(A, 197, fast));                 // 3 s left
    expect(names()).toEqual(["play"]);
  });

  it("keeps the old minimum without the field", async () => {
    load();
    await start(A);
    await push(status(A, 190));
    expect(names()).toEqual(["play"]);
  });

  it("queues C during a short B with the field", async () => {
    load();
    const xf = { quality: "aac", crossfade: { on: true, seconds: 8 }, ...fast };
    const up = (...items: Item[]) => items.map((i) => ({ songId: i.id, queueItemId: `9${i.id}`, section: "next-added" }));
    mk.queue.items = [A, song("102", 15_000), C, D];
    await start(A);
    await vi.advanceTimersByTimeAsync(4000);
    await push(status(A, 12, xf));
    await push(status(A, 13, { ...xf, upNext: up(B) }));
    await vi.advanceTimersByTimeAsync(3500);
    await push(status(A, 17, { ...xf, upNext: up(B) }));
    expect(names()).toEqual(["play", "enqueue", "enqueue"]);
  });

  it("sends a pause at once while only an /enqueue runs", async () => {
    load();
    slowEnqueue();
    await start(A);
    await push(status(A, 181, fast));
    expect(names()).toEqual(["play", "enqueue"]);
    page.media.pause();
    await vi.advanceTimersByTimeAsync(10);
    expect(names()).toEqual(["play", "enqueue", "pause"]);
    const p = page.media.play();                      // the resume follows the pause, also at once
    await vi.advanceTimersByTimeAsync(10);
    await p;
    expect(names()).toEqual(["play", "enqueue", "pause", "resume"]);
    answer({});
    await vi.advanceTimersByTimeAsync(10);
  });

  it("keeps a pause behind the /enqueue without the field", async () => {
    load();
    slowEnqueue();
    await start(A);
    await push(status(A, 181));
    page.media.pause();
    await vi.advanceTimersByTimeAsync(10);
    expect(names()).toEqual(["play", "enqueue"]);
    answer({});
    await vi.advanceTimersByTimeAsync(10);
    expect(names()).toEqual(["play", "enqueue", "pause"]);
  });

  it("does not let a pause overtake a command queued behind the /enqueue", async () => {
    load();
    slowEnqueue();
    await start(A);
    await push(status(A, 181, fast));
    page.media.currentTime = 100;                     // a seek waits behind the enqueue
    await vi.advanceTimersByTimeAsync(10);
    page.media.pause();
    await vi.advanceTimersByTimeAsync(10);
    expect(names()).toEqual(["play", "enqueue"]);
    answer({});
    await vi.advanceTimersByTimeAsync(10);
    expect(names()).toEqual(["play", "enqueue", "seek", "pause"]);
  });

  it("still sends a pause at once after a /play was skipped as stale", async () => {
    load();
    slowEnqueue();
    let first: ((r: Reply) => void) | null = null;
    replies.play = () => (first ? { ok: true } : new Promise<Reply>((r) => { first = r; }) as unknown as Reply);
    page.media.src = srcOf(C);
    void page.media.play().catch(() => {});           // runs, answers late
    await vi.advanceTimersByTimeAsync(10);
    page.media.src = srcOf(D);
    void page.media.play().catch(() => {});           // waits behind it, then is skipped
    await vi.advanceTimersByTimeAsync(10);
    page.media.src = srcOf(A);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    (first as unknown as (r: Reply) => void)({ ok: true });
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, 0));
    await p;
    expect(names()).toEqual(["play", "play"]);
    await push(status(A, 181, fast));
    expect(names()).toEqual(["play", "play", "enqueue"]);
    page.media.pause();
    await vi.advanceTimersByTimeAsync(10);
    expect(names()).toEqual(["play", "play", "enqueue", "pause"]);
    answer({});
    await vi.advanceTimersByTimeAsync(10);
  });

  it("keeps later commands behind a pause that went ahead", async () => {
    load();
    slowEnqueue();
    let done: (r: Reply) => void = () => {};
    replies.pause = () => new Promise<Reply>((r) => { done = r; }) as unknown as Reply;
    await start(A);
    await push(status(A, 181, fast));
    page.media.pause();
    await vi.advanceTimersByTimeAsync(10);
    answer({});
    await vi.advanceTimersByTimeAsync(10);
    page.media.currentTime = 100;
    await vi.advanceTimersByTimeAsync(10);
    expect(names()).toEqual(["play", "enqueue", "pause"]);
    done({ ok: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(names()).toEqual(["play", "enqueue", "pause", "seek"]);
  });

  it("pauses at the end at once with an /enqueue in flight, and takes the item out after it", async () => {
    load();
    slowEnqueue();
    await start(A);
    await push(status(A, 195, fast));                 // 5 s left
    expect(names()).toEqual(["play", "enqueue"]);
    await push(status(A, 199.5, fast), 1000);
    expect(ended).toBe(1);
    expect(names()).toEqual(["play", "enqueue", "pause"]);
    answer({});
    await vi.advanceTimersByTimeAsync(10);
    await push(status(A, 199.8, { ...fast, playing: false, paused: true, upNext: upNext(B) }));
    expect(names()).toEqual(["play", "enqueue", "pause", "dequeue"]);
    expect(cmds[3]).toEqual(["dequeue", { id: "9102" }]);
  });
});

describe("a /dequeue that raced (the engine stopped)", () => {
  const raced = (): Reply => ({ ok: true, removed: 1, raced: true, queueItemId: "" });
  const playsOf = (): unknown[] => cmds.filter(([n]) => n === "play").map(([, a]) => a.song);

  /** A is playing and B is queued; then MusicKit's next item changes, so B is taken out at posS */
  async function dequeueAt(posS: number): Promise<void> {
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B) }));
    mk.queue.items = [A, C, B];
    await push(status(A, posS, { upNext: upNext(B) }), 0);
    await push(status(A, posS + 0.1, { upNext: upNext(B) }), 10);
  }

  it("ends the item once near its end, and MusicKit's next item is played", async () => {
    replies.dequeue = raced;
    await dequeueAt(199);
    expect(cmds.filter(([n]) => n === "dequeue")).toEqual([["dequeue", { id: "9102" }]]);
    expect(ended).toBe(1);
    mk.queue.position = 1;
    page.media.src = srcOf(C);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    expect(playsOf()).toEqual(["101", "103"]);
    await push(status(C, 0));
    await p;
    expect(ended).toBe(1);
  });

  it("plays the song again from its position when raced mid-track", async () => {
    replies.dequeue = raced;
    await dequeueAt(185);
    await vi.advanceTimersByTimeAsync(10);
    expect(playsOf()).toEqual(["101", "101"]);
    await push(status(A, 0));
    expect(ended).toBe(0);
    const seek = cmds.find(([n]) => n === "seek");
    expect(Number(seek?.[1].ms)).toBeGreaterThan(185_000);
    expect(Number(seek?.[1].ms)).toBeLessThan(188_000);
  });

  it("waits for the resume when raced while paused", async () => {
    replies.dequeue = raced;
    load();
    await start(A);
    await push(status(A, 181));
    await push(status(A, 182, { upNext: upNext(B) }));
    page.media.pause();
    mk.queue.items = [A, C, B];
    const paused = { playing: false, paused: true, upNext: upNext(B) };
    await push(status(A, 185, paused), 0);
    await push(status(A, 185, paused), 10);
    expect(cmds.some(([n]) => n === "dequeue")).toBe(true);
    expect(ended).toBe(0);
    expect(playsOf()).toEqual(["101"]);
    const p = page.media.play();
    await vi.advanceTimersByTimeAsync(10);
    expect(playsOf()).toEqual(["101", "101"]);
    await push(status(A, 0));
    await p;
    expect(Number(cmds.find(([n]) => n === "seek")?.[1].ms)).toBe(185_000);
    expect(ended).toBe(0);
  });

  it("does nothing when the item was replaced, or another play() runs, before the answer", async () => {
    let answer: (r: Reply) => void = () => {};
    replies.dequeue = () => new Promise<Reply>((r) => { answer = r; }) as unknown as Reply;
    await dequeueAt(185);
    page.media.src = srcOf(C);
    const p = page.media.play().catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    const before = cmds.length;
    answer(raced());
    await vi.advanceTimersByTimeAsync(10);
    expect(cmds.slice(before).map(([n, a]) => [n, a.song])).toEqual([["play", "103"]]);   // only MusicKit's own, queued behind the /dequeue
    expect(ended).toBe(0);
    await push(status(C, 0));
    await p;
  });

  it("ignores the answer after seamReset()", async () => {
    let answer: (r: Reply) => void = () => {};
    replies.dequeue = () => new Promise<Reply>((r) => { answer = r; }) as unknown as Reply;
    await dequeueAt(185);
    page.seamReset("test");
    answer(raced());
    await vi.advanceTimersByTimeAsync(10);
    expect(playsOf()).toEqual(["101"]);
    expect(ended).toBe(0);
  });

  it("changes nothing for an answer that did not race", async () => {
    replies.dequeue = () => ({ ok: true, removed: 1 });
    await dequeueAt(185);
    await vi.advanceTimersByTimeAsync(10);
    expect(playsOf()).toEqual(["101"]);
    expect(ended).toBe(0);
  });
});
