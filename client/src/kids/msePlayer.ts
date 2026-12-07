/**
 * Plays a YouTube video in a plain <video> element (kids.html: TVs and iPads, where the system's
 * own decoder does the work).
 *
 * YouTube hands out picture and sound as two files, and a <video> element plays one address. Both
 * files are fragmented MP4 with an index (`sidx`) at their head, which is exactly what Media Source
 * Extensions take: this reads each file's head, appends its init part, and then feeds both
 * SourceBuffers the pieces around the playhead (BUFFER_AHEAD seconds of them), by HTTP Range
 * through the server's relay. A jump - the viewer's, or a skipped part - looks the piece up in the
 * index and goes on from there, without downloading what lies between.
 *
 * Kept in old syntax on purpose (no `?.`, no `??`): the browsers of TVs a few years old are several
 * Chrome versions behind, and this file is not transpiled below ES2020.
 */

export interface MseSource {
  videoUrl: string;
  /** e.g. avc1.64001F */
  videoCodec: string;
  audioUrl?: string;
}

interface Segment {
  /** Byte range in the file, end exclusive */
  from: number;
  to: number;
  /** Seconds */
  t0: number;
  t1: number;
}

interface Track {
  name: 'video' | 'audio';
  url: string;
  mime: string;
  sb: SourceBuffer | null;
  segs: Segment[];
  /** The next piece to append */
  next: number;
  busy: boolean;
  /** Bumped by every jump: an answer for an older position is dropped */
  gen: number;
  retries: number;
}

const BUFFER_AHEAD = 30;
const KEEP_BEHIND = 20;
const HEAD_BYTES = 128 * 1024;
const MAX_HEAD_BYTES = 4 * 1024 * 1024;
const PIECE_BYTES = 1536 * 1024;
const MAX_RETRIES = 4;

function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function u64(b: Uint8Array, o: number): number {
  return u32(b, o) * 4294967296 + u32(b, o + 4);
}

export interface ParsedHead {
  /** Bytes [0, initEnd) are the init part (ftyp + moov) */
  initEnd: number;
  segs: Segment[];
  /** More of the file's head is needed: ask for at least this many bytes */
  need?: number;
}

/**
 * The top of a fragmented MP4: where the init part ends, and the pieces the `sidx` index lists.
 * `need` is set when `head` is too short to hold the whole index.
 */
export function parseHead(head: Uint8Array): ParsedHead {
  let o = 0;
  while (o + 8 <= head.length) {
    let size = u32(head, o);
    const type = String.fromCharCode(head[o + 4], head[o + 5], head[o + 6], head[o + 7]);
    let hdr = 8;
    if (size === 1) {
      if (o + 16 > head.length) return { initEnd: 0, segs: [], need: o + 16 };
      size = u64(head, o + 8);
      hdr = 16;
    }
    if (size < hdr) throw new Error('not an MP4 file');
    if (type === 'sidx') {
      if (o + size > head.length) return { initEnd: o, segs: [], need: o + size };
      let p = o + hdr;
      const version = head[p];
      p += 4;
      p += 4; // reference_ID
      const timescale = u32(head, p);
      p += 4;
      let time: number;
      let first: number;
      if (version === 0) {
        time = u32(head, p);
        first = u32(head, p + 4);
        p += 8;
      } else {
        time = u64(head, p);
        first = u64(head, p + 8);
        p += 16;
      }
      p += 2;
      const count = (head[p] << 8) | head[p + 1];
      p += 2;
      const segs: Segment[] = [];
      let at = o + size + first;
      for (let i = 0; i < count; i++) {
        const ref = u32(head, p);
        const dur = u32(head, p + 4);
        p += 12;
        if (ref & 0x80000000) throw new Error('an index of indexes is not supported');
        const bytes = ref & 0x7fffffff;
        segs.push({ from: at, to: at + bytes, t0: time / timescale, t1: (time + dur) / timescale });
        at += bytes;
        time += dur;
      }
      return { initEnd: o, segs: segs };
    }
    if (type === 'moof' || type === 'mdat') break;
    o += size;
  }
  if (o + 8 > head.length && head.length < MAX_HEAD_BYTES) return { initEnd: 0, segs: [], need: Math.max(head.length * 2, o + 8) };
  throw new Error('this file has no index (not a fragmented MP4)');
}

/** The piece that holds second `t` (the last one for a time past the end). */
export function segmentAt(segs: Segment[], t: number): number {
  let lo = 0;
  let hi = segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].t1 <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function mediaSourceClass(): typeof MediaSource | undefined {
  const w = window as unknown as { ManagedMediaSource?: typeof MediaSource; MediaSource?: typeof MediaSource };
  return w.ManagedMediaSource || w.MediaSource;
}

/** Whether this browser can play the two-file videos at all. */
export function mseSupported(): boolean {
  return Boolean(mediaSourceClass());
}

export class MsePlayer {
  private ms: MediaSource | null = null;
  private tracks: Track[] = [];
  private timer = 0;
  private dead = false;
  private objectUrl = '';
  private ended = false;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly src: MseSource,
    private readonly onError: (message: string) => void,
  ) {}

  /** Opens both files and starts feeding the element. Resolves once the first pieces are on their way. */
  async start(): Promise<void> {
    const MS = mediaSourceClass();
    if (!MS) throw new Error('This browser cannot play these videos (no Media Source Extensions)');
    const videoMime = 'video/mp4; codecs="' + this.src.videoCodec + '"';
    const audioMime = 'audio/mp4; codecs="mp4a.40.2"';
    if (!MS.isTypeSupported(videoMime)) throw new Error('This device cannot play this video format (' + this.src.videoCodec + ')');
    this.tracks.push({ name: 'video', url: this.src.videoUrl, mime: videoMime, sb: null, segs: [], next: 0, busy: false, gen: 0, retries: 0 });
    if (this.src.audioUrl) this.tracks.push({ name: 'audio', url: this.src.audioUrl, mime: audioMime, sb: null, segs: [], next: 0, busy: false, gen: 0, retries: 0 });

    const ms = new MS();
    this.ms = ms;
    // Safari's ManagedMediaSource insists that AirPlay is off (or that another source is offered)
    (this.video as unknown as { disableRemotePlayback: boolean }).disableRemotePlayback = true;
    this.objectUrl = URL.createObjectURL(ms);
    const opened = new Promise<void>((resolve) => ms.addEventListener('sourceopen', () => resolve(), { once: true } as AddEventListenerOptions));
    this.video.src = this.objectUrl;
    // both heads while the element opens the source
    const heads = await Promise.all(this.tracks.map((t) => this.readHead(t)));
    await opened;
    if (this.dead) return;
    let duration = 0;
    for (let i = 0; i < this.tracks.length; i++) {
      const t = this.tracks[i];
      t.segs = heads[i].segs;
      if (!t.segs.length) throw new Error('The ' + t.name + ' file lists no pieces');
      duration = Math.max(duration, t.segs[t.segs.length - 1].t1);
      t.sb = ms.addSourceBuffer(t.mime);
      t.sb.addEventListener('updateend', () => this.pump());
    }
    try {
      ms.duration = duration;
    } catch (e) {
      /* some browsers refuse while a buffer updates: the pieces set it anyway */
    }
    for (let i = 0; i < this.tracks.length; i++) await this.append(this.tracks[i], heads[i].init);
    this.video.addEventListener('seeking', this.onSeeking);
    this.video.addEventListener('timeupdate', this.onTick);
    this.timer = window.setInterval(this.onTick, 500);
    this.pump();
  }

  /** Stops everything and lets go of the element's source. */
  destroy(): void {
    this.dead = true;
    window.clearInterval(this.timer);
    this.video.removeEventListener('seeking', this.onSeeking);
    this.video.removeEventListener('timeupdate', this.onTick);
    try {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
    } catch (e) {
      /* already gone */
    }
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
  }

  private onTick = (): void => {
    this.pump();
  };

  private onSeeking = (): void => {
    const p = this.video.currentTime;
    for (const t of this.tracks) {
      if (this.bufferedAhead(t, p) > 0) continue;
      // outside what is buffered: go on from the piece that holds the new position
      t.next = segmentAt(t.segs, p);
      t.gen++;
    }
    this.ended = false;
    this.pump();
  };

  private async fetchRange(url: string, from: number, to: number): Promise<Uint8Array> {
    const res = await fetch(url, { headers: { Range: 'bytes=' + from + '-' + (to - 1) }, credentials: 'same-origin' });
    if (res.status !== 206 && res.status !== 200) throw new Error('HTTP ' + res.status + ' fetching the video');
    const buf = new Uint8Array(await res.arrayBuffer());
    // a server that ignored the Range sent the file from its start
    return res.status === 200 && from > 0 ? buf.subarray(from, to) : buf;
  }

  private async readHead(t: Track): Promise<{ init: Uint8Array; segs: Segment[] }> {
    let size = HEAD_BYTES;
    for (;;) {
      const head = await this.fetchRange(t.url, 0, size);
      const parsed = parseHead(head);
      if (!parsed.need) return { init: head.subarray(0, parsed.initEnd), segs: parsed.segs };
      if (parsed.need > MAX_HEAD_BYTES || head.length < size) throw new Error('The ' + t.name + ' file has no usable index');
      size = Math.max(parsed.need, size * 2);
    }
  }

  /** Seconds buffered from `p` on (0 when `p` is not inside a buffered range). */
  private bufferedAhead(t: Track, p: number): number {
    const sb = t.sb;
    if (!sb) return 0;
    let b: TimeRanges;
    try {
      b = sb.buffered;
    } catch (e) {
      return 0;
    }
    for (let i = 0; i < b.length; i++) {
      // a quarter second of tolerance: pieces do not start exactly on the second the index names
      if (p >= b.start(i) - 0.25 && p < b.end(i)) return b.end(i) - p;
    }
    return 0;
  }

  private append(t: Track, data: Uint8Array): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const sb = t.sb;
      if (!sb || this.dead) return resolve();
      const done = (): void => {
        sb.removeEventListener('updateend', done);
        sb.removeEventListener('error', failed);
        resolve();
      };
      const failed = (): void => {
        sb.removeEventListener('updateend', done);
        sb.removeEventListener('error', failed);
        reject(new Error('the browser refused a piece of the ' + t.name));
      };
      sb.addEventListener('updateend', done);
      sb.addEventListener('error', failed);
      try {
        sb.appendBuffer(data as unknown as ArrayBuffer);
      } catch (e) {
        sb.removeEventListener('updateend', done);
        sb.removeEventListener('error', failed);
        reject(e);
      }
    });
  }

  private remove(t: Track, from: number, to: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const sb = t.sb;
      if (!sb || sb.updating || to <= from) return resolve();
      const done = (): void => {
        sb.removeEventListener('updateend', done);
        resolve();
      };
      sb.addEventListener('updateend', done);
      try {
        sb.remove(from, to);
      } catch (e) {
        sb.removeEventListener('updateend', done);
        resolve();
      }
    });
  }

  private pump(): void {
    if (this.dead || !this.ms) return;
    const p = this.video.currentTime;
    let allDone = true;
    for (const t of this.tracks) {
      if (t.next < t.segs.length) allDone = false;
      if (t.busy || !t.sb || t.sb.updating) {
        if (t.busy) allDone = false;
        continue;
      }
      if (t.next >= t.segs.length) continue;
      const ahead = this.bufferedAhead(t, p);
      // not buffered here, and the next piece is not the one for this position: a hole (after an eviction)
      if (ahead === 0 && (t.segs[t.next].t0 > p + 0.5 || (t.next > 0 && t.segs[t.next].t0 < p - BUFFER_AHEAD))) {
        t.next = segmentAt(t.segs, p);
        t.gen++;
      }
      if (ahead >= BUFFER_AHEAD) continue;
      void this.feed(t);
    }
    if (allDone && !this.ended && this.ms.readyState === 'open' && this.tracks.every((t) => !t.sb || !t.sb.updating)) {
      this.ended = true;
      try {
        this.ms.endOfStream();
      } catch (e) {
        /* a buffer started updating meanwhile: the next pump ends it */
        this.ended = false;
      }
    }
  }

  /** Fetches and appends the next pieces of a track (as many as fit in PIECE_BYTES, one at least). */
  private async feed(t: Track): Promise<void> {
    t.busy = true;
    const gen = t.gen;
    const first = t.next;
    let last = first;
    while (last + 1 < t.segs.length && t.segs[last + 1].to - t.segs[first].from <= PIECE_BYTES) last++;
    try {
      const data = await this.fetchRange(t.url, t.segs[first].from, t.segs[last].to);
      if (this.dead) return;
      if (gen === t.gen) {
        try {
          await this.append(t, data);
        } catch (e) {
          if ((e as { name?: string }).name !== 'QuotaExceededError') throw e;
          // the buffer is full: let go of what is behind the playhead, and take this piece next time
          await this.remove(t, 0, Math.max(0, this.video.currentTime - 5));
          return;
        }
        if (gen === t.gen) t.next = last + 1;
        t.retries = 0;
        const sb = t.sb;
        const p = this.video.currentTime;
        if (sb && sb.buffered.length && sb.buffered.start(0) < p - KEEP_BEHIND * 2) await this.remove(t, 0, p - KEEP_BEHIND);
      }
    } catch (e) {
      if (this.dead) return;
      t.retries++;
      if (t.retries > MAX_RETRIES) {
        this.dead = true;
        this.onError((e as Error).message || 'The video could not be loaded');
        return;
      }
      await new Promise((r) => setTimeout(r, 600 * t.retries));
    } finally {
      t.busy = false;
      if (!this.dead) this.pump();
    }
  }
}
