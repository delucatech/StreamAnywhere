/**
 * Playback clocks.
 *
 * AudioSink: Web Audio output for decoded AudioData. Each AudioData becomes an AudioBuffer
 * scheduled at (baseCtxTime + (timestamp - baseMediaUs)). Because AudioContext.currentTime
 * freezes while suspended, the audio context doubles as the master clock for video
 * frame scheduling; pause() = suspend(), resume() = resume().
 *
 * WallClock: performance.now()-based fallback used when there is no (decodable) audio track.
 */

import { mixToStereo, needsStereoDownmix } from './downmix';
import { TimeStretcher, type StretchOutput } from './timeStretch';

export interface PlaybackClock {
  /** Start (or re-base) the clock at the given media time, in microseconds. Resolves false if the clock could not start. */
  start(mediaUs: number): Promise<boolean>;
  currentMediaUs(): number;
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Media seconds per real second (1 = normal); takes effect at once, the position is kept */
  setRate(rate: number): void;
  readonly running: boolean;
}

export class WallClock implements PlaybackClock {
  private baseMediaUs = 0;
  private basePerf = 0;
  private _running = false;
  private pausedAtUs = 0;
  private rate = 1;
  get running(): boolean {
    return this._running;
  }
  async start(mediaUs: number): Promise<boolean> {
    this.baseMediaUs = mediaUs;
    this.basePerf = performance.now();
    this._running = true;
    return true;
  }
  currentMediaUs(): number {
    if (!this._running) return this.pausedAtUs;
    return this.baseMediaUs + (performance.now() - this.basePerf) * 1000 * this.rate;
  }
  setRate(rate: number): void {
    if (this._running) {
      this.baseMediaUs = this.currentMediaUs();
      this.basePerf = performance.now();
    }
    this.rate = rate;
  }
  async pause(): Promise<void> {
    if (!this._running) return;
    this.pausedAtUs = this.currentMediaUs();
    this._running = false;
  }
  async resume(): Promise<void> {
    if (this._running) return;
    await this.start(this.pausedAtUs);
  }
}

/**
 * Consecutive chunks whose timestamps line up within this tolerance are glued back to back
 * (sample-accurate), instead of each being placed at its own rounded microsecond timestamp.
 * Anything further apart is a real discontinuity (seek, dropped chunk) and re-syncs.
 */
const CONTIGUOUS_TOLERANCE_S = 0.004;

/** One decoded chunk: its samples (as planes until a buffer is made of them, which then holds them) and where it belongs */
interface Chunk {
  planes?: Float32Array<ArrayBuffer>[];
  buffer?: AudioBuffer;
  frames: number;
  sampleRate: number;
  mediaUs: number;
}

interface StretchRun {
  stretcher: TimeStretcher;
  /** Media time of the first chunk, and the frames taken since (the next chunk is expected right after them) */
  startUs: number;
  inFrames: number;
  /** Media time the next output of the stretcher starts at */
  outUs: number;
  sampleRate: number;
  channels: number;
}

export class AudioSink implements PlaybackClock {
  ctx: AudioContext;
  private gain: GainNode;
  private baseCtxTime = 0;
  private baseMediaUs = 0;
  private started = false;
  /**
   * Media seconds per context second. At any rate but 1 the sound is time-stretched first
   * (timeStretch.ts: faster or slower at its own pitch, like a <video> at another rate) and the
   * stretched buffers play as they are; a buffer is never played faster, which would raise its pitch.
   */
  private rate = 1;
  /** What is playing or scheduled */
  private sources = new Set<AudioBufferSourceNode>();
  /**
   * The decoded sound that has not played out yet, as it came from the decoder: a change of speed
   * stretches it again from the playhead on (what is on the timeline was made for the old rate).
   */
  private kept: Chunk[] = [];
  /** The stretch in progress: chunks that follow each other go through one stretcher, which joins them */
  private run?: StretchRun;
  private pending: AudioData[] = [];
  /** Context time at which the last scheduled chunk ends; the next contiguous chunk starts exactly there */
  private nextStartTime = -1;
  /** Media time (us) up to which audio has been scheduled or handed to the decoder (the renderer's pump bounds its feeding with it) */
  scheduledUntilUs = 0;
  /** Media time (us) up to which sound is really on the timeline (placed by scheduleBuffer): what will play without the decoder's help */
  playableUntilUs = 0;
  scheduledChunks = 0;
  droppedChunks = 0;
  /** Media time (us) of the earliest chunk that was actually scheduled since the last start()/reset(); -1 = none yet */
  firstScheduledUs = -1;
  lastError = '';
  /** Channel count of the last chunk mixed down to stereo here (0 = none: Web Audio folded it, or it was stereo) */
  downmixedFrom = 0;
  /** performance.now() of the last chunk placed on the timeline (0 = none yet): the renderer's stall watchdog reads it */
  lastScheduledAt = 0;
  /** Whether the context should be running (resume) or suspended (pause): see applyState */
  private wantRunning = false;
  private applying?: Promise<void>;
  /**
   * start() gave up waiting for the context to resume (autoplay policy, or just a slow device) and
   * the resume then went through after all: the renderer hands the clock back to the sink.
   */
  onLateResume?: () => void;

  /**
   * @param sampleRate the track's sample rate. The context is opened at that rate so the whole
   *   stream is resampled once, continuously, by the output device path. Opening it at the device
   *   rate (the default, usually 48 kHz) and feeding 44.1 kHz AudioBuffers made Web Audio resample
   *   every ~23 ms chunk on its own, and the seams between them crackled.
   */
  constructor(sampleRate?: number) {
    this.ctx = AudioSink.createContext(sampleRate);
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
  }

  private static createContext(sampleRate?: number): AudioContext {
    if (sampleRate && sampleRate >= 8000 && sampleRate <= 96000) {
      try {
        return new AudioContext({ sampleRate });
      } catch {
        /* rate not supported here; fall back to the device rate */
      }
    }
    return new AudioContext();
  }

  /**
   * The decoder's real output rate can differ from the configured one (HE-AAC doubles it). While
   * nothing has been scheduled yet the context is cheap to reopen at the right rate.
   */
  private matchContextRate(rate: number): void {
    if (this.started || this.scheduledChunks || !rate || rate === this.ctx.sampleRate) return;
    const old = this.ctx;
    const next = AudioSink.createContext(rate);
    if (next.sampleRate !== rate) {
      void next.close();
      return;
    }
    const volume = this.gain.gain.value;
    void old.close();
    this.ctx = next;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = volume;
    this.gain.connect(this.ctx.destination);
  }

  get running(): boolean {
    return this.started && this.ctx.state === 'running';
  }

  get contextState(): AudioContextState {
    return this.ctx.state;
  }

  setVolume(v: number): void {
    this.gain.gain.value = Math.max(0, Math.min(1, v));
  }

  /**
   * Starts the clock at mediaUs. Resolves false when the AudioContext could not be resumed within
   * the timeout (Chrome's autoplay policy keeps contexts created without a user gesture suspended).
   *
   * Chunks decoded before this call (held in `pending`) are kept and scheduled against the new
   * base: the renderer pre-decodes a few seconds of sound before the clock starts, and dropping
   * them here used to leave the first seconds of every video (and every seek) silent.
   */
  async start(mediaUs: number, resumeTimeoutMs = 400): Promise<boolean> {
    this.stopScheduled();
    this.baseMediaUs = mediaUs;
    this.wantRunning = true;
    if (this.ctx.state !== 'running') {
      const resuming = this.ctx.resume().then(() => true, () => false);
      const resumed = await Promise.race([resuming, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), resumeTimeoutMs))]);
      if (!resumed || (this.ctx.state as AudioContextState) !== 'running') {
        // a slow device gets there after the deadline: say so, instead of staying silent until a tap
        void resuming.then((ok) => {
          if (ok && !this.started && this.wantRunning && this.ctx.state === 'running') this.onLateResume?.();
        });
        return false;
      }
    }
    this.baseCtxTime = this.ctx.currentTime + 0.03;
    this.started = true;
    const p = this.pending;
    this.pending = [];
    for (const d of p) this.schedule(d);
    return true;
  }

  currentMediaUs(): number {
    if (!this.started) return this.baseMediaUs;
    return this.baseMediaUs + Math.max(0, this.ctx.currentTime - this.baseCtxTime) * 1e6 * this.rate;
  }

  /**
   * Changes the speed without losing the position: the clock is re-based at the current media
   * time, and every buffer that is playing or waiting is scheduled again at the new rate (from
   * the right offset for the one under the playhead).
   */
  setRate(rate: number): void {
    if (rate === this.rate) return;
    if (!this.started) {
      this.rate = rate;
      return;
    }
    const nowUs = this.currentMediaUs();
    this.forget();
    const queued = this.kept;
    this.stopScheduled();
    this.kept = queued;
    this.baseMediaUs = nowUs;
    this.baseCtxTime = this.ctx.currentTime + 0.02;
    this.rate = rate;
    for (const q of queued) this.place(q);
  }

  /**
   * The end of the sound (the decoder has given everything back): the last few hundredths of a
   * second a stretch still holds go on the timeline.
   */
  drain(): void {
    const run = this.run;
    if (!run || !this.started) return;
    this.run = undefined;
    this.emit(run, run.stretcher.drain());
  }

  async pause(): Promise<void> {
    this.wantRunning = false;
    await this.applyState();
  }

  async resume(): Promise<void> {
    this.wantRunning = true;
    await this.applyState();
  }

  /**
   * suspend() and resume() settle later than they are called, and `state` only changes when they
   * do: a resume() issued while a suspend() was still in flight used to see 'running', do nothing,
   * and leave the context suspended for good (the clock frozen, the sound gone). The wish is kept
   * and applied until the context agrees with it, whichever call came last.
   */
  private applyState(): Promise<void> {
    if (this.applying) return this.applying;
    const run = async () => {
      for (let i = 0; i < 4; i++) {
        const state = this.ctx.state as AudioContextState;
        if (state === 'closed') return;
        if (this.wantRunning && state === 'suspended') await this.ctx.resume().catch(() => undefined);
        else if (!this.wantRunning && state === 'running') await this.ctx.suspend().catch(() => undefined);
        else return;
      }
    };
    this.applying = run().finally(() => {
      this.applying = undefined;
      const state = this.ctx.state as AudioContextState;
      if ((this.wantRunning && state === 'suspended') || (!this.wantRunning && state === 'running')) void this.applyState();
    });
    return this.applying;
  }

  /** Queue decoded audio. Before start() the data is held; afterwards it is scheduled immediately. */
  enqueue(data: AudioData): void {
    this.matchContextRate(data.sampleRate);
    if (!this.started) {
      this.pending.push(data);
      if (this.pending.length > 400) this.pending.shift()?.close();
      return;
    }
    this.schedule(data);
  }

  private schedule(data: AudioData): void {
    try {
      const frames = data.numberOfFrames;
      const channels = data.numberOfChannels;
      const planes: Float32Array<ArrayBuffer>[] = [];
      for (let ch = 0; ch < channels; ch++) {
        const plane = new Float32Array(frames);
        data.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
        planes.push(plane);
      }
      // 7.1 and other layouts Web Audio would cut to their first two channels (no centre = no dialogue)
      const out = needsStereoDownmix(channels) ? mixToStereo(planes, frames) : planes;
      if (out !== planes) this.downmixedFrom = channels;
      const chunk: Chunk = { planes: out, frames, sampleRate: data.sampleRate, mediaUs: data.timestamp };
      this.forget();
      this.kept.push(chunk);
      this.place(chunk);
    } catch (e) {
      this.lastError = (e as Error).message;
      this.droppedChunks++;
      this.nextStartTime = -1;
    } finally {
      data.close();
    }
  }

  /** Chunks that have played out are no longer kept. */
  private forget(): void {
    const headUs = this.currentMediaUs();
    let n = 0;
    while (n < this.kept.length && this.kept[n].mediaUs + (this.kept[n].frames / this.kept[n].sampleRate) * 1e6 < headUs) n++;
    if (n) this.kept.splice(0, n);
  }

  /** One decoded chunk goes on the timeline: as it is at normal speed, through the stretcher otherwise. */
  private place(chunk: Chunk): void {
    if (this.rate === 1) {
      this.run = undefined;
      if (!chunk.buffer) {
        const buffer = this.ctx.createBuffer(chunk.planes!.length, chunk.frames, chunk.sampleRate);
        chunk.planes!.forEach((plane, ch) => buffer.copyToChannel(plane, ch));
        chunk.buffer = buffer;
        chunk.planes = undefined; // the buffer holds the samples from here on
      }
      this.scheduleBuffer(chunk.buffer, chunk.mediaUs);
      return;
    }
    const planes = chunk.planes ?? Array.from({ length: chunk.buffer!.numberOfChannels }, (_, ch) => chunk.buffer!.getChannelData(ch));
    const sr = chunk.sampleRate;
    let run = this.run;
    // A chunk that does not follow the one before (a seek, a dropped chunk, timestamps that moved)
    // starts a stretch of its own, placed at its own timestamp.
    if (run && (run.sampleRate !== sr || run.channels !== planes.length || Math.abs(chunk.mediaUs - (run.startUs + (run.inFrames / sr) * 1e6)) > CONTIGUOUS_TOLERANCE_S * 1e6)) run = undefined;
    let skip = 0;
    if (!run) {
      // what is already behind the clock is not stretched (the chunk under the playhead: from there on)
      const headUs = this.currentMediaUs();
      if (chunk.mediaUs < headUs) skip = Math.round(((headUs - chunk.mediaUs) / 1e6) * sr);
      if (skip >= chunk.frames) {
        this.run = undefined;
        this.droppedChunks++;
        return;
      }
      run = { stretcher: new TimeStretcher(sr, planes.length, this.rate), startUs: chunk.mediaUs, inFrames: skip, outUs: chunk.mediaUs + (skip / sr) * 1e6, sampleRate: sr, channels: planes.length };
      this.run = run;
    }
    run.inFrames += chunk.frames - skip;
    this.lastScheduledAt = performance.now();
    this.emit(run, run.stretcher.process(planes, chunk.frames - skip, skip));
  }

  /** What a stretcher has finished goes on the timeline, right after what it gave before. */
  private emit(run: StretchRun, out: StretchOutput): void {
    if (!out.frames) return;
    const buffer = this.ctx.createBuffer(run.channels, out.frames, run.sampleRate);
    for (let ch = 0; ch < run.channels; ch++) buffer.copyToChannel(out.planes[ch].subarray(0, out.frames), ch);
    this.scheduleBuffer(buffer, run.outUs);
    run.outUs += (out.frames / run.sampleRate) * 1e6 * run.stretcher.rate;
  }

  /**
   * Places one buffer on the context's timeline: the sound from media time `mediaUs` on, which at
   * the current rate lasts the buffer's own length there (a stretched buffer covers `rate` times
   * as much media time as it lasts).
   */
  private scheduleBuffer(buffer: AudioBuffer, mediaUs: number): void {
    const rate = this.rate;
    const nominal = this.baseCtxTime + (mediaUs - this.baseMediaUs) / 1e6 / rate;
    // Glue the chunk to the end of the previous one when the timestamps say they are adjacent:
    // starting each buffer at its own rounded timestamp left one-sample gaps/overlaps that click.
    const contiguous = this.nextStartTime >= 0 && Math.abs(nominal - this.nextStartTime) <= CONTIGUOUS_TOLERANCE_S;
    const when = contiguous ? this.nextStartTime : nominal;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gain);
    src.onended = () => this.sources.delete(src);
    // A chunk whose start is already behind the clock (or before context time 0, which start()
    // rejects) plays from the matching offset instead of being placed in the past.
    if (when < now) {
      const offset = now - when; // seconds into the buffer
      if (offset >= buffer.duration) {
        this.droppedChunks++;
        this.nextStartTime = -1;
        return;
      }
      src.start(now, offset);
    } else {
      src.start(when);
    }
    this.nextStartTime = when + buffer.duration;
    this.sources.add(src);
    this.scheduledChunks++;
    this.lastScheduledAt = performance.now();
    if (this.firstScheduledUs < 0 || mediaUs < this.firstScheduledUs) this.firstScheduledUs = mediaUs;
    const endUs = mediaUs + Math.round(buffer.duration * rate * 1e6);
    this.scheduledUntilUs = Math.max(this.scheduledUntilUs, endUs);
    this.playableUntilUs = Math.max(this.playableUntilUs, endUs);
  }

  /** Stop every buffer that is playing or scheduled; chunks still waiting in `pending` are kept. */
  private stopScheduled(): void {
    for (const s of this.sources) {
      try {
        s.onended = null;
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.sources.clear();
    this.kept = [];
    this.run = undefined;
    this.scheduledUntilUs = 0;
    this.playableUntilUs = 0;
    this.firstScheduledUs = -1;
    this.nextStartTime = -1;
  }

  /** Stop every scheduled buffer and discard undecoded-ahead chunks (seek / stop). */
  stopAll(): void {
    this.stopScheduled();
    for (const d of this.pending) d.close();
    this.pending = [];
  }

  reset(): void {
    this.stopAll();
    this.started = false;
  }

  destroy(): void {
    this.onLateResume = undefined;
    this.stopAll();
    void this.ctx.close();
  }
}
