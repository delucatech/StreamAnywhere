/**
 * Speed without the chipmunk: plays sound faster or slower at its own pitch.
 *
 * Web Audio can only play a buffer faster by resampling it, which raises the pitch with the speed.
 * This is WSOLA (waveform-similarity overlap-add), the method browsers use themselves for a
 * <video> played at another rate (so a sped-up video sounds here like it does on YouTube or
 * TikTok): the output is built from 20 ms pieces of the input laid half over each other. For each
 * piece the input is read `rate` times further on than the output has advanced, but the exact
 * place is chosen, within 15 ms either way, where the waveform best matches what would have come
 * next after the previous piece. The pieces then join in phase, so no pitch change and no rattle.
 *
 * Streaming: process() takes the decoded chunks as they come and gives back what is finished
 * (about 35 ms of the input stays inside until more arrives, or drain()).
 * Output frame `o` carries the sound of input frame `o * rate`, give or take the search range.
 */

const WINDOW_MS = 20;
const SEARCH_MS = 30;
/** The piece taken last time is not taken again (matters when slowing down): this long around it, in ms */
const EXCLUDE_MS = 3.4;

export interface StretchOutput {
  /** One array per channel, valid up to `frames`; reused by the next call (copy before it) */
  planes: Float32Array<ArrayBuffer>[];
  frames: number;
}

export class TimeStretcher {
  readonly rate: number;
  readonly channels: number;
  /** Piece length in frames (even) and half of it: each step finishes `hop` frames of output */
  private readonly win: number;
  private readonly hop: number;
  /** How many start positions are compared for each piece */
  private readonly cand: number;
  /** The coarse comparison runs on the mono mix averaged over this many frames */
  private readonly dec: number;
  private readonly exclude: number;
  private readonly olaWin: Float32Array;
  private readonly transWin: Float32Array;

  /** The input not yet done with, one array per channel plus the mono mix; store[0] is input frame `base` */
  private input: Float32Array[];
  private mono: Float32Array;
  private cap: number;
  private len: number;
  private base: number;
  /** Output frames finished so far */
  private outTime = 0;
  /** Input frame where the natural continuation of the last piece starts */
  private targetIdx = 0;
  private first = true;
  private done = false;
  /** Real input frames taken so far (drain() works the expected output length out of it) */
  private fed = 0;

  /** The second half of the last piece, waiting for the next one to be laid over it */
  private tail: Float32Array[];
  private block: Float32Array[];
  private decTarget: Float32Array;
  private decSearch: Float32Array;
  private out: Float32Array<ArrayBuffer>[];
  private outCap = 0;

  constructor(sampleRate: number, channels: number, rate: number) {
    this.rate = rate;
    this.channels = channels;
    this.hop = Math.max(8, Math.round((sampleRate * WINDOW_MS) / 2000));
    this.win = this.hop * 2;
    this.cand = Math.max(16, Math.round((sampleRate * SEARCH_MS) / 2000) * 2);
    this.dec = Math.max(1, Math.round(sampleRate / 12000));
    this.exclude = Math.round((sampleRate * EXCLUDE_MS) / 2000);
    // periodic Hann windows: a piece's rise and the fall of the one before it add up to 1
    this.olaWin = new Float32Array(this.win);
    for (let n = 0; n < this.win; n++) this.olaWin[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / this.win));
    this.transWin = new Float32Array(this.win * 2);
    for (let n = 0; n < this.win * 2; n++) this.transWin[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (this.win * 2)));

    // silence in front, so the first search range (which reaches back before the start) is all there
    const pad = this.cand >> 1;
    this.base = -pad;
    this.len = pad;
    this.cap = pad + this.cand + this.win * 4 + 8192;
    this.input = [];
    for (let c = 0; c < channels; c++) this.input.push(new Float32Array(this.cap));
    this.mono = new Float32Array(this.cap);
    this.tail = [];
    this.block = [];
    this.out = [];
    for (let c = 0; c < channels; c++) {
      this.tail.push(new Float32Array(this.hop));
      this.block.push(new Float32Array(this.win));
      this.out.push(new Float32Array(0));
    }
    this.decTarget = new Float32Array(Math.floor(this.win / this.dec));
    this.decSearch = new Float32Array(Math.floor((this.cand + this.win) / this.dec) + 1);
  }

  /** Takes `frames` frames of each plane from `offset` on; returns the output that is finished with them. */
  process(planes: Float32Array[], frames: number, offset = 0): StretchOutput {
    if (this.done || frames <= 0) return { planes: this.out, frames: 0 };
    this.append(planes, frames, offset);
    this.fed += frames;
    return this.run();
  }

  /**
   * The end of the sound: what is still inside comes out (the input is followed by silence), cut
   * to the length the whole input comes to at this rate. The stretcher takes nothing after it.
   */
  drain(): StretchOutput {
    if (this.done) return { planes: this.out, frames: 0 };
    this.append(undefined, this.cand + this.win * 2, 0);
    const r = this.run();
    this.done = true;
    const before = this.outTime - r.frames;
    const want = Math.ceil(this.fed / this.rate);
    return { planes: r.planes, frames: Math.max(0, Math.min(r.frames, want - before)) };
  }

  private append(planes: Float32Array[] | undefined, frames: number, offset: number): void {
    if (this.len + frames > this.cap) {
      const cap = Math.max(this.cap * 2, this.len + frames + 4096);
      this.input = this.input.map((old) => {
        const next = new Float32Array(cap);
        next.set(old.subarray(0, this.len));
        return next;
      });
      const mono = new Float32Array(cap);
      mono.set(this.mono.subarray(0, this.len));
      this.mono = mono;
      this.cap = cap;
    }
    const at = this.len;
    const mono = this.mono;
    if (!planes) {
      for (let c = 0; c < this.channels; c++) this.input[c].fill(0, at, at + frames);
      mono.fill(0, at, at + frames);
    } else {
      mono.fill(0, at, at + frames);
      for (let c = 0; c < this.channels; c++) {
        const src = planes[Math.min(c, planes.length - 1)];
        const dst = this.input[c];
        for (let n = 0; n < frames; n++) {
          const v = src[offset + n];
          dst[at + n] = v;
          mono[at + n] += v;
        }
      }
    }
    this.len += frames;
  }

  private searchStart(): number {
    return Math.round(this.outTime * this.rate) - (this.cand >> 1);
  }

  private run(): StretchOutput {
    const { hop, win, cand } = this;
    const end = this.base + this.len;
    // the most steps the input can allow: each one reads hop * rate frames further on
    const room = end - (this.searchStart() + cand + win - 1);
    const maxSteps = room < 0 ? 0 : Math.floor(room / (hop * this.rate)) + 2;
    if (maxSteps * hop > this.outCap) {
      this.outCap = maxSteps * hop + hop * 8;
      for (let c = 0; c < this.channels; c++) this.out[c] = new Float32Array(this.outCap);
    }
    let produced = 0;
    while (produced + hop <= this.outCap) {
      const s = this.searchStart();
      if (s + cand + win - 1 > end || this.targetIdx + win > end) break;
      this.step(s, produced);
      produced += hop;
    }
    // what no later step can reach goes
    const keepFrom = Math.min(this.targetIdx, this.searchStart());
    const drop = Math.min(this.len, Math.max(0, keepFrom - this.base));
    if (drop > 0) {
      for (let c = 0; c < this.channels; c++) this.input[c].copyWithin(0, drop, this.len);
      this.mono.copyWithin(0, drop, this.len);
      this.len -= drop;
      this.base += drop;
    }
    return { planes: this.out, frames: produced };
  }

  /** One piece: chosen, blended, laid over the tail of the one before; `hop` output frames written at `outAt`. */
  private step(searchIdx: number, outAt: number): void {
    const { hop, win, channels } = this;
    const rel = this.targetIdx - searchIdx;
    let optimal: number;
    if (rel >= 0 && rel < this.cand) {
      // what comes next anyway is within reach (a rate near 1): nothing to join
      optimal = this.targetIdx;
      const at = optimal - this.base;
      for (let c = 0; c < channels; c++) this.block[c].set(this.input[c].subarray(at, at + win));
    } else {
      optimal = searchIdx + this.bestOffset(searchIdx);
      // From the natural continuation (which joins the output seamlessly) over to the piece found
      // (the most like it, further on): the join is spread over the whole piece.
      const at = optimal - this.base;
      const tg = this.targetIdx - this.base;
      const tw = this.transWin;
      for (let c = 0; c < channels; c++) {
        const src = this.input[c];
        const blk = this.block[c];
        for (let n = 0; n < win; n++) blk[n] = src[at + n] * tw[n] + src[tg + n] * tw[win + n];
      }
    }
    const w = this.olaWin;
    for (let c = 0; c < channels; c++) {
      const blk = this.block[c];
      const tail = this.tail[c];
      const out = this.out[c];
      if (this.first) for (let n = 0; n < hop; n++) out[outAt + n] = blk[n];
      else for (let n = 0; n < hop; n++) out[outAt + n] = tail[n] * w[hop + n] + blk[n] * w[n];
      tail.set(blk.subarray(hop, win));
    }
    this.first = false;
    this.targetIdx = optimal + hop;
    this.outTime += hop;
  }

  /**
   * Where in the search range (0 = its start) the piece most like the natural continuation starts:
   * normalised correlation of the mono mix, first coarsely (averaged over `dec` frames, every
   * `dec`-th position), then frame by frame around the best.
   */
  private bestOffset(searchIdx: number): number {
    const { win, cand, dec, mono } = this;
    const t0 = this.targetIdx - this.base;
    const s0 = searchIdx - this.base;
    // the piece taken last time, relative to this search range
    const last = this.targetIdx - this.hop - searchIdx;
    const exLo = last - this.exclude;
    const exHi = last + this.exclude;

    const nd = this.decTarget.length;
    const candD = Math.floor((cand - 1) / dec) + 1;
    const td = this.decTarget;
    const sd = this.decSearch;
    for (let m = 0; m < nd; m++) {
      let v = 0;
      for (let k = 0, p = t0 + m * dec; k < dec; k++) v += mono[p + k];
      td[m] = v;
    }
    const sdLen = candD - 1 + nd;
    for (let m = 0; m < sdLen; m++) {
      let v = 0;
      for (let k = 0, p = s0 + m * dec; k < dec; k++) v += mono[p + k];
      sd[m] = v;
    }
    let eT = 0;
    for (let m = 0; m < nd; m++) eT += td[m] * td[m];
    let eS = 0;
    for (let m = 0; m < nd; m++) eS += sd[m] * sd[m];

    // the middle of the range is where the sound belongs: it wins when nothing is better (silence)
    const mid = cand >> 1;
    let bestJ = -1;
    let best = -Infinity;
    for (let j = 0; j < candD; j++) {
      const i = j * dec;
      if (i < exLo || i > exHi) {
        let dot = 0;
        for (let m = 0; m < nd; m++) dot += td[m] * sd[j + m];
        const sim = dot / Math.sqrt(eT * eS + 1e-12);
        if (sim > best || (sim === best && Math.abs(i - mid) < Math.abs(bestJ * dec - mid))) {
          best = sim;
          bestJ = j;
        }
      }
      eS += sd[j + nd] * sd[j + nd] - sd[j] * sd[j];
      if (eS < 0) eS = 0;
    }
    if (bestJ < 0) return mid;
    if (dec === 1) return bestJ;

    const lo = Math.max(0, bestJ * dec - dec);
    const hi = Math.min(cand - 1, bestJ * dec + dec);
    let eTf = 0;
    for (let n = 0; n < win; n++) eTf += mono[t0 + n] * mono[t0 + n];
    let bestI = bestJ * dec;
    let bestF = -Infinity;
    for (let i = lo; i <= hi; i++) {
      if (i >= exLo && i <= exHi) continue;
      let dot = 0;
      let e = 0;
      for (let n = 0, p = s0 + i; n < win; n++) {
        const v = mono[p + n];
        dot += mono[t0 + n] * v;
        e += v * v;
      }
      const sim = dot / Math.sqrt(eTf * e + 1e-12);
      if (sim > bestF || (sim === bestF && Math.abs(i - mid) < Math.abs(bestI - mid))) {
        bestF = sim;
        bestI = i;
      }
    }
    return bestI;
  }
}
