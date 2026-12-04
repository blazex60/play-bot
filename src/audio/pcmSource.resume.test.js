import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { PcmSource } from './pcmSource.js';
import { BYTES_PER_SECOND, FRAME_BYTES } from './fade.js';

// Issue #65: long yt-dlp streams that get cut off before the track's known
// end must re-resolve from the produced position instead of ending the track.

const FAST = {
  retryBaseDelayMs: 1,
  retryMaxDelayMs: 1,
  stallTimeoutMs: 60_000,
  firstDataTimeoutMs: 60_000,
};

/**
 * Fake yt-dlp + ffmpeg pair: each resolve() call opens a new segment whose
 * input PassThrough is wired straight through a fake ffmpeg (stdin → stdout),
 * so tests drive PCM by writing to `segments[i].input`.
 */
function harness() {
  const segments = [];
  const resolveAudioStreamFn = (url, { startSec }) => {
    const input = new PassThrough();
    const seg = { url, startSec, input, proc: null, downloaderKilled: false };
    // resolveAudioStream exposes kill() to stop yt-dlp itself.
    input.kill = () => { seg.downloaderKilled = true; };
    segments.push(seg);
    return input;
  };
  const spawnFn = () => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.stdin.destroy();
      proc.stdout.destroy();
    };
    proc.stdin.pipe(proc.stdout);
    segments[segments.length - 1].proc = proc;
    return proc;
  };
  return { segments, resolveAudioStreamFn, spawnFn };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 2000 } = {}) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await tick(2);
  }
}

/** Acts like MixStream: consume PCM as it arrives so backpressure never parks the stream. */
function consume(source) {
  const state = { bytes: 0 };
  source.on('data', () => {
    state.bytes += drain(source);
    source._onFrameConsumed();
  });
  return state;
}

function drain(source) {
  let bytes = 0;
  for (;;) {
    const chunk = source.read(1 << 20);
    if (!chunk) return bytes;
    bytes += chunk.length;
  }
}

function track(duration) {
  return { webpageUrl: 'https://youtu.be/x', videoId: 'x', duration };
}

test('stream cut off before the known end reconnects from the produced position', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(10), { ...h, resume: { ...FAST, tailMarginSec: 1 } });
  const consumed = consume(source);
  let ended = false;
  source.on('end', () => { ended = true; });

  h.segments[0].input.end(Buffer.alloc(BYTES_PER_SECOND * 2));
  await waitFor(() => h.segments.length === 2);

  assert.equal(ended, false);
  assert.equal(h.segments[1].startSec, 2);
  assert.equal(source.resumeAttempts, 1);
  assert.equal(source.reconnecting, true);

  h.segments[1].input.write(Buffer.alloc(BYTES_PER_SECOND));
  await waitFor(() => !source.reconnecting);
  assert.equal(source.streamPositionSec, 3);

  // Within tailMarginSec of the end: a real end, no further reconnect.
  h.segments[1].input.end(Buffer.alloc(BYTES_PER_SECOND * 6.5));
  await waitFor(() => ended);
  assert.equal(h.segments.length, 2);
  assert.equal(consumed.bytes, BYTES_PER_SECOND * 9.5);
  source.destroy();
});

test('stream reconnects at most maxAttempts times, then ends the track', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(100), { ...h, resume: { ...FAST, maxAttempts: 2 } });
  consume(source);
  let ended = false;
  source.on('end', () => { ended = true; });

  for (let i = 0; i < 3; i += 1) {
    await waitFor(() => h.segments.length === i + 1);
    h.segments[i].input.end(Buffer.alloc(BYTES_PER_SECOND));
  }
  await waitFor(() => ended);
  assert.equal(h.segments.length, 3);
  assert.equal(source.resumeAttempts, 2);
  assert.equal(source.reconnecting, false);
  source.destroy();
});

test('stream with unknown duration ends without reconnecting', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(null), { ...h, resume: FAST });
  let ended = false;
  source.on('end', () => { ended = true; });
  h.segments[0].input.end(Buffer.alloc(BYTES_PER_SECOND));
  await waitFor(() => ended);
  await tick(10);
  assert.equal(h.segments.length, 1);
  source.destroy();
});

test('stream that never produced audio fails as before (no reconnect)', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(100), { ...h, resume: FAST });
  const errors = [];
  source.on('error', (err) => errors.push(err.message));
  h.segments[0].input.destroy(new Error('video unavailable'));
  await waitFor(() => source.ended);
  await tick(10);
  assert.deepEqual(errors, ['video unavailable']);
  assert.equal(h.segments.length, 1);
});

test('yt-dlp error mid-stream reconnects instead of failing the track', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(100), { ...h, resume: FAST });
  const errors = [];
  source.on('error', (err) => errors.push(err.message));
  h.segments[0].input.write(Buffer.alloc(BYTES_PER_SECOND));
  await waitFor(() => source.available > 0);
  h.segments[0].input.destroy(new Error('HTTP Error 403'));
  await waitFor(() => h.segments.length === 2);
  assert.deepEqual(errors, []);
  assert.equal(source.ended, false);
  assert.equal(h.segments[1].startSec, 1);
  source.destroy();
});

test('a segment that stops delivering while the consumer wants audio is treated as cut off', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(100), { ...h, resume: { ...FAST, stallTimeoutMs: 40 } });
  h.segments[0].input.write(Buffer.alloc(BYTES_PER_SECOND / 2));
  await waitFor(() => source.available > 0);
  drain(source);
  await waitFor(() => h.segments.length === 2);
  assert.equal(h.segments[1].startSec, 0.5);
  assert.equal(h.segments[0].proc.killed, true);
  assert.equal(h.segments[0].downloaderKilled, true);
  source.destroy();
});

test('a reconnected segment that produces nothing counts as a failed attempt', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(100), {
    ...h,
    resume: { ...FAST, firstDataTimeoutMs: 30, stallTimeoutMs: 40 },
  });
  h.segments[0].input.end(Buffer.alloc(BYTES_PER_SECOND));
  await waitFor(() => h.segments.length === 2);
  await waitFor(() => h.segments.length === 3);
  assert.equal(h.segments[2].startSec, 1);
  assert.equal(source.resumeAttempts, 2);
  source.destroy();
});

test('destroy during the reconnect delay does not open another segment', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(100), {
    ...h,
    resume: { ...FAST, retryBaseDelayMs: 30, retryMaxDelayMs: 30 },
  });
  h.segments[0].input.end(Buffer.alloc(BYTES_PER_SECOND));
  await waitFor(() => source.reconnecting);
  source.destroy();
  await tick(60);
  assert.equal(h.segments.length, 1);
  assert.equal(source.reconnecting, false);
});

test('a seeked stream reconnects relative to its start offset', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(100), { ...h, startSec: 40, resume: FAST });
  consume(source);
  assert.equal(h.segments[0].startSec, 40);
  h.segments[0].input.end(Buffer.alloc(BYTES_PER_SECOND * 5));
  await waitFor(() => h.segments.length === 2);
  assert.equal(h.segments[1].startSec, 45);
  source.destroy();
});

test('reconnecting stays set until the new segment has delivered a whole frame', async () => {
  const h = harness();
  const source = PcmSource.createStreamSource(track(100), { ...h, resume: FAST });
  h.segments[0].input.end(Buffer.alloc(BYTES_PER_SECOND));
  await waitFor(() => h.segments.length === 2);
  h.segments[1].input.write(Buffer.alloc(FRAME_BYTES / 2));
  await waitFor(() => source.available > 0);
  assert.equal(source.reconnecting, true);
  h.segments[1].input.write(Buffer.alloc(FRAME_BYTES / 2));
  await waitFor(() => !source.reconnecting);
  source.destroy();
});
