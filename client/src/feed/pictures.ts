/**
 * Pictures that come from the platforms' CDNs (video covers) and must not stay empty because one
 * request went wrong. Before this, a cover that failed once left its row in the Up next list
 * without a picture for good (the car on a mobile connection; a cover address that had expired).
 *
 *  - A load that fails is tried again: after 1.5 s, 5 s and 15 s. A picture with more than one
 *    address (`urls[1…]`: other places the same picture may be had from) asks them one after
 *    another, at once, before each wait. While the device says it is offline no try is used up;
 *    everything is asked for again the moment it is back.
 *  - A load that neither finishes nor fails (a connection that hangs) is started again after
 *    STALL_MS, then after twice that; the third one is left alone - a slow download must not be
 *    thrown away for ever. A lazy picture is only asked for once it is near the screen, and only
 *    the caller knows when that is: it says so with `pictureInView` (which also makes the picture
 *    load now, whatever the browser's own lazy loading decided).
 *  - Then the picture is "gone" and the caller shows something else (the video's own frame). A
 *    gone picture starts a new round by itself after 20 s, then 1, 2 and 4 minutes: five rounds
 *    in all - an address that is dead for good is not asked for as long as the page is open. The
 *    caller may ask for a round sooner (`retryPicture`: the video comes up); a connection that
 *    comes back starts one whatever the count, and so does a fresh address (`watchPicture` again).
 *
 * The <img> is never shown broken: it carries the class `shown` only while it holds a loaded picture
 * (the style sheets keep it transparent without it).
 */

export type PictureState = 'loading' | 'shown' | 'gone';

export interface PictureEvents {
  onShown?(): void;
  /** Every address failed every try (called once per round) */
  onGone?(): void;
}

/** The waits before the second, third and fourth try */
const RETRY_AFTER_MS = [1500, 5000, 15_000];
/** A load without an answer for this long is started again (twice this the second time) */
const STALL_MS = 20_000;
const STALL_RESTARTS = 2;
/** While the device says it is offline a failed picture is asked for this often */
const OFFLINE_RETRY_MS = 15_000;
/** A caller's wish for a new round is not granted sooner than this after the last one */
const ROUND_GAP_MS = 10_000;
/** The pauses before the second, third, … round a gone picture starts by itself */
const ROUND_PAUSE_MS = [20_000, 60_000, 120_000, 240_000];
const MAX_ROUNDS = ROUND_PAUSE_MS.length + 1;

interface Watch {
  urls: string[];
  /** Which address is being tried */
  at: number;
  /** Times every address has failed in this round */
  fails: number;
  stalls: number;
  /** Rounds started for these addresses */
  rounds: number;
  state: PictureState;
  retryTimer: number;
  stallTimer: number;
  /** Runs while the picture is gone: starts the next round */
  roundTimer: number;
  /** When the last round ended without a picture */
  goneAt: number;
  ev: PictureEvents;
}

const watches = new WeakMap<HTMLImageElement, Watch>();
/** The pictures without a picture yet (loading or gone): what a returning connection starts again */
const waiting = new Set<HTMLImageElement>();

const offline = (): boolean => typeof navigator !== 'undefined' && navigator.onLine === false;

function clearTimers(w: Watch): void {
  clearTimeout(w.retryTimer);
  clearTimeout(w.stallTimer);
  clearTimeout(w.roundTimer);
  w.retryTimer = 0;
  w.stallTimer = 0;
  w.roundTimer = 0;
}

function armStall(img: HTMLImageElement, w: Watch): void {
  if (w.stallTimer || w.stalls >= STALL_RESTARTS) return;
  w.stallTimer = window.setTimeout(() => {
    w.stallTimer = 0;
    if (w.state !== 'loading' || w.retryTimer || img.complete) return;
    w.stalls++;
    request(img, w);
  }, STALL_MS * (w.stalls + 1));
}

/** Asks for the current address (again): setting `src`, even to the same value, starts a new load. */
function request(img: HTMLImageElement, w: Watch): void {
  clearTimers(w);
  w.state = 'loading';
  img.classList.remove('shown');
  img.src = w.urls[w.at];
  if (img.loading !== 'lazy') armStall(img, w);
}

function failed(img: HTMLImageElement, w: Watch): void {
  clearTimers(w);
  img.classList.remove('shown');
  if (!img.isConnected) {
    // the row left the page while its picture was being loaded: nobody is waiting for it
    waiting.delete(img);
    return;
  }
  const again = (ms: number): void => {
    w.retryTimer = window.setTimeout(() => {
      w.retryTimer = 0;
      if (img.isConnected) request(img, w);
      else waiting.delete(img);
    }, ms);
  };
  // Not the picture's fault: no try is used up. The `online` listener asks again at once; the slow
  // timer is for a browser that says "offline" and never takes it back.
  if (offline()) return again(OFFLINE_RETRY_MS);
  // the other places the picture may be had from, at once (the first one may be missing for good)
  if (w.at + 1 < w.urls.length) {
    w.at++;
    request(img, w);
    return;
  }
  w.at = 0;
  const wait = RETRY_AFTER_MS[w.fails];
  w.fails++;
  if (wait !== undefined) return again(wait);
  w.state = 'gone';
  w.goneAt = Date.now();
  img.removeAttribute('src'); // an empty box, never a broken-image mark
  const pause = ROUND_PAUSE_MS[w.rounds - 1];
  if (pause !== undefined) {
    w.roundTimer = window.setTimeout(() => {
      w.roundTimer = 0;
      if (img.isConnected) retryPicture(img, true);
      else waiting.delete(img);
    }, pause);
  }
  w.ev.onGone?.();
}

function onLoad(this: HTMLImageElement): void {
  const w = watches.get(this);
  if (!w || !this.getAttribute('src')) return;
  if (this.naturalWidth === 0) return failed(this, w);
  clearTimers(w);
  w.state = 'shown';
  waiting.delete(this);
  this.classList.add('shown');
  w.ev.onShown?.();
}
function onError(this: HTMLImageElement): void {
  const w = watches.get(this);
  // (removing `src` after the last try fires no error; one that arrives late is not a new failure)
  if (w && w.state === 'loading' && !w.retryTimer) failed(this, w);
}

/**
 * Loads `urls[0]` into `img` and keeps at it as described above; the further addresses are other
 * places the same picture may be had from. Called again for the same <img>, it starts over with the
 * new addresses.
 */
export function watchPicture(img: HTMLImageElement, urls: string[], ev: PictureEvents = {}): void {
  let w = watches.get(img);
  if (!w) {
    img.addEventListener('load', onLoad);
    img.addEventListener('error', onError);
    w = { urls: [], at: 0, fails: 0, stalls: 0, rounds: 0, state: 'loading', retryTimer: 0, stallTimer: 0, roundTimer: 0, goneAt: 0, ev };
    watches.set(img, w);
  }
  w.urls = [...new Set(urls.filter(Boolean))];
  w.ev = ev;
  w.at = 0;
  w.fails = 0;
  w.stalls = 0;
  w.rounds = 1;
  if (!w.urls.length) {
    clearTimers(w);
    w.state = 'gone';
    w.goneAt = 0; // nothing was tried: a first address may come at any time
    img.classList.remove('shown');
    img.removeAttribute('src');
    return;
  }
  waiting.add(img);
  request(img, w);
}

export function pictureState(img: HTMLImageElement): PictureState | undefined {
  return watches.get(img)?.state;
}

/** The addresses the picture is loaded from (first choice first). */
export function pictureUrls(img: HTMLImageElement): string[] {
  return watches.get(img)?.urls ?? [];
}

/**
 * A new round for a picture that was given up (nothing happens to one that is shown or still being
 * tried; nor, unless `now`, within ROUND_GAP_MS of the last round or after MAX_ROUNDS). True when
 * a round was started.
 */
export function retryPicture(img: HTMLImageElement, now = false): boolean {
  const w = watches.get(img);
  if (!w || w.state !== 'gone' || !w.urls.length) return false;
  if (!now && (w.rounds >= MAX_ROUNDS || Date.now() - w.goneAt < ROUND_GAP_MS)) return false;
  w.rounds++;
  w.at = 0;
  w.fails = 0;
  w.stalls = 0;
  waiting.add(img);
  request(img, w);
  return true;
}

/**
 * The picture is on screen (or about to be): a lazy one is asked for now, and from here on a load
 * without an answer counts as stalled.
 */
export function pictureInView(img: HTMLImageElement): void {
  const w = watches.get(img);
  if (!w || w.state !== 'loading' || w.retryTimer) return;
  if (img.loading === 'lazy') img.loading = 'eager';
  if (!img.complete) armStall(img, w);
}

// The connection is back: everything that failed meanwhile is asked for again, at once.
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    for (const img of [...waiting]) {
      const w = watches.get(img);
      if (!w || !img.isConnected) {
        waiting.delete(img);
        continue;
      }
      if (w.state === 'gone') retryPicture(img, true);
      else if (w.state === 'loading' && (w.retryTimer || !img.getAttribute('src') || (img.complete && img.naturalWidth === 0))) request(img, w);
    }
  });
}
