/**
 * Playback through the wrapper service (bin/amd of wine-engine-for-apple-music,
 * AMPLibraryAgent under Wine) instead of the browser. The page hook (assets/agent/)
 * swaps MusicKit's audio element for one that forwards to this module, so the queue,
 * the transport bar and every Sidra integration keep working at the MusicKit level.
 * The page only gets the narrow amAgent bridge (src/preload.ts).
 *
 *   service.ts   token, starting the service, API requests
 *   commands.ts  page commands -> API paths (validated)
 *   index.ts     IPC, status polling, the page script
 */
import { app, ipcMain, powerMonitor, type BrowserWindow } from "electron";
import log from "electron-log/main";
import fs from "fs";
import { getAgentAutoplayOff, setAgentAutoplayOff } from "../config";
import { isAllowedNavigationUrl } from "../musicService";
import { getAssetPath } from "../paths";
import { errorMessage, liveWebContents } from "../utils";
import { atmosSetting, commandPath, crossfadeSetting } from "./commands";
import {
  agentMissing,
  findAgent,
  isRefused,
  isTimeout,
  PORT,
  request,
  startFailure,
  startService,
  STOREFRONT,
} from "./service";

const agentLog = log.scope("agent");
const DEBUG = Boolean(process.env.AM_WEBUI_DEBUG);
const POLL_MS = 250;
/** AM_WEBUI_KEEP_SERVICE=1 (scripts/run-with-agent.sh --keep-service): on quit only stop playback. */
const KEEP_SERVICE = Boolean(process.env.AM_WEBUI_KEEP_SERVICE);
/** AM_WEBUI_MIXED_QUEUE=1: queue lists of songs and music videos in order (mixedQueueFix()). */
const MIXED_QUEUE = Boolean(process.env.AM_WEBUI_MIXED_QUEUE);
/** AM_WEBUI_UNRESTRICT=1: turn MusicKit's explicit-content restriction off (unrestrict()). */
const UNRESTRICT = process.env.AM_WEBUI_UNRESTRICT === "1";
/** A Shuffle button on Library > Songs for the whole library (shuffle.js); AM_WEBUI_LIBRARY_SHUFFLE=0 turns it off. */
const LIBRARY_SHUFFLE = process.env.AM_WEBUI_LIBRARY_SHUFFLE !== "0";
/**
 * Seamless transitions (seamless.js): MusicKit's next song is queued in the engine before the
 * end, so the engine goes on gapless (or with crossfade). Only with a service that has the
 * queue API (status.upNext); AM_WEBUI_SEAMLESS=0 turns it off.
 */
const SEAMLESS = process.env.AM_WEBUI_SEAMLESS !== "0";
/** AM_WEBUI_CROSSFADE: unset leaves the engine's setting, 0 off, 1 to 12 seconds (crossfadeSetting()). */
const CROSSFADE = ((): ReturnType<typeof crossfadeSetting> => {
  try {
    return crossfadeSetting(process.env.AM_WEBUI_CROSSFADE);
  } catch (err: unknown) {
    agentLog.warn(`${errorMessage(err)}: leaving the engine's setting`);
    return null;
  }
})();
/**
 * AM_WEBUI_ATMOS: unset leaves the engine's setting, else auto, on or off (atmosSetting()).
 * With auto or on, songs with a Dolby Atmos version play on the engine's CoreMedia player,
 * which never crossfades; off lets them crossfade.
 */
const ATMOS = ((): ReturnType<typeof atmosSetting> => {
  try {
    return atmosSetting(process.env.AM_WEBUI_ATMOS);
  } catch (err: unknown) {
    agentLog.warn(`${errorMessage(err)}: leaving the engine's setting`);
    return null;
  }
})();
const QUIT_WAIT_MS = 3000;

/**
 * Playback goes through the Wine engine's service unless AM_WEBUI_AGENT=0: then no hook is
 * injected, the wedge detector stays on and no service is started, as in upstream Sidra.
 */
export const AGENT_ENABLED = process.env.AM_WEBUI_AGENT !== "0";

/** The parts of the page hook, in the order they run (see assets/agent/hook.js). */
const AGENT_PARTS = ["link", "media", "musickit", "seamless", "quality", "shuffle", "start"];

/**
 * The page hook (assets/agent/hook.js with its parts in place of the token, plus the
 * call that starts it) and its stylesheet. Every file belongs in asarUnpack.
 */
export function loadAgentAssets(): { css: string; script: string } {
  const read = (name: string): string =>
    fs.readFileSync(getAssetPath("assets", "agent", name), "utf-8");
  const parts = AGENT_PARTS.map((p) => read(`${p}.js`)).join("\n");
  const config = JSON.stringify({ storefront: STOREFRONT, debug: DEBUG, unrestrict: UNRESTRICT, mixedQueue: MIXED_QUEUE, libraryShuffle: LIBRARY_SHUFFLE, seamless: SEAMLESS });
  const script = `${read("hook.js").replace("__AGENT_PARTS__", () => parts)}
;window.__amAgentInit && window.__amAgentInit(${config});`;
  return { css: read("style.css"), script };
}

let getWindow: () => BrowserWindow | null = () => null;
let polling = false;
let quitting = false;
let lastStatus: Record<string, unknown> = {};

/**
 * A page that is reloaded or replaced loses its queue and its AgentMedia, but the
 * engine would play on (and continue with its own autoplay), so onDocumentReplaced()
 * pauses it. One player at a time is assumed: whatever the engine plays is the page's.
 *   loading    the last song the page started while the engine has not shown it playing
 *   abandoned  a song that was still loading when its document went away (or whose
 *              play succeeded only afterwards): it starts after the page is gone, so
 *              it is paused when it does (once, within ABANDON_MS)
 */
const ABANDON_MS = 20_000;
let documentGen = 0;
let loading: string | null = null;
let abandoned: { song: string; until: number; pausedAt: number } | null = null;

const songIdOf = (state: Record<string, unknown>): string | null => {
  const np = state.nowPlaying as Record<string, unknown> | null | undefined;
  return np?.songId ? String(np.songId) : null;
};

function pauseAbandoned(song: string | null): void {
  agentLog.info(`page replaced: pausing the track it started (${song ?? "?"})`);
  request("POST", "/pause", 10_000).catch((err: unknown) =>
    agentLog.warn(`pause after page replacement failed: ${errorMessage(err)}`),
  );
}

function checkAbandoned(state: Record<string, unknown>): void {
  const a = abandoned;
  if (!a) return;
  const now = Date.now();
  if (now > a.until) {
    abandoned = null;
    return;
  }
  if (state.engine !== "ready") return;
  const id = songIdOf(state);
  if (id && id !== a.song) return; // still the previous track
  if (state.playing !== true) {
    if (a.pausedAt) abandoned = null; // our pause arrived: done
    return;
  }
  if (now - a.pausedAt < 1500) return; // the last pause has not shown up yet
  a.pausedAt = now;
  pauseAbandoned(a.song);
}

function abandon(song: string): void {
  abandoned = { song, until: Date.now() + ABANDON_MS, pausedAt: 0 };
  checkAbandoned(lastStatus);
}

/**
 * Call on a committed main-frame navigation (did-navigate: a new document, not an
 * in-page one). Pauses the engine, also a track that is still loading.
 */
export function onDocumentReplaced(): void {
  documentGen += 1;
  const pending = loading;
  loading = null;
  if (lastStatus.playing === true) pauseAbandoned(songIdOf(lastStatus));
  if (pending) abandon(pending);
}

/**
 * Once the service is ready (at start-up and after it was restarted): crossfade as
 * AM_WEBUI_CROSSFADE says, once the engine's playback settings exist (seconds 0 before),
 * and with seamless transitions plus crossfade on, the engine's own autoplay off (MusicKit's
 * autoplay fills the queue; an engine that crossfades would fade into an unrelated track
 * before Sidra can pause it). Each is sent once per connection; a failed request (error or
 * non-2xx) is repeated up to RETRY_MAX times in all, RETRY_MS apart, not on every poll.
 * A service without these settings (no crossfade / autoplay in its status) is left alone.
 * The engine's own shuffle and repeat are turned off when on (see modeOff()).
 */
const RETRY_MS = 5000;
const RETRY_MAX = 3;
interface Setting {
  done: boolean;
  busy: boolean;
  tries: number;
  next: number;
}
const newSetting = (): Setting => ({ done: false, busy: false, tries: 0, next: 0 });
let crossfadeSet = newSetting();
let autoplaySet = newSetting();
let atmosSet = newSetting();
let shuffleSet = newSetting();
let repeatSet = newSetting();
/** Whether the crossfade request changed the engine (else the status tells). */
let crossfadeApplied = false;
/** The /crossfade request in flight: a play or next waits for it (CROSSFADE_HOLD_MS). */
let crossfadePending: Promise<void> | null = null;
const CROSSFADE_HOLD_MS = 2000;
/** Counts connections, so an answer to a request of a lost one is ignored. */
let connection = 0;
/** Sidra turned the engine's autoplay off: stopEngine() turns it back on. */
let autoplayOff = false;
/**
 * The same, kept in the config until autoplay is on again, so that a start after a crash
 * turns it back on when it does not turn it off itself (configure()).
 */
let autoplayMarked = getAgentAutoplayOff();

function markAutoplayOff(off: boolean): void {
  autoplayOff = off;
  if (autoplayMarked !== off) setAgentAutoplayOff((autoplayMarked = off));
}

function resetConfigured(): void {
  connection += 1;
  crossfadeSet = newSetting();
  autoplaySet = newSetting();
  atmosSet = newSetting();
  shuffleSet = newSetting();
  repeatSet = newSetting();
  crossfadeApplied = false;
  crossfadePending = null;
}

/** No more attempts to make (done, or given up). */
const settled = (s: Setting): boolean => s.done || (s.tries >= RETRY_MAX && !s.busy);

function send(s: Setting, p: string, onDone?: () => void): Promise<void> {
  const conn = connection;
  s.busy = true;
  s.tries += 1;
  s.next = Date.now() + RETRY_MS;
  return request("POST", p, 10_000)
    .then((reply) => {
      const ok = reply.status >= 200 && reply.status < 300;
      agentLog[ok ? "info" : "warn"](`POST ${p} -> HTTP ${reply.status} (attempt ${s.tries})`);
      if (ok && conn === connection) {
        s.done = true;
        onDone?.();
      }
    })
    .catch((err: unknown) =>
      agentLog.warn(`POST ${p} failed (attempt ${s.tries}): ${errorMessage(err)}`),
    )
    .finally(() => {
      s.busy = false;
    });
}

const mayTry = (s: Setting): boolean =>
  !s.done && !s.busy && s.tries < RETRY_MAX && Date.now() >= s.next;

/**
 * MusicKit does shuffle and repeat in the page; the engine's own would reorder or loop the
 * items Sidra queues. A value that is not on (off, forceoff) is done; a service without the
 * field, or one that does not know the mode yet ("unknown": no player state), is left alone
 * until a later status says.
 */
function modeOff(s: Setting, value: unknown, on: readonly string[], p: string): void {
  if (typeof value !== "string" || value === "unknown" || s.done) return;
  if (!on.includes(value)) s.done = true;
  else if (mayTry(s)) void send(s, p);
}

export function configure(state: Record<string, unknown>): void {
  if (state.engine !== "ready" || state.ready !== true) {
    resetConfigured();
    return;
  }
  const xf = state.crossfade as { on?: unknown; seconds?: unknown } | undefined;
  const settings = !!xf && typeof xf === "object" && typeof xf.seconds === "number" && xf.seconds > 0;
  if (CROSSFADE && settings && !crossfadeSet.done) {
    if (
      xf.on === CROSSFADE.on &&
      (CROSSFADE.seconds === null || xf.seconds === CROSSFADE.seconds)
    )
      crossfadeSet.done = true;
    else if (mayTry(crossfadeSet)) {
      const sent: Promise<void> = send(
        crossfadeSet,
        `/crossfade?on=${CROSSFADE.on ? 1 : 0}${CROSSFADE.seconds !== null ? `&s=${CROSSFADE.seconds}` : ""}`,
        () => (crossfadeApplied = true),
      ).finally(() => {
        if (crossfadePending === sent) crossfadePending = null;
      });
      crossfadePending = sent;
    }
  }
  // a service without the setting (no atmos in its status) is left alone
  const atmos = typeof state.atmos === "string" && state.atmos !== "unknown" ? state.atmos : null;
  if (ATMOS && atmos && !atmosSet.done) {
    if (atmos === ATMOS) atmosSet.done = true;
    else if (mayTry(atmosSet)) void send(atmosSet, `/atmos?mode=${ATMOS}`);
  }
  modeOff(shuffleSet, state.shuffle, ["tracks", "albums"], "/shuffle?mode=off");
  modeOff(repeatSet, state.repeat, ["all", "one"], "/repeat?mode=off");
  // the crossfade as it is about to be: what was just set, else the engine's
  const fadeOn = CROSSFADE && crossfadeApplied ? CROSSFADE.on : xf?.on === true;
  if (
    !settings ||
    typeof state.autoplay !== "boolean" ||
    !Array.isArray(state.upNext) ||
    (CROSSFADE && !settled(crossfadeSet))
  )
    return;
  if (SEAMLESS && fadeOn) {
    if (state.autoplay && mayTry(autoplaySet)) {
      markAutoplayOff(true); // from the request on: it may have arrived even if its answer did not
      void send(autoplaySet, "/autoplay?on=0");
    } else if (!state.autoplay && autoplayMarked) autoplayOff = true; // off since a crash: quit restores it
  } else if (autoplayMarked) {
    // a run that crashed turned it off, and this one does not want it off
    // cleared by a status that shows it on: a service that has played nothing yet answers 202
    // (pending) and takes the setting once something plays
    if (state.autoplay) markAutoplayOff(false);
    else if (mayTry(autoplaySet)) void send(autoplaySet, "/autoplay?on=1");
  }
}

/**
 * The status for the page: while the crossfade is being set, the page sees the value that is
 * coming, so its first play after a restart already queues the next song (next=) for it.
 */
function pageStatus(state: Record<string, unknown>): Record<string, unknown> {
  if (!CROSSFADE || !crossfadeSet.busy || crossfadeSet.done) return state;
  const xf = state.crossfade as { seconds?: unknown } | undefined;
  return { ...state, crossfade: { on: CROSSFADE.on, seconds: CROSSFADE.seconds ?? xf?.seconds } };
}

/** The engine's state in a log line: engine, playing/paused/stopped, song, queue item, position. */
function stateLine(state: Record<string, unknown>): string {
  if (state.engine === undefined) return "no status yet";
  if (state.engine !== "ready") return `engine ${String(state.engine)}`;
  const np = state.nowPlaying as Record<string, unknown> | null | undefined;
  const mode = state.playing === true ? "playing" : state.paused === true ? "paused" : "stopped";
  const song = np ? ` ${String(np.songId || "?")} (item ${String(np.queueItemId || "?")})` : "";
  const at = typeof np?.positionMs === "number" ? ` at ${(np.positionMs / 1000).toFixed(1)} s` : "";
  return `engine ${state.ready === true ? "ready" : "not ready"}, ${mode}${song}${at}${state.agentHung === true ? ", agent hung" : ""}`;
}

/** Logs a change of the engine's state (not of the position), once. */
let lastTransition = "";
function logTransition(state: Record<string, unknown>): void {
  const line = stateLine(state);
  const key = line.replace(/ at [\d.]+ s/, "");
  if (key === lastTransition) return;
  lastTransition = key;
  agentLog.info(`state: ${line}${state.engine === "missing" || state.engine === "failed" ? `: ${String(state.error)}` : ""}`);
}

/** Slow /status answers (timeouts) are held for this long before the engine is reported as starting. */
const HUNG_MS = 60_000;
let slowSince: number | null = null;

/**
 * A status request waits up to this long for a change when the service has a rev (long-poll).
 * The page counts statuses (media.js patience for _miss/_stopped), and a long-poll is answered
 * as soon as rev moves, so statuses may come faster than every POLL_MS if the position changes
 * finely (not measured on the real engine); the patience would then shrink accordingly.
 */
const LONG_POLL_MS = POLL_MS;

export async function poll(): Promise<void> {
  if (polling || quitting) return;
  polling = true;
  let state: Record<string, unknown> = { engine: "starting" };
  let held = false;
  let followUp = false;
  try {
    const path =
      typeof lastStatus.rev === "number" && lastStatus.engine === "ready"
        ? `/status?wait=${LONG_POLL_MS}&rev=${lastStatus.rev}`
        : "/status";
    const reply = await request("GET", path, 15_000);
    if (reply.status === 200 && reply.json) {
      state = { engine: "ready", ...reply.json };
      followUp = typeof state.rev === "number";
    }
  } catch (err: unknown) {
    // No service to start, or its start failed: the page shows why (the badge next to
    // the quality button).
    if (isTimeout(err) && lastStatus.engine === "ready") {
      // A slow answer (a long /enqueue holds the engine) is not a lost connection: keep the
      // last status and the settings, but not longer than HUNG_MS.
      slowSince ??= Date.now();
      held = Date.now() - slowSince < HUNG_MS;
    } else if (isRefused(err) && !quitting) {
      // nothing listens: the service is gone (gone tells the page that a new one knows nothing
      // of the old queue; a timeout or an error answer does not mean that)
      state = { engine: "starting", gone: true };
      if (!startService())
        state = { engine: "missing", gone: true, error: agentMissing() };
      else if (startFailure())
        state = { engine: "failed", gone: true, error: startFailure() };
    }
  }
  polling = false;
  if (quitting || held) return;
  // the next long-poll follows at once; the interval stays the fallback
  if (followUp) setTimeout(() => void poll(), 20);
  slowSince = null;
  lastStatus = state;
  if (loading && state.playing === true) {
    const id = songIdOf(state);
    if (!id || id === loading) loading = null;
  }
  logTransition(state);
  checkAbandoned(state);
  configure(state);
  liveWebContents(getWindow())?.send("agent:status", pageStatus(state));
}

/** An API path for the log: song IDs and plain values, without album or storefront. */
const UNLOGGED = new Set(["album", "nextAlbum", "storefront"]);
function logPath(p: string): string {
  const [base, query = ""] = p.split("?", 2);
  const kept = [...new URLSearchParams(query)]
    .filter(([k]) => !UNLOGGED.has(k))
    .map(([k, v]) => `${k}=${v}`);
  return kept.length ? `${base}?${kept.join("&")}` : base;
}

/**
 * A page command, logged with its answer and time (volume only at debug level: a drag sends
 * many). A 503 "player not ready" (the engine is starting) or "the service is quitting" (an old
 * engine on its way out; its status already reads not ready) is marked retry: the page may send
 * the same command again once the status says the engine is ready.
 */
const RETRY_ERRORS = new Set(["player not ready", "the service is quitting"]);
async function playerCommand(
  cmd: string,
  arg: unknown,
): Promise<Record<string, unknown>> {
  const fields =
    arg && typeof arg === "object" ? (arg as Record<string, unknown>) : {};
  const p = await commandPath(cmd, fields);
  // the engine decides the crossfade of a song when it starts it: the new setting goes first
  if ((cmd === "play" || cmd === "next") && crossfadePending)
    await Promise.race([crossfadePending, new Promise((r) => setTimeout(r, CROSSFADE_HOLD_MS))]);
  const start = Date.now();
  let reply: Awaited<ReturnType<typeof request>>;
  try {
    reply = await request("POST", p, 70_000);
  } catch (err: unknown) {
    agentLog.warn(`POST ${logPath(p)} failed after ${Date.now() - start} ms: ${errorMessage(err)}`);
    throw err;
  }
  const json = reply.json ?? { ok: false, error: `HTTP ${reply.status}` };
  agentLog[cmd === "volume" ? "debug" : "info"](
    `POST ${logPath(p)} -> HTTP ${reply.status} (${Date.now() - start} ms)` +
      (json.started === false ? ", not started" : "") +
      (json.retried === true ? ", retried by the engine" : "") +
      (json.raced === true ? ", raced (the engine stopped)" : ""),
  );
  setTimeout(() => void poll(), 100);
  return reply.status === 503 && RETRY_ERRORS.has(String(json.error))
    ? { ...json, ok: false, retry: true }
    : json;
}

/**
 * On quit, playback ends with Sidra: the service is asked to quit (it stops the
 * engine first), or with AM_WEBUI_KEEP_SERVICE only to stop. One player at a time
 * is assumed: this also stops what amctl or another client started.
 * If Sidra turned the engine's autoplay off, it is turned back on after the stop (so it
 * cannot start anything) and before the quit; after a failure the next start does it.
 * Waits up to QUIT_WAIT_MS in all (a hung engine does not keep Sidra open).
 */
export async function stopEngine(): Promise<void> {
  const start = Date.now();
  // true: done (a 202 "pending" /autoplay is not: the service quits before it takes effect)
  const post = async (what: string, until: number): Promise<boolean> => {
    try {
      const reply = await request("POST", what, Math.max(300, until - Date.now()));
      agentLog.info(`quit: POST ${what} -> HTTP ${reply.status}`);
      return reply.status >= 200 && reply.status < 300 && reply.json?.pending !== true;
    } catch (err: unknown) {
      if (!isRefused(err))
        agentLog.warn(`quit: POST ${what} failed: ${errorMessage(err)}`);
      return false;
    }
  };
  if (autoplayOff) {
    // Two thirds of the budget for the two (a /autoplay the engine holds pending takes about
    // 1 s to answer 202); the quit, which answers in milliseconds, still gets its share.
    await post("/stop", start + QUIT_WAIT_MS / 6);
    if (await post("/autoplay?on=1", start + (QUIT_WAIT_MS * 2) / 3)) markAutoplayOff(false);
    else autoplayOff = false; // the next start tries again
  }
  await post(KEEP_SERVICE ? "/stop" : "/quit", start + QUIT_WAIT_MS);
}

/**
 * Register the amAgent IPC and start polling the service. Call once, after the
 * main window exists. Quitting Sidra stops playback and the service (stopEngine()).
 */
export function initAgent(getMainWindow: () => BrowserWindow | null): void {
  getWindow = getMainWindow;

  ipcMain.handle("agent:cmd", async (event, cmd: unknown, arg: unknown) => {
    // the page is still there while stopEngine() runs: it must not start anything after the stop
    if (quitting) return { ok: false, error: "quitting" };
    const contents = liveWebContents(getWindow());
    if (
      !contents ||
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      !isAllowedNavigationUrl(event.senderFrame.url)
    ) {
      return { ok: false, error: "not allowed" };
    }
    const name = String(cmd);
    const gen = documentGen;
    try {
      const reply = await playerCommand(name, arg);
      if (name === "play" && reply.ok) {
        const song = String((arg as { song?: unknown }).song);
        if (gen !== documentGen) {
          abandon(song); // its document is gone already
        } else if (reply.started !== false) {
          loading = song;
          abandoned = null; // the new page plays: leave the engine to it
        }
      }
      return reply;
    } catch (err: unknown) {
      if (!isRefused(err)) return { ok: false, error: errorMessage(err) };
      if (!process.env.AM_WEBUI_NO_SPAWN && !findAgent())
        return { ok: false, error: agentMissing() };
      const failure = startFailure();
      // no service yet, but the poll starts one: the page may retry once it is ready
      return failure || quitting
        ? { ok: false, error: failure ?? "The player engine is not running yet." }
        : { ok: false, error: "The player engine is not running yet.", retry: true };
    }
  });

  const onLog = (event: Electron.IpcMainEvent, line: unknown): void => {
    if (DEBUG && event.sender === liveWebContents(getWindow()))
      agentLog.info(`[hook] ${String(line).slice(0, 2000)}`);
  };
  ipcMain.on("agent:log", onLog);

  // Logged only, for incidents after a suspend (the engine is never told about it).
  const onSuspend = (): void => agentLog.info(`system suspending: ${stateLine(lastStatus)}`);
  const onResume = (): void =>
    agentLog.info(`system resumed: last status before it: ${stateLine(lastStatus)}`);
  powerMonitor.on("suspend", onSuspend);
  powerMonitor.on("resume", onResume);

  const timer = setInterval(() => void poll(), POLL_MS);
  let engineStopped = false;
  app.on("before-quit", (event) => {
    if (engineStopped) return;
    event.preventDefault(); // quit again once the engine is stopped
    if (quitting) return;
    quitting = true;
    clearInterval(timer);
    void stopEngine().finally(() => {
      engineStopped = true;
      app.quit();
    });
  });
  app.on("will-quit", () => {
    clearInterval(timer);
    ipcMain.removeHandler("agent:cmd");
    ipcMain.removeListener("agent:log", onLog);
    powerMonitor.removeListener("suspend", onSuspend);
    powerMonitor.removeListener("resume", onResume);
  });
  agentLog.info(`player service on 127.0.0.1:${PORT}`);
}
