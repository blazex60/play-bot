import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { resolveAudioStream } from '../media/search.js';
import { FRAME_BYTES, BYTES_PER_SECOND } from './fade.js';
import { getLogger } from '../logging/appLogger.js';
import { scrubString } from '../logging/redact.js';

const log = getLogger('pcmSource');

const LOUDNORM_TARGET = 'I=-16:TP=-1.5:LRA=11';
const MAX_BUFFER_BYTES = FRAME_BYTES * 100;

/**
 * Stream-source reconnect policy (issue #65). maxAttempts is per source, so
 * a 6-hour track can survive that many cut-offs before it ends early.
 */
export const STREAM_RESUME_DEFAULTS = Object.freeze({
  maxAttempts: 10,
  // A cut-off this close to the known end is treated as the real end.
  tailMarginSec: 30,
  retryBaseDelayMs: 1000,
  retryMaxDelayMs: 15000,
  // No PCM for this long while the consumer wants more → treat as cut-off.
  stallTimeoutMs: 6000,
  // A reconnected yt-dlp that still has not produced audio → next attempt.
  firstDataTimeoutMs: 45000,
});

function round1(n) {
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

export class PcmSource extends EventEmitter {
  #buffer = Buffer.alloc(0);
  #proc = null;
  #input = null;
  #destroyed = false;
  #ended = false;
  #lastDataAt = Date.now();
  #error = null;
  /** Stream-source state (createStreamSource only). */
  #stream = null;
  #reconnecting = false;

  constructor() {
    super();
  }

  get available() {
    return this.#buffer.length;
  }

  get ended() {
    return this.#ended;
  }

  get lastDataAt() {
    return this.#lastDataAt;
  }

  get error() {
    return this.#error;
  }

  read(bytes) {
    if (this.#buffer.length === 0) {
      return null;
    }
    const size = Math.min(bytes, this.#buffer.length);
    const chunk = this.#buffer.subarray(0, size);
    this.#buffer = this.#buffer.subarray(size);
    return chunk;
  }

  #attachStdout(stdout) {
    stdout.on('data', (data) => {
      if (this.#destroyed) return;
      this.#appendFromStdout(stdout, data);
    });

    stdout.on('end', () => {
      if (this.#destroyed) return;
      this.#ended = true;
      this.emit('data');
      this.emit('end');
    });

    stdout.on('error', (err) => {
      this.#fail(err);
    });
  }

  #appendFromStdout(stdout, data) {
    this.#lastDataAt = Date.now();
    this.#buffer = Buffer.concat([this.#buffer, data]);
    if (this.#buffer.length > MAX_BUFFER_BYTES) {
      stdout.pause();
    }
    this.emit('data');
  }

  #resumeIfPaused() {
    const stdout = this.#proc?.stdout;
    if (stdout?.isPaused?.()) {
      stdout.resume();
    }
  }

  #fail(err) {
    if (this.#destroyed) return;
    this.#error = err;
    this.#ended = true;
    // Avoid crashing the process when the consumer has not attached yet
    // (e.g. the gap between createStreamSource and MixStream.setCurrent).
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
    this.emit('end');
    this.destroy();
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#reconnecting = false;
    if (this.#stream) {
      this.#clearStreamWatch();
      if (this.#stream.retryTimer) {
        clearTimeout(this.#stream.retryTimer);
        this.#stream.retryTimer = null;
      }
    }
    this.#input?.destroy?.();
    this.#input?.kill?.();
    if (this.#proc && !this.#proc.killed) {
      this.#proc.kill('SIGKILL');
    }
    this.#buffer = Buffer.alloc(0);
    this.removeAllListeners();
  }

  _onFrameConsumed() {
    // Keep the pause watermark effective: resuming unconditionally lets a fast
    // decoder grow #buffer toward the full track after the first pause.
    if (this.#buffer.length <= MAX_BUFFER_BYTES) {
      this.#resumeIfPaused();
    }
  }

  static fromBuffers(chunks) {
    const source = new PcmSource();
    queueMicrotask(() => {
      for (const chunk of chunks) {
        source.#appendChunk(chunk);
      }
      source.#ended = true;
      source.emit('end');
    });
    return source;
  }

  #appendChunk(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    this.#lastDataAt = Date.now();
    this.emit('data');
  }

  /**
   * Live yt-dlp → ffmpeg PCM stream for tracks that skip the normalize path
   * (over 30 minutes, unknown duration, or a normalize failure).
   *
   * Issue #65: a multi-hour stream can end or fail long before the track
   * does (suspected: YouTube closing the long-lived media connection; yt-dlp
   * may even exit 0). Without a check that looked like a normal track end,
   * so the queue advanced and the bot idle-left. When the duration is known
   * and the stream stops more than `tailMarginSec` before it, the source
   * re-resolves from the position it has produced so far and keeps
   * appending to the same buffer, up to `maxAttempts` times per source.
   * While that happens `reconnecting` is true so MixStream plays silence
   * instead of failing the track on its underrun limit.
   */
  static createStreamSource(track, {
    resolveAudioStreamFn = resolveAudioStream,
    startSec = 0,
    spawnFn = spawn,
    resume = {},
  } = {}) {
    const source = new PcmSource();
    source.#stream = {
      track,
      resolveFn: resolveAudioStreamFn,
      spawnFn,
      opts: { ...STREAM_RESUME_DEFAULTS, ...resume },
      baseStartSec: Number.isFinite(startSec) && startSec > 0 ? startSec : 0,
      producedBytes: 0,
      attempts: 0,
      segment: null,
      retryTimer: null,
      watchTimer: null,
      createdAt: Date.now(),
    };
    source.#startSegment(source.#stream.baseStartSec);
    return source;
  }

  /** True while a cut-off stream is being re-resolved (MixStream holds the track on silence). */
  get reconnecting() {
    return this.#reconnecting;
  }

  /** Native-timeline position the stream has produced up to (stream sources only). */
  get streamPositionSec() {
    const st = this.#stream;
    if (!st) return null;
    return st.baseStartSec + st.producedBytes / BYTES_PER_SECOND;
  }

  /** Number of reconnects this stream source has made. */
  get resumeAttempts() {
    return this.#stream?.attempts ?? 0;
  }

  #startSegment(segmentStartSec) {
    const st = this.#stream;
    const input = st.resolveFn(st.track.webpageUrl, { startSec: segmentStartSec });
    const proc = st.spawnFn('ffmpeg', [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-f', 's16le',
      '-ar', String(48000),
      '-ac', '2',
      'pipe:1',
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const seg = {
      input,
      proc,
      startSec: segmentStartSec,
      startedAt: Date.now(),
      gotData: false,
      bytes: 0,
      stderrTail: '',
    };
    st.segment = seg;
    this.#input = input;
    this.#proc = proc;
    const isCurrent = () => !this.#destroyed && !this.#ended && st.segment === seg;

    input.pipe(proc.stdin);
    input.on('error', (err) => {
      if (isCurrent()) this.#finishSegment(seg, err);
    });
    proc.stdin.on('error', () => {});
    proc.on('error', (err) => {
      if (isCurrent()) this.#finishSegment(seg, err);
    });
    // Drain stderr so a noisy decode cannot fill the pipe and stall ffmpeg.
    proc.stderr.on('data', (d) => {
      seg.stderrTail = (seg.stderrTail + d).slice(-2000);
    });
    proc.stderr.on('error', () => {});
    proc.on('close', (code) => {
      if (code !== 0 && isCurrent()) {
        const detail = seg.stderrTail.trim();
        log.error({ event: 'audio.ffmpeg.exited', exitCode: code, stderrTail: scrubString(detail.slice(-500)) }, 'ffmpeg が異常終了');
        this.#finishSegment(seg, new Error(
          detail ? `ffmpeg exited with ${code}: ${detail}` : `ffmpeg exited with ${code}`,
        ));
      }
    });

    proc.stdout.on('data', (data) => {
      if (!isCurrent()) return;
      seg.gotData = true;
      seg.bytes += data.length;
      st.producedBytes += data.length;
      // Keep the mixer's protection until the new segment has delivered a
      // whole frame: pipe chunks need not align with 20 ms frames.
      if (this.#reconnecting && seg.bytes >= FRAME_BYTES) {
        this.#reconnecting = false;
        log.info({
          event: 'audio.stream.resumed',
          ...this.#streamLogFields(),
          segmentStartSec: round1(seg.startSec),
          firstDataMs: Date.now() - seg.startedAt,
        }, 'ストリームの再接続に成功');
      }
      this.#appendFromStdout(proc.stdout, data);
    });
    proc.stdout.on('end', () => {
      if (isCurrent()) this.#finishSegment(seg, null);
    });
    proc.stdout.on('error', (err) => {
      if (isCurrent()) this.#finishSegment(seg, err);
    });

    this.#armStreamWatch(seg);
  }

  /**
   * Detects a segment that silently stops delivering: no data for
   * `stallTimeoutMs` while the consumer wants more (stdout not paused for
   * backpressure), or a reconnected segment that never produced audio
   * within `firstDataTimeoutMs`. Either is treated like a cut-off.
   */
  #armStreamWatch(seg) {
    const st = this.#stream;
    this.#clearStreamWatch();
    const { stallTimeoutMs, firstDataTimeoutMs } = st.opts;
    const intervalMs = Math.max(50, Math.min(1000, Math.floor(stallTimeoutMs / 4)));
    st.watchTimer = setInterval(() => {
      if (this.#destroyed || this.#ended || st.segment !== seg) {
        this.#clearStreamWatch();
        return;
      }
      const now = Date.now();
      if (!seg.gotData) {
        // The very first segment has no deadline of its own: the player's
        // first-PCM wait owns that failure, as before.
        if (st.attempts > 0 && now - seg.startedAt > firstDataTimeoutMs) {
          this.#finishSegment(seg, new Error(`stream produced no audio within ${firstDataTimeoutMs}ms after reconnect`));
        }
        return;
      }
      const paused = seg.proc.stdout?.isPaused?.() === true;
      if (paused || this.#buffer.length > MAX_BUFFER_BYTES) return;
      if (now - this.#lastDataAt > stallTimeoutMs) {
        this.#finishSegment(seg, new Error(`stream stalled: no audio for ${stallTimeoutMs}ms`));
      }
    }, intervalMs);
    st.watchTimer.unref?.();
  }

  #clearStreamWatch() {
    const st = this.#stream;
    if (st?.watchTimer) {
      clearInterval(st.watchTimer);
      st.watchTimer = null;
    }
  }

  #streamLogFields() {
    const st = this.#stream;
    const durationSec = Number(st.track.duration);
    const knownDuration = Number.isFinite(durationSec) && durationSec > 0;
    const positionSec = this.streamPositionSec;
    return {
      trackId: st.track.videoId ?? null,
      positionSec: round1(positionSec),
      durationSec: knownDuration ? durationSec : null,
      remainingSec: knownDuration ? round1(durationSec - positionSec) : null,
      attempts: st.attempts,
      maxAttempts: st.opts.maxAttempts,
      totalElapsedMs: Date.now() - st.createdAt,
    };
  }

  #teardownSegment(seg) {
    seg.input?.unpipe?.(seg.proc?.stdin);
    seg.input?.destroy?.();
    seg.input?.kill?.();
    if (seg.proc && !seg.proc.killed) {
      seg.proc.kill?.('SIGKILL');
    }
  }

  /** A segment ended (err null = EOF) — resume from the produced position or end the source. */
  #finishSegment(seg, err) {
    const st = this.#stream;
    if (this.#destroyed || this.#ended || st.segment !== seg) return;
    this.#clearStreamWatch();

    const fields = {
      ...this.#streamLogFields(),
      segmentStartSec: round1(seg.startSec),
      segmentElapsedMs: Date.now() - seg.startedAt,
      reason: err ? 'error' : 'eof',
      ...(err ? { errMessage: scrubString(String(err.message ?? err).slice(0, 500)) } : {}),
    };
    const durationSec = Number(st.track.duration);
    const remainingSec = Number.isFinite(durationSec) && durationSec > 0
      ? durationSec - this.streamPositionSec
      : null;
    // Only a stream that already played something is resumed: a source that
    // never produced audio (bad URL, unavailable video) fails as before.
    const cutOff = remainingSec != null
      && remainingSec > st.opts.tailMarginSec
      && st.producedBytes > 0;

    if (cutOff && st.attempts < st.opts.maxAttempts) {
      st.attempts += 1;
      const delayMs = Math.min(
        st.opts.retryMaxDelayMs,
        st.opts.retryBaseDelayMs * 2 ** (st.attempts - 1),
      );
      log.warn({ event: 'audio.stream.resume_scheduled', ...fields, attempts: st.attempts, delayMs }, 'ストリームが途中で切れたため、続きから再接続');
      st.segment = null;
      this.#teardownSegment(seg);
      this.#reconnecting = true;
      st.retryTimer = setTimeout(() => {
        st.retryTimer = null;
        if (this.#destroyed || this.#ended) return;
        try {
          this.#startSegment(this.streamPositionSec);
        } catch (startErr) {
          this.#reconnecting = false;
          log.error({ event: 'audio.stream.resume_failed', ...this.#streamLogFields(), err: startErr }, 'ストリームの再接続を開始できない');
          this.#fail(startErr);
        }
      }, delayMs);
      st.retryTimer.unref?.();
      return;
    }

    this.#reconnecting = false;
    if (cutOff) {
      log.error({ event: 'audio.stream.resume_exhausted', ...fields }, 'ストリームの再接続が上限に達したため、曲を終了');
    } else if (err) {
      log.warn({ event: 'audio.stream.failed', ...fields }, 'ストリームがエラーで終了');
    } else {
      log.info({ event: 'audio.stream.ended', ...fields }, 'ストリームが終了');
    }

    if (err) {
      this.#fail(err);
      return;
    }
    this.#ended = true;
    this.emit('data');
    this.emit('end');
  }

  static createFileSource(filePath, { measured, startSec = 0, tempoFilter = null, spawnFn = spawn } = {}) {
    const source = new PcmSource();
    const baseFilter = measured
      ? `loudnorm=${LOUDNORM_TARGET}:measured_I=${measured.measured_I}:measured_TP=${measured.measured_TP}:measured_LRA=${measured.measured_LRA}:measured_thresh=${measured.measured_thresh}:offset=${measured.offset}:linear=true`
      : 'anull';
    // Phase 7 §8.2: append to the existing single -af chain rather than a
    // second decode pass — tempoFilter is a pre-built fragment (see
    // buildTempoFilter() in tempo.js), e.g. "rubberband=tempo=1.0167".
    const filter = tempoFilter ? `${baseFilter},${tempoFilter}` : baseFilter;

    const args = [
      '-hide_banner',
      '-loglevel', 'error',
    ];
    if (startSec > 0.001) {
      args.push('-ss', String(startSec));
    }
    args.push(
      '-i', filePath,
      '-af', filter,
      '-f', 's16le',
      '-ar', String(48000),
      '-ac', '2',
      'pipe:1',
    );

    const proc = spawnFn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    source.#proc = proc;
    proc.on('error', (err) => source.#fail(err));
    let stderrTail = '';
    proc.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d).slice(-2000);
    });
    proc.stderr.on('error', () => {});
    proc.on('close', (code) => {
      if (code !== 0 && !source.ended && !source.#destroyed) {
        const detail = stderrTail.trim();
        log.error({ event: 'audio.ffmpeg.exited', exitCode: code, stderrTail: scrubString(detail.slice(-500)) }, 'ffmpeg が異常終了');
        source.#fail(new Error(
          detail ? `ffmpeg exited with ${code}: ${detail}` : `ffmpeg exited with ${code}`,
        ));
      }
    });
    source.#attachStdout(proc.stdout);
    return source;
  }
}

export function createStreamSource(track, options) {
  return PcmSource.createStreamSource(track, options);
}

export function createFileSource(filePath, options) {
  return PcmSource.createFileSource(filePath, options);
}

