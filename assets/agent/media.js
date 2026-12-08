// Part of the wrapper-service hook (assets/agent/hook.js holds the frame and the overview).
// The parts run inside one closure, in the order AGENT_PARTS in src/agent/index.ts lists them,
// and share its names; this one provides:
//   class AgentMedia (the <audio> stand-in) and its instance, media

// ---- the stand-in for the <audio> element --------------------------------
// a /play refused because the engine was (re)starting is sent once more when it is ready, at most
// this long after (chosen: a cold start of the service with sign-in checks)
const START_WAIT_MS = 90000;
// a /play the engine answered with started:false (the app skipped the song, a failed FairPlay lease)
// is sent once more if the song is not playing after this long (chosen: lease failures came back to back on the real engine)
const LEASE_RETRY_MS = 1000;

class AgentMedia extends EventTarget {
  constructor() {
    super();
    Object.assign(this, {
      id: '', title: '', autoplay: false, controls: false, muted: false, loop: false, preload: 'metadata',
      playbackRate: 1, defaultPlaybackRate: 1, error: null, readyState: 0, networkState: 0,
      _src: '', _job: null, _gen: 0, _loaded: false, _lostAt: 0, _paused: true, _ended: false, _seeking: false, _resuming: false,
      _pos: 0, _posAt: 0, _dur: NaN, _vol: 1, _volKnown: false, _volBusy: false, _volWant: null,
      _pending: null, _lostTimer: 0, _miss: 0, _stopped: 0, _endTimer: 0, _endHand: false, _seekWant: null, _seekBusy: false, _attrs: new Map(),
    });
    setInterval(() => { if (this._loaded && !this._paused && !this._seeking && !this._gone()) this._fire('timeupdate'); }, 250);
  }

  _fire(type) { queueMicrotask(() => this.dispatchEvent(new Event(type))); }

  // -- attributes MusicKit touches
  get nodeName() { return 'AUDIO'; }
  get tagName() { return 'AUDIO'; }
  get parentNode() { return null; }
  getAttribute(n) { return n === 'src' ? this._src || null : n === 'title' ? this.title || null : this._attrs.get(n) ?? null; }
  setAttribute(n, v) { if (n === 'src') this.src = v; else if (n === 'title') this.title = String(v); else this._attrs.set(n, String(v)); }
  removeAttribute(n) { if (n === 'src') this.src = ''; else if (n === 'title') this.title = ''; else this._attrs.delete(n); }
  hasAttribute(n) { return this.getAttribute(n) !== null; }

  get src() { return this._src; }
  get currentSrc() { return this._src; }
  set src(v) {
    v = String(v || '');
    this._src = v;
    this._gen++;
    this._loaded = false;
    this._pending = null;
    this._ended = false;
    this._seeking = false;
    this._seekWant = null;
    this._miss = this._stopped = 0;
    clearTimeout(this._endTimer);
    this._endTimer = 0;
    this._pos = 0;
    this.readyState = 0;
    this.error = null;
    this._job = null;
    this._dur = NaN;
    if (v.startsWith('amagent:')) {
      try {
        const [body, frag] = v.slice(8).split('#');
        this._job = JSON.parse(decodeURIComponent(body));
        const t = /(?:^|&)t=([\d.]+)/.exec(frag || '');
        if (t) this._job.startMs = Math.round(parseFloat(t[1]) * 1000);
        if (this._job.durMs) this._dur = this._job.durMs / 1000;
      } catch { this._job = null; }
    }
    seamSource(this._job);
  }

  get paused() { return this._paused; }
  get ended() { return this._ended; }
  get seeking() { return this._seeking; }
  get duration() { return this._dur; }
  get buffered() { return this._ranges(); }
  get seekable() { return this._ranges(); }
  get played() { return this._ranges(); }
  _ranges() {
    const d = this._loaded && Number.isFinite(this._dur) ? this._dur : 0;
    return d ? { length: 1, start: () => 0, end: () => d } : { length: 0, start: () => 0, end: () => 0 };
  }

  // the service was lost while this item was loaded: nothing plays until it is played again, so
  // the clock stands at the last position the engine showed
  _gone() { return this._loaded && lost !== this._lostAt; }

  get currentTime() {
    if (!this._loaded || this._paused || this._seeking || this._resuming || this._gone()) return this._pos;   // the clock stands while a resume is asked (a recovery takes seconds)
    const t = this._pos + (now() - this._posAt) / 1000;
    return Number.isFinite(this._dur) ? Math.min(t, this._dur) : t;
  }
  set currentTime(v) {
    v = Math.max(0, Number(v) || 0);
    if (Number.isFinite(this._dur)) v = Math.min(v, this._dur);
    this._pos = v;
    this._posAt = now();
    if (!this._loaded) return;
    const gen = this._gen;
    this._seeking = true;
    this._seekWant = v;
    clearTimeout(this._endTimer);
    this._endTimer = 0;
    // MusicKit resets an element with "currentTime = 0; removeAttribute('src')": by the time
    // this runs the source is gone and nothing is sent
    queueMicrotask(() => {
      if (gen !== this._gen || !this._loaded) return;
      this._fire('seeking');
      this._seekPump(gen);
    });
  }
  async _seekPump(gen) {
    if (this._seekBusy) return;
    this._seekBusy = true;
    while (this._seekWant !== null && gen === this._gen) {     // a drag sends only the latest target
      const v = this._seekWant;
      this._seekWant = null;
      await send('seek', { ms: v * 1000 });
      if (gen !== this._gen) break;
      this._pos = this._seekWant ?? v;
      this._posAt = now();
    }
    this._seekBusy = false;
    if (gen !== this._gen) return;
    this._seeking = false;
    this._fire('seeked');
    this._fire('timeupdate');
  }

  get volume() { return this._vol; }
  set volume(v) {
    v = Math.min(1, Math.max(0, Number(v) || 0));
    if (Math.abs(v - this._vol) < 0.0005) return;
    this._vol = v;
    this._fire('volumechange');
    // Until the service has told us its volume, the page's idea of it (a stored value, or
    // 100 %) must not reach the speakers: the service's value wins at start-up.
    if (!this._volKnown) return;
    this._volWant = v;
    this._volPump();
  }
  async _volPump() {
    if (this._volBusy) return;
    this._volBusy = true;
    while (this._volWant !== null) {
      const v = this._volWant;
      this._volWant = null;
      await send('volume', { v }, undefined, true);
    }
    this._volBusy = false;
  }

  load() {
    this.networkState = 2;
    this._fire('loadstart');
  }

  play() {
    const job = this._job;
    const gen = this._gen;
    if (!job) return Promise.reject(new DOMException('The element has no supported sources.', 'NotSupportedError'));
    const aborted = () => new DOMException('The play() request was interrupted by a new load request.', 'AbortError');

    if (this._loaded) {                               // resume
      if (!this._paused) return Promise.resolve();
      this._paused = false;
      this._ended = false;
      this._posAt = now();
      this._resuming = true;
      this._fire('play');
      return send('resume', undefined, undefined, true).then((r) => {
        this._resuming = false;
        if (gen !== this._gen) throw aborted();
        if (!r.ok) { this._paused = true; this._fire('pause'); throw aborted(); }
        this._posAt = now();
        this._fire('playing');
      });
    }

    if (this._pending) { this._paused = false; return this._pending; }
    this._paused = false;
    // the engine went on into this item by itself (seamless.js): take over what plays
    const adopt = seamAdopt(job);
    // MusicKit skipped to the engine's next item: /next instead of /play keeps the one after it queued
    const skip = adopt ? null : seamSkip(job);
    if (!adopt && !skip) seamDrop('not taken over');
    // with AAC and crossfade, a /play (or a /next with nothing queued behind the item) takes
    // MusicKit's next item along
    const withNext = adopt ? null : seamWith(job);
    this._pending = (async () => {
      log(adopt ? 'adopt' : skip ? 'next' : 'play', job);
      let r = adopt ? await (status.paused ? send('resume', undefined, undefined, true) : { ok: true })   // always yields, so that _pending is set before it is cleared
        : skip ? await this._skipTo(skip, job, gen, withNext)
        : await this._play(job, gen, withNext);
      // a /play the engine could not take because it was (re)starting, or one that a restart lost
      // before the track showed (a service loss seen meanwhile): sent once more when it is ready
      let retry = !adopt && !skip;
      if (retry && r.retry && gen === this._gen) {
        retry = false;
        r = (await this._replay(job, gen)) || r;
      }
      // started:false: the engine did not play the song; one more /play per play(), then an error
      let again = true;
      const more = async () => {
        if (!again || !r.ok || r.started !== false) return;
        again = false;
        r = await this._again(job, gen, r);
      };
      const unstarted = () => {
        if (gen !== this._gen || !r.ok || r.started !== false) return;
        send('pause', undefined, undefined, true);    // the wrong song is paused already; this keeps it so
        throw this._fail('The player engine skipped this track.');
      };
      await more();
      if (gen !== this._gen) throw aborted();
      unstarted();
      if (!r.ok) throw this._fail(r.error || 'The player engine could not start this track.');
      const lost0 = lost;
      const on = (x) => !!(x && x.playing && matches(x, job));
      const back = (x) => retry && lost !== lost0 && !!x.ready;   // the service was lost and is ready again
      let s = (adopt || skip) && on(status) ? status : await waitStatus((x) => on(x) || back(x), 15000);
      if (gen !== this._gen) throw aborted();
      // lost and not ready again within those 15 s (a cold start): wait as long as for a refused /play
      const gone = !s && retry && lost !== lost0;
      if (gone || (s && !on(s))) {
        r = (await this._replay(job, gen, s || undefined)) || { ok: false, error: 'The player engine did not come back.' };
        if (gen !== this._gen) throw aborted();
        await more();
        if (gen !== this._gen) throw aborted();
        unstarted();
        if (!r.ok) throw this._fail(r.error || 'The player engine could not start this track.');
        s = await waitStatus(on, 15000);
        if (gen !== this._gen) throw aborted();
      }
      if (!s) throw this._fail('The player engine did not start this track.');
      this._pending = null;
      this._loaded = true;
      this._lostAt = lost;
      this.readyState = 4;
      this.networkState = 1;
      if (s.nowPlaying.durationMs) this._dur = s.nowPlaying.durationMs / 1000;
      this._pos = (s.nowPlaying.positionMs || 0) / 1000;
      this._posAt = now();
      this._fire('durationchange');
      this._fire('loadedmetadata');
      this._fire('progress');
      this._fire('canplay');
      if (job.startMs > 1000) this.currentTime = job.startMs / 1000;
      if (this._paused) {                             // paused while it was loading
        send('pause', undefined, undefined, true);
        this._fire('pause');
      } else this._fire('playing');
      log('playing', job.title, 'dur', this._dur);
    })();
    this._pending.catch(() => {});
    return this._pending;
  }

  // the /play of job, taking withNext (seamWith()) along
  async _play(job, gen, withNext) {
    const r = await send('play', { song: job.song, album: job.album, storefront: job.cc, ...(withNext && { next: withNext.song, nextAlbum: withNext.album }) }, () => gen !== this._gen);
    if (withNext) seamWithDone(withNext, r);
    return r;
  }

  // the one retry of the /play of job: once the engine is ready again (s: a ready status seen
  // after the restart), as a fresh /play; null if it is not ready within START_WAIT_MS or the item
  // was replaced meanwhile
  async _replay(job, gen, s) {
    log('retry when the engine is ready', job);
    if (!s) s = await waitStatus((x) => !!x.ready, START_WAIT_MS);   // a later status: the last one may predate the restart
    if (!s || gen !== this._gen) return null;
    seamDrop('retry');
    return this._play(job, gen, seamWith(job));
  }

  // the answer r of a /play said started:false: once more unless the song plays within LEASE_RETRY_MS
  // (the engine does not retry after it answered); r itself if the item was replaced meanwhile
  async _again(job, gen, r) {
    if (!r.ok || r.started !== false || gen !== this._gen) return r;
    // not a lease skip, just late (the engine also answers started:false after a timeout): no second /play
    const s = await waitStatus((x) => !!(x && x.playing && matches(x, job)), LEASE_RETRY_MS);
    if (gen !== this._gen) return r;
    if (s) return { ...r, started: true };
    log('engine did not start the song (started:false): once more', job);
    seamDrop('not started');
    return this._play(job, gen, seamWith(job));
  }

  // /next into the engine's next item (k, seamSkip()), taking withNext (seamWith()) along when
  // nothing is queued behind it yet; a /play of the job if the engine does not show it as playing
  // in SKIP_WAIT_MS
  async _skipTo(k, job, gen, withNext) {
    const r = await send('next', withNext ? { next: withNext.song, nextAlbum: withNext.album, storefront: job.cc } : undefined, () => gen !== this._gen);
    if (withNext) seamWithDone(withNext, r);
    if (gen !== this._gen) return r;
    const on = (x) => !!(x && x.nowPlaying && x.nowPlaying.queueItemId === k.qid);
    const s = r.ok ? (on(status) ? status : await waitStatus(on, SKIP_WAIT_MS)) : null;
    if (gen !== this._gen) return { ok: true };
    if (s) return r;                                 // the engine starts it (also when it was paused)
    log('seamless: /next did not reach', k.song, r.ok ? '' : r.error || r);
    if (k.epoch === seam.epoch) seam.stale.push({ qid: k.qid, song: k.song, at: now() });   // taken out after the /play, like the rest
    seamDrop('next failed');
    return send('play', { song: job.song, album: job.album, storefront: job.cc }, () => gen !== this._gen);
  }

  _fail(message) {
    log('failed:', message);
    this._pending = null;
    this._paused = true;
    seamDrop('failed');
    this.error = { code: 4, message, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 };
    this._fire('error');
    return new DOMException(message, 'NotSupportedError');
  }

  pause() {
    if (this._paused) return;
    this._paused = true;
    if (this._loaded) {
      this._pos = this.currentTime;
      clearTimeout(this._endTimer);
      this._endTimer = 0;
      send('pause', undefined, undefined, true);
    }
    this._fire('pause');
  }

  // the track is over (or about to be): MusicKit moves on to the next queue item. handed: the
  // engine went on into that item itself (seamless.js), so it plays on
  _finish(why, handed) {
    if (!this._loaded) return;
    log('ended', why);
    clearTimeout(this._endTimer);
    this._endTimer = 0;
    this._loaded = false;
    this._paused = true;
    this._ended = true;
    if (Number.isFinite(this._dur)) this._pos = this._dur;
    if (handed) {
      seam.handoff = { song: seam.q.shift().song, at: now() };
    } else {
      // keep the engine from continuing with a track of its own choosing (at once, also while an
      // /enqueue runs, on a service that allows it; the item being added is taken out after it)
      send('pause', undefined, undefined, true);
      seamDrop('ended without hand-over');
    }
    this._fire('ended');
  }

  // the service was lost (start.js): a playing item waits at its last position for the new one
  // (_onStatus() plays it again), and fails if none is ready within START_WAIT_MS
  _onLost() {
    if (!this._loaded) return;
    clearTimeout(this._lostTimer);
    if (this._paused) return;
    this._fire('waiting');
    const gen = this._gen;
    this._lostTimer = setTimeout(() => {
      this._lostTimer = 0;
      if (gen !== this._gen || !this._gone() || this._paused) return;
      this._loaded = false;
      this._fail('The player engine did not come back.');
    }, START_WAIT_MS);
  }

  // the engine no longer has the track: the item is played again from its position by the next
  // play() (the one in progress is not touched)
  // at: the position to play it from (default: where it is now)
  _unload(why, at) {
    this._pos = at ?? this.currentTime;             // before _loaded is false: the getter freezes then
    this._loaded = false;
    this._miss = 0;
    clearTimeout(this._endTimer);
    this._endTimer = 0;
    this._job.startMs = Math.round(this._pos * 1000);
    log(why, this._job);
  }

  // a /dequeue (seamless.js) deleted the engine's current item and so stopped it: near the end
  // that is the end of the item, else it is played again from where it was (on resume, if paused)
  _raced(gen) {
    if (gen !== this._gen || !this._loaded || this._pending || sent.some((c) => c.name === 'play' || c.name === 'next')) return;
    if (this._paused) { this._unload('dequeue raced while paused: played again on resume'); return; }
    const left = (this._dur - this.currentTime) * 1000;
    if (Number.isFinite(left) && left <= seamFade(status) + SEAM_SETTLE_MS) { this._finish('dequeue raced'); return; }
    this._unload('dequeue raced: played again from here');
    this.play().catch(() => {});
  }

  _onStatus(s) {
    if (typeof s.volume === 'number' && !this._volKnown) {   // the service's volume wins at start-up
      this._volKnown = true;
      this._vol = s.volume;
      adoptVolume(s.volume);
    }
    seamStatus(s, this);
    if (!this._loaded || held() || now() - lastCmdAt < 400 || this._seeking) return;
    const job = this._job;
    const np = s.nowPlaying;

    // before matches(): its title/duration fallback can take the next song for this one
    if (seamHanded(s, job)) {
      if (seamAhead(s) && this._paused && !s.playing) return;   // paused behind the early switch: handed over on resume
      this._finish('handed over to ' + np.songId, true);
      return;
    }
    if (seamPassed(s)) { this._finish('engine skipped an item'); return; }
    // with the next item in the engine's queue, the engine may show no track or a stopped one
    // for a moment while it moves on: more statuses are allowed before the item counts as over
    const ready = seamReady(s);
    const patience = ready ? 12 : 3;
    if (!matches(s, job)) {
      // a service that is not ready (starting, or quitting: it shows nothing playing before it
      // goes) says nothing about our track
      if (s.ready !== true) return;
      // paused when the service was lost (a restart): the new one knows nothing of the track, and
      // MusicKit must not go on to the next song by itself; a resume plays it again from here
      if (this._paused && lost !== this._lostAt) {
        if (s.ready) this._unload('paused across a service restart: played again on resume');
        return;
      }
      // playing when the service was lost: played again from the last position the engine showed
      // (nothing played while it was gone), or over if that was in the last moments of the track
      if (lost !== this._lostAt && !this._pending) {
        const left = (this._dur - this._pos) * 1000;
        if (Number.isFinite(left) && left <= seamFade(s) + SEAM_SETTLE_MS) { this._finish('service restart at the end of the track'); return; }
        clearTimeout(this._lostTimer);
        this._lostAt = lost;
        this._unload('playing across a service restart: played again from here', this._pos);
        this.play().catch(() => {});
        return;
      }
      // One player is assumed, so the engine leaving our track means it went on by itself
      // (its autoplay at the end) or lost it (agent restart): either way our item is over.
      if (++this._miss >= patience) this._finish('engine moved on');
      return;
    }
    this._miss = 0;
    this._lostAt = lost;                              // the service shows our track: nothing to recover
    clearTimeout(this._lostTimer);

    if (np.durationMs && Math.abs(np.durationMs / 1000 - this._dur) > 0.5) {
      this._dur = np.durationMs / 1000;
      this._fire('durationchange');
    }
    this._pos = (np.positionMs || 0) / 1000;
    this._posAt = now();

    if (s.paused && !this._paused) { this._paused = true; this._fire('pause'); }
    else if (s.playing && this._paused) { this._paused = false; this._ended = false; this._fire('playing'); }
    else if (!s.playing && !s.paused && !this._paused) {         // stopped by itself
      if (++this._stopped >= patience) this._finish('engine stopped');
      return;
    }
    this._stopped = 0;

    seamCheck(s, this, job);
    // armed for a hand-over that is off now (the item was dropped): armed again for the pause
    if (this._endTimer && this._endHand && !seamReady(s)) { clearTimeout(this._endTimer); this._endTimer = 0; }
    if (!this._paused && !this._endTimer && Number.isFinite(this._dur)) {
      const leftMs = (this._dur - this._pos) * 1000;
      // with MusicKit's next item next in the engine's queue, the engine goes on by itself and
      // the hand-over above ends this item; the pause at the end is only kept as a fallback
      // for an engine that does not (SEAM_GRACE_MS late)
      const handOver = this._endHand = seamReady(s);
      if (leftMs < 1500) this._endTimer = setTimeout(() => { this._endTimer = 0; this._finish(handOver ? 'end of track, no hand-over' : 'end of track'); }, Math.max(0, handOver ? leftMs + SEAM_GRACE_MS : leftMs - END_CUT_MS));
    }
  }
}

const media = new AgentMedia();
window.__amAgentMedia = media;                         // for debugging from DevTools
