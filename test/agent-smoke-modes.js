// Runs in the page over CDP (test/agent-smoke.sh): hand-overs under MusicKit's repeat-all and shuffle,
// all against the mock service. __MODE__ is "repeat" (queue S1, S2; S2 plays, repeat-all, sought to 23 s
// before its end: the wrap to S1 must be a hand-over) or "shuffle" (queue S1, S2, S3, shuffle on, two
// songs sought to 23 s before their end, in MusicKit's shuffled order). Reports each change: "left" is
// how many seconds of the old song were still to go (0 to 1 with the mock, which switches at the end).
// "restart" is a click while the service restarts (agent-smoke.sh has just POSTed /mock/restart): it
// queues S1, S2, plays and reports how long S1 took to play (the service is not ready for about 6 s,
// the hook sends the /play again once it is). "lease" is the same click with the mock failing two /play attempts
// (agent-smoke.sh has POSTed /mock/lease-skip?n=2: started:false), which Sidra sends once more.
// __SONG1__, __SONG2__ and __SONG3__ are replaced by agent-smoke.sh.
(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const mk = MusicKit.getInstance();
  const S1 = '__SONG1__', S2 = '__SONG2__', S3 = '__SONG3__', MODE = '__MODE__';
  const id = () => String(mk.nowPlayingItem?.id ?? '');
  const playing = () => mk.playbackState === 2 && mk.currentPlaybackDuration > 0;
  const out = [];
  const waitFor = async (ok, ms) => { for (let i = 0; i < ms / 100 && !ok(); i++) await sleep(100); return ok(); };
  // seek the current song to 23 s before its end and wait for MusicKit to move on to another one
  const handOver = async (label) => {
    const from = id(), dur = mk.currentPlaybackDuration;
    const expected = MODE === 'shuffle' ? String(mk.queue.nextPlayableItem?.id ?? '') : '';   // MusicKit's own next item
    await mk.seekToTime(dur - 23);
    let last = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 45000 && !(id() !== from && playing() && mk.currentPlaybackTime > 1)) {
      if (id() === from) last = mk.currentPlaybackTime;
      await sleep(100);
    }
    const moved = id() !== from && playing();
    out.push(`${label}: ${moved ? 'moved on' : 'FAILED, no change'} from=${from} to=${id()} state=${mk.playbackState} left=${(dur - last).toFixed(1)}`);
    if (moved && expected && id() !== expected) { out.push(`${label}: FAILED, MusicKit's next item was ${expected}, not ${id()}`); return false; }
    return moved;
  };
  try {
    if (MODE === 'restart' || MODE === 'lease') {
      const t0 = Date.now();
      await mk.setQueue({ songs: [S1, S2] });
      await mk.play().catch(e => out.push('play err ' + e));
      const ok = await waitFor(() => playing() && id() === S1, 60000);
      out.push(`start: ${ok ? 'played' : 'FAILED, not playing'} item=${id() === S1 ? 'first' : id()} state=${mk.playbackState} after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    } else if (MODE === 'repeat') {
      mk.repeatMode = 2;
      await mk.setQueue({ songs: [S1, S2] });
      await mk.changeToMediaAtIndex(1);
      if (!(await waitFor(() => playing() && id() === S2, 25000))) return `start: FAILED item=${id()} state=${mk.playbackState}`;
      out.push(`start item=${id()} repeat=${mk.repeatMode}`);
      if (await handOver('wrap') && id() !== S1) out.push(`wrap: FAILED, expected ${S1}`);
    } else {
      await mk.setQueue({ songs: [S1, S2, S3] });
      mk.shuffleMode = 1;
      await mk.play().catch(e => out.push('play err ' + e));
      if (!(await waitFor(playing, 25000))) return `start: FAILED item=${id()} state=${mk.playbackState}`;
      out.push(`start item=${id()} shuffle=${mk.shuffleMode} order=${mk.queue.items.map(i => String(i.id)).join(',')}`);
      if (await handOver('first')) await handOver('second');
    }
  } finally {
    mk.shuffleMode = 0; mk.repeatMode = 0;   // the playback is stopped by agent-smoke.sh, after it has looked at what the service saw
  }
  return out.join('\n');
})()
