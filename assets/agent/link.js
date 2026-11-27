// Part of the wrapper-service hook (assets/agent/hook.js holds the frame and the overview).
// The parts run inside one closure, in the order AGENT_PARTS in src/agent/index.ts lists them,
// and share its names; this one provides:
//   send(), waitStatus(), matches(), status, busy/lastCmdAt, lost, nestedOk(), held(), now(), log(), END_CUT_MS

const END_CUT_MS = 200;        // hand over to the next queue item this long before the track ends
const now = () => performance.now();
const log = (...a) => { if (cfg.debug) bridge.log(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

// ---- service link: commands run one at a time, in order ------------------
let status = null;
let busy = 0;
let enqueues = 0;              // the /enqueue commands among busy
let lastCmdAt = 0;
let lost = 0;                  // how often the service was lost after it was ready (start.js)
let chain = Promise.resolve();
let fast = Promise.resolve();
const sent = [];               // { name, urgent }: the commands sent and not answered yet, in order
const waiters = new Set();

// A service with status.duringEnqueue answers /pause, /resume and /volume while an /enqueue
// runs, if nothing else waits ahead of them. An urgent command (one of those) then skips the
// chain when only an /enqueue is in flight (besides other urgent ones, which it stays behind);
// commands sent after it still wait for it.
const nestedOk = () => !!status && typeof status.duringEnqueue === 'boolean';
// commands in flight whose effect a status may not show yet: a running /enqueue does not count on
// a service that answers /pause meanwhile, so the end of the track is still seen
const held = () => busy - (nestedOk() ? enqueues : 0);
function overtakes() {
  const slow = sent.filter((c) => !c.urgent);
  return nestedOk() && slow.length === 1 && slow[0].name === 'enqueue' && sent[0] === slow[0];
}

function send(name, arg, skip, urgent) {
  const c = { name, urgent: !!urgent && overtakes() };
  const run = async () => {
    if (skip && skip()) { sent.splice(sent.indexOf(c), 1); return { ok: false, skipped: true }; }
    busy++;
    if (name === 'enqueue') enqueues++;
    try {
      return (await bridge.cmd(name, arg)) || { ok: false, error: 'no reply' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      busy--;
      if (name === 'enqueue') enqueues--;
      lastCmdAt = now();
      sent.splice(sent.indexOf(c), 1);
    }
  };
  sent.push(c);
  let p;
  if (c.urgent) {
    p = fast.then(run);
    fast = p.catch(() => {});
    chain = Promise.all([chain, fast]);
    log('ahead of the enqueue:', name);
  } else {
    p = chain.then(run);
    chain = p.catch(() => {});
  }
  return p;
}

// resolves with the first later status that satisfies pred, or null after ms
function waitStatus(pred, ms) {
  return new Promise((resolve) => {
    const w = { pred, resolve };
    waiters.add(w);
    setTimeout(() => { if (waiters.delete(w)) resolve(null); }, ms);
  });
}

function matches(s, job) {
  const np = s && s.nowPlaying;
  if (!np) return false;
  // the service reports the catalogue ID; title/duration stay as a fallback (an equivalent
  // track with another ID, a service without songId)
  if (np.songId && job.song && np.songId === String(job.song)) return true;
  if (norm(np.title) === norm(job.title)) return true;
  return !!(job.durMs && np.durationMs && Math.abs(np.durationMs - job.durMs) < 2500);
}
