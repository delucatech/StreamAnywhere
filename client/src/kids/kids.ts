/**
 * Kids mode (kids.html): rows of the videos a parent's rules allow, for a TV or an iPad.
 *
 *  - Everything works with a remote's arrow keys, OK and Back (Samsung's key codes included), and
 *    with touch or a mouse. Focus is the real DOM focus on the tiles and buttons.
 *  - A video plays in a plain <video> element (msePlayer.ts); parts the screening marked are
 *    jumped over, and shown as dark stretches on the time line. The controls are laid out like
 *    Apple TV's player (kids.html); "Block channel" there takes a channel off this screen.
 *  - Every wait shows: a ring over the video while it loads, a spinner on the pressed button, and
 *    one line that says what is being waited for.
 *  - The page asks the server for everything (/api/kids/...): which videos exist, whether one may
 *    be played, and its files. Nothing is decided here.
 *
 * Kept in old syntax on purpose (no `?.`, no `??`), like msePlayer.ts: TV browsers are old.
 */
import type { KidsBlockChannelResponse, KidsHomeResponse, KidsMeResponse, KidsPlayResponse, KidsRow, KidsSkip, KidsVideo } from '../../../shared/kids';
import type { MediaFormat } from '../../../shared/types';
import { MsePlayer, mseSupported } from './msePlayer';
import './kids.css';

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const rowsEl = el<HTMLElement>('rows');
const noticeEl = el<HTMLElement>('notice');
const statusEl = el<HTMLElement>('status');
const playerEl = el<HTMLElement>('player');
const videoEl = el<HTMLVideoElement>('video');
const barEl = el<HTMLElement>('bar');
const barTitle = el<HTMLElement>('barTitle');
const barBy = el<HTMLElement>('barBy');
const progressEl = el<HTMLElement>('progress');
const progressFill = el<HTMLElement>('progressFill');
const skipMarks = el<HTMLElement>('skipMarks');
const timeEl = el<HTMLElement>('time');
const timeLeftEl = el<HTMLElement>('timeLeft');
const toastEl = el<HTMLElement>('toast');
const playBtn = el<HTMLButtonElement>('playBtn');
const blockBtn = el<HTMLButtonElement>('blockBtn');
const blockSheet = el<HTMLElement>('blockSheet');
const blockYes = el<HTMLButtonElement>('blockYes');
const blockNo = el<HTMLButtonElement>('blockNo');
const searchBtn = el<HTMLButtonElement>('searchBtn');
const searchForm = el<HTMLFormElement>('searchForm');
const searchInput = el<HTMLInputElement>('searchInput');

// ---------------------------------------------------------------- the server

class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    // signed out (a new kids password, or a cookie that ran out): back to the sign-in
    location.href = '/login?next=' + encodeURIComponent('/kids.html');
    throw new ApiError('Signed out', 401);
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch (e) {
    /* no JSON body */
  }
  if (!res.ok) {
    const msg = data && typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : 'The server answered ' + res.status;
    throw new ApiError(msg, res.status);
  }
  return data as T;
}

// ---------------------------------------------------------------- the status line

let statusTimer = 0;
let statusHide = 0;
/** While this time has not come, the rows' own news ("3 videos are being checked") leaves the line alone */
let statusHeldUntil = 0;
/**
 * One quiet line at the bottom; with `since` it counts the seconds of a wait and has a spinner
 * beside it. `ms`: a result that leaves by itself after that long.
 */
function setStatus(text: string, since?: number, ms?: number): void {
  window.clearInterval(statusTimer);
  window.clearTimeout(statusHide);
  statusHeldUntil = ms ? Date.now() + ms : 0;
  statusEl.classList.toggle('wait', !!since && !!text);
  if (!text) {
    statusEl.classList.add('hidden');
    return;
  }
  const show = (): void => {
    statusEl.textContent = since ? text + ' (' + Math.round((Date.now() - since) / 1000) + ' s)' : text;
  };
  show();
  statusEl.classList.remove('hidden');
  if (since) statusTimer = window.setInterval(show, 1000);
  if (ms) {
    statusHide = window.setTimeout(function () {
      statusEl.classList.add('hidden');
    }, ms);
  }
}

/** The ring over the video: on while it is being fetched or has run out of what it loaded. */
function setLoading(on: boolean): void {
  playerEl.classList.toggle('loading', on);
}

// A remote or a keyboard shows where the focus is (body.keys); a finger or a mouse does not need it.
document.addEventListener(
  'keydown',
  function () {
    document.body.classList.add('keys');
  },
  true,
);
function noKeys(): void {
  document.body.classList.remove('keys');
}
document.addEventListener('mousedown', noKeys, true);
document.addEventListener('touchstart', noKeys, true);

// ---------------------------------------------------------------- the rows

let rows: KidsRow[] = [];
let rowsKey = '';
let searchRow: KidsRow | null = null;
let role: 'kid' | 'parent' = 'kid';

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60);
  const two = ss.length < 2 ? '0' + ss : ss;
  if (!h) return m + ':' + two;
  return h + ':' + (m < 10 ? '0' + m : String(m)) + ':' + two;
}

function tile(v: KidsVideo, rowIndex: number): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'kids-tile';
  b.setAttribute('data-id', v.id);
  b.setAttribute('data-row', String(rowIndex));
  const thumb = document.createElement('span');
  thumb.className = 'kids-thumb';
  if (v.cover) {
    const img = document.createElement('img');
    img.alt = '';
    img.setAttribute('loading', 'lazy');
    img.src = v.cover;
    thumb.appendChild(img);
  }
  if (v.duration) {
    const len = document.createElement('span');
    len.className = 'kids-len';
    len.textContent = clock(v.duration);
    thumb.appendChild(len);
  }
  const title = document.createElement('span');
  title.className = 'kids-tile-title';
  title.textContent = v.title;
  b.appendChild(thumb);
  b.appendChild(title);
  if (v.channel) {
    const by = document.createElement('span');
    by.className = 'kids-tile-by';
    by.textContent = v.channel;
    b.appendChild(by);
  }
  b.addEventListener('click', function () {
    void play(v, rowIndex);
  });
  return b;
}

function allRows(): KidsRow[] {
  return searchRow ? [searchRow].concat(rows) : rows;
}

function render(): void {
  // keep the focus on the same video of the same row across a redraw
  const active = document.activeElement as HTMLElement | null;
  const focusId = active && active.classList.contains('kids-tile') ? active.getAttribute('data-id') : null;
  const focusRow = active ? active.getAttribute('data-row') : null;
  const scrolls: { [title: string]: number } = {};
  const strips = rowsEl.querySelectorAll('.kids-strip');
  for (let i = 0; i < strips.length; i++) scrolls[strips[i].getAttribute('data-title') || ''] = (strips[i] as HTMLElement).scrollLeft;

  rowsEl.textContent = '';
  const list = allRows();
  for (let r = 0; r < list.length; r++) {
    const section = document.createElement('section');
    section.className = 'kids-row';
    const h = document.createElement('h2');
    h.textContent = list[r].title;
    const strip = document.createElement('div');
    strip.className = 'kids-strip';
    strip.setAttribute('data-title', list[r].title);
    for (let i = 0; i < list[r].items.length; i++) strip.appendChild(tile(list[r].items[i], r));
    section.appendChild(h);
    section.appendChild(strip);
    rowsEl.appendChild(section);
    if (scrolls[list[r].title]) strip.scrollLeft = scrolls[list[r].title];
  }
  if (focusId) {
    const again = rowsEl.querySelector('.kids-tile[data-row="' + focusRow + '"][data-id="' + focusId + '"]') || rowsEl.querySelector('.kids-tile[data-id="' + focusId + '"]');
    if (again) (again as HTMLElement).focus();
  } else if (playerEl.classList.contains('hidden') && (!active || active === document.body)) focusFirst();
}

function focusFirst(): void {
  const first = rowsEl.querySelector('.kids-tile') as HTMLElement | null;
  if (first) first.focus();
}

let pollTimer = 0;
let polls = 0;

async function loadHome(): Promise<void> {
  window.clearTimeout(pollTimer);
  let home: KidsHomeResponse;
  try {
    home = await call<KidsHomeResponse>('GET', '/api/kids/home');
  } catch (e) {
    if ((e as ApiError).status !== 401) {
      setStatus('The videos could not be loaded: ' + (e as Error).message + '. Trying again…');
      pollTimer = window.setTimeout(loadHome, 8000);
    }
    return;
  }
  const key = JSON.stringify(home.rows);
  rows = home.rows;
  searchBtn.classList.toggle('hidden', !home.allowSearch);
  if (key !== rowsKey) {
    rowsKey = key;
    render();
  }
  const empty = !allRows().length;
  noticeEl.classList.toggle('hidden', !(empty && home.notice));
  noticeEl.textContent = home.notice || '';
  // what is still on its way, in one line; asked again soon while something is
  const coming: string[] = [];
  if (home.loading) coming.push('loading ' + home.loading + ' more list' + (home.loading > 1 ? 's' : ''));
  if (home.waiting) coming.push(home.waiting + ' video' + (home.waiting > 1 ? 's are' : ' is') + ' being checked');
  if (playerEl.classList.contains('hidden') && Date.now() >= statusHeldUntil) setStatus(coming.length ? coming.join(' · ') : '');
  polls++;
  const soon = home.loading > 0 || (home.waiting > 0 && polls < 60);
  pollTimer = window.setTimeout(loadHome, soon ? 5000 : 120000);
}

// ---------------------------------------------------------------- the player

interface Playing {
  video: KidsVideo;
  rowIndex: number;
  skips: KidsSkip[];
  mse: MsePlayer | null;
  startedAt: number;
  reported: number;
}

let playing: Playing | null = null;
/** The video the player is open for, from the moment its tile is pressed (`playing` is set once its files are known) */
let current: KidsVideo | null = null;
let playToken = 0;
let barTimer = 0;
let toastTimer = 0;
let skipTimer = 0;

/** The largest H.264 file the relay offers, with its sound file. */
function pickFormat(formats: MediaFormat[]): MediaFormat | undefined {
  let best: MediaFormat | undefined;
  for (let i = 0; i < formats.length; i++) {
    const f = formats[i];
    if (f.codec !== 'h264' || !f.proxyUrl) continue;
    if (!best || (f.height || 0) > (best.height || 0)) best = f;
  }
  return best;
}

function toast(text: string): void {
  window.clearTimeout(toastTimer);
  toastEl.textContent = text;
  toastEl.classList.remove('hidden');
  toastTimer = window.setTimeout(function () {
    toastEl.classList.add('hidden');
  }, 2500);
}

function showBar(): void {
  barEl.classList.remove('away');
  window.clearTimeout(barTimer);
  barTimer = window.setTimeout(function () {
    if (!videoEl.paused) barEl.classList.add('away');
  }, 4500);
}

function drawSkips(skips: KidsSkip[], duration: number): void {
  skipMarks.textContent = '';
  if (!duration) return;
  for (let i = 0; i < skips.length; i++) {
    const b = document.createElement('b');
    b.style.left = (skips[i].start / duration) * 100 + '%';
    b.style.width = ((skips[i].end - skips[i].start) / duration) * 100 + '%';
    skipMarks.appendChild(b);
  }
}

function report(final: boolean): void {
  const p = playing;
  if (!p) return;
  const seconds = Math.round(videoEl.currentTime || 0);
  if (!final && seconds - p.reported < 30) return;
  if (seconds < 3) return;
  p.reported = seconds;
  void call('POST', '/api/kids/watched', { id: p.video.id, seconds: seconds }).catch(function () {
    /* history is not worth an error on screen */
  });
}

/** The parts to skip: a playhead inside one jumps to its end (or ends the video when it runs to the end). */
function applySkips(): void {
  const p = playing;
  if (!p || videoEl.seeking) return;
  const t = videoEl.currentTime;
  for (let i = 0; i < p.skips.length; i++) {
    const s = p.skips[i];
    if (t >= s.start && t < s.end - 0.05) {
      const duration = videoEl.duration || 0;
      if (duration && s.end >= duration - 1) {
        onEnded();
      } else {
        videoEl.currentTime = s.end;
        toast('Skipped a part');
      }
      return;
    }
  }
}

function tick(): void {
  const duration = videoEl.duration || 0;
  const t = videoEl.currentTime || 0;
  progressFill.style.width = duration ? Math.min(100, (t / duration) * 100) + '%' : '0';
  // the time gone on the left, the time left on the right
  timeEl.textContent = duration ? clock(t) : '';
  timeLeftEl.textContent = duration ? '-' + clock(Math.max(0, duration - t)) : '';
  playerEl.classList.toggle('paused', videoEl.paused);
  playBtn.setAttribute('aria-label', videoEl.paused ? 'Play' : 'Pause');
  applySkips();
  report(false);
}

function nextInRow(): { video: KidsVideo; rowIndex: number } | null {
  const p = playing;
  if (!p) return null;
  const row = allRows()[p.rowIndex];
  if (!row) return null;
  for (let i = 0; i < row.items.length; i++) {
    if (row.items[i].id === p.video.id && row.items[i + 1]) return { video: row.items[i + 1], rowIndex: p.rowIndex };
  }
  return null;
}

function onEnded(): void {
  report(true);
  const next = nextInRow();
  if (next) void play(next.video, next.rowIndex);
  else closePlayer(true);
}

function stopPlayback(): void {
  window.clearInterval(skipTimer);
  if (playing && playing.mse) playing.mse.destroy();
  playing = null;
}

function closePlayer(fromCode: boolean): void {
  if (playerEl.classList.contains('hidden')) return;
  report(true);
  const id = playing ? playing.video.id : '';
  const rowIndex = playing ? playing.rowIndex : 0;
  playToken++;
  stopPlayback();
  current = null;
  blockSheet.classList.add('hidden');
  setLoading(false);
  playerEl.classList.add('hidden');
  document.body.classList.remove('in-player');
  setStatus('');
  // the history entry the player pushed: leave it when the close did not come from Back itself
  if (fromCode && history.state && (history.state as { kidsPlayer?: boolean }).kidsPlayer) history.back();
  const back = rowsEl.querySelector('.kids-tile[data-row="' + rowIndex + '"][data-id="' + id + '"]') || rowsEl.querySelector('.kids-tile[data-id="' + id + '"]');
  if (back) (back as HTMLElement).focus();
  else focusFirst();
  void loadHome();
}

async function play(v: KidsVideo, rowIndex: number): Promise<void> {
  if (!mseSupported()) {
    setStatus('This browser cannot play these videos.');
    return;
  }
  const token = ++playToken;
  stopPlayback();
  const wasOpen = !playerEl.classList.contains('hidden');
  playerEl.classList.remove('hidden');
  document.body.classList.add('in-player');
  if (!wasOpen) history.pushState({ kidsPlayer: true }, '');
  current = v;
  barTitle.textContent = v.title;
  barBy.textContent = v.channel || '';
  // a channel can be blocked only when the video says which one it is
  blockBtn.classList.toggle('hidden', !(v.channelId || v.handle));
  blockSheet.classList.add('hidden');
  skipMarks.textContent = '';
  progressFill.style.width = '0';
  timeEl.textContent = '';
  timeLeftEl.textContent = '';
  playerEl.classList.remove('paused');
  setLoading(true);
  showBar();
  playBtn.focus();
  const t0 = Date.now();
  setStatus('Getting the video ready', t0);
  let res: KidsPlayResponse;
  try {
    res = await call<KidsPlayResponse>('POST', '/api/kids/play', { id: v.id });
  } catch (e) {
    if (token !== playToken) return;
    setLoading(false);
    setStatus((e as Error).message);
    window.setTimeout(function () {
      if (token === playToken) closePlayer(true);
    }, 3500);
    return;
  }
  if (token !== playToken) return;
  const f = pickFormat(res.formats);
  if (!f || !f.proxyUrl) {
    setLoading(false);
    setStatus('This video has no file this device can play.');
    window.setTimeout(function () {
      if (token === playToken) closePlayer(true);
    }, 3500);
    return;
  }
  const mse = new MsePlayer(videoEl, { videoUrl: f.proxyUrl, videoCodec: f.codecDetail || 'avc1.64001F', audioUrl: f.audioProxyUrl }, function (message) {
    if (token !== playToken) return;
    setLoading(false);
    setStatus('The video stopped: ' + message);
  });
  playing = { video: v, rowIndex: rowIndex, skips: res.skips || [], mse: mse, startedAt: Date.now(), reported: 0 };
  setStatus('Loading the video', t0);
  try {
    await mse.start();
  } catch (e) {
    if (token !== playToken) return;
    setLoading(false);
    setStatus((e as Error).message);
    window.setTimeout(function () {
      if (token === playToken) closePlayer(true);
    }, 3500);
    return;
  }
  if (token !== playToken) return;
  drawSkips(playing.skips, res.duration || v.duration || 0);
  // a video that starts inside a part to skip starts after it
  applySkips();
  window.clearInterval(skipTimer);
  skipTimer = window.setInterval(applySkips, 250);
  try {
    await videoEl.play();
    setStatus('');
  } catch (e) {
    // the browser wants a key press or a tap first
    setLoading(false);
    playerEl.classList.add('paused');
    setStatus('Press OK to play');
    showBar();
  }
}

function togglePlay(): void {
  if (videoEl.paused) {
    void videoEl.play().then(
      function () {
        setStatus('');
      },
      function () {
        /* still not allowed: the line stays */
      },
    );
  } else videoEl.pause();
  showBar();
}

function seekBy(seconds: number): void {
  const duration = videoEl.duration || 0;
  if (!duration) return;
  videoEl.currentTime = Math.max(0, Math.min(duration - 0.5, videoEl.currentTime + seconds));
  showBar();
}

videoEl.addEventListener('timeupdate', tick);
videoEl.addEventListener('durationchange', function () {
  if (playing) drawSkips(playing.skips, videoEl.duration || 0);
});
videoEl.addEventListener('ended', onEnded);
videoEl.addEventListener('pause', function () {
  tick();
  showBar();
});
videoEl.addEventListener('playing', function () {
  setLoading(false);
  setStatus('');
  tick();
  showBar();
});
videoEl.addEventListener('waiting', function () {
  if (!playing) return;
  setLoading(true);
  setStatus('Loading more of the video', Date.now());
});
videoEl.addEventListener('canplay', function () {
  // paused and ready (after a seek while paused): nothing is being waited for
  if (playing && videoEl.paused) {
    setLoading(false);
    setStatus('');
  }
});
videoEl.addEventListener('click', function () {
  if (barEl.classList.contains('away')) showBar();
  else togglePlay();
});
progressEl.addEventListener('click', function (e) {
  const duration = videoEl.duration || 0;
  const box = progressEl.getBoundingClientRect();
  if (duration && box.width) videoEl.currentTime = Math.max(0, Math.min(duration - 0.5, ((e.clientX - box.left) / box.width) * duration));
  showBar();
});
playBtn.addEventListener('click', togglePlay);
el<HTMLButtonElement>('backBtn').addEventListener('click', function () {
  closePlayer(true);
});
el<HTMLButtonElement>('rewBtn').addEventListener('click', function () {
  seekBy(-10);
});
el<HTMLButtonElement>('fwdBtn').addEventListener('click', function () {
  seekBy(10);
});
el<HTMLButtonElement>('nextBtn').addEventListener('click', function () {
  const next = nextInRow();
  if (next) void play(next.video, next.rowIndex);
  else toast('This is the last video of the row');
});
window.addEventListener('popstate', function () {
  // Back on a remote or in the browser: the player's history entry is gone, so is the player
  closePlayer(false);
});

// ---------------------------------------------------------------- "Block channel"

let blockResume = false;

function sameChannelAs(a: KidsVideo, b: KidsVideo): boolean {
  if (a.channelId && b.channelId) return a.channelId === b.channelId;
  return !!a.handle && !!b.handle && a.handle.toLowerCase() === b.handle.toLowerCase();
}

function openBlock(): void {
  if (!current) return;
  el<HTMLElement>('blockTitle').textContent = 'Block ' + (current.channel || 'this channel') + '?';
  blockResume = !videoEl.paused;
  videoEl.pause();
  blockSheet.classList.remove('hidden');
  // Cancel has the focus: a second press of OK must not block anything
  blockNo.focus();
}

function closeBlock(): void {
  if (blockSheet.classList.contains('hidden')) return;
  blockSheet.classList.add('hidden');
  blockBtn.focus();
  if (blockResume) togglePlay();
  else showBar();
}

blockBtn.addEventListener('click', openBlock);
blockNo.addEventListener('click', closeBlock);
blockYes.addEventListener('click', function () {
  const v = current;
  if (!v || blockYes.disabled) return;
  blockYes.disabled = true;
  blockYes.classList.add('busy');
  setStatus('Blocking ' + (v.channel || 'the channel'), Date.now());
  const done = function (): void {
    blockYes.disabled = false;
    blockYes.classList.remove('busy');
  };
  call<KidsBlockChannelResponse>('POST', '/api/kids/block-channel', { id: v.id }).then(
    function (res) {
      done();
      // its videos leave the rows now; the server leaves them out from here on
      const keep = function (x: KidsVideo): boolean {
        return !sameChannelAs(x, v);
      };
      const next: KidsRow[] = [];
      for (let i = 0; i < rows.length; i++) {
        const items = rows[i].items.filter(keep);
        if (items.length) next.push({ title: rows[i].title, items: items });
      }
      rows = next;
      if (searchRow) {
        const found = searchRow.items.filter(keep);
        searchRow = found.length ? { title: searchRow.title, items: found } : null;
      }
      rowsKey = '';
      render();
      closePlayer(true);
      setStatus(res.channel + ' is blocked. A parent can bring it back.', undefined, 6000);
    },
    function (err) {
      done();
      blockSheet.classList.add('hidden');
      blockBtn.focus();
      setStatus('The channel could not be blocked: ' + (err as Error).message, undefined, 6000);
    },
  );
});
window.addEventListener('pagehide', function () {
  report(true);
});

// ---------------------------------------------------------------- search

searchBtn.addEventListener('click', function () {
  searchForm.classList.remove('hidden');
  searchInput.focus();
});
el<HTMLButtonElement>('searchClose').addEventListener('click', function () {
  searchForm.classList.add('hidden');
  searchRow = null;
  rowsKey = '';
  render();
  searchBtn.focus();
});
searchForm.addEventListener('submit', function (e) {
  e.preventDefault();
  const q = searchInput.value.replace(/\s+/g, ' ').trim();
  if (!q) return;
  const t0 = Date.now();
  const go = searchForm.querySelector('button[type="submit"]') as HTMLButtonElement;
  if (go.disabled) return;
  go.disabled = true;
  go.classList.add('busy');
  const searched = function (): void {
    go.disabled = false;
    go.classList.remove('busy');
  };
  setStatus('Searching for "' + q + '"', t0);
  call<{ items: KidsVideo[]; waiting: number }>('GET', '/api/kids/search?q=' + encodeURIComponent(q)).then(
    function (res) {
      searched();
      // no row for a search without results: the line at the bottom says so
      searchRow = res.items.length ? { title: 'Results for "' + q + '"', items: res.items } : null;
      render();
      if (res.items.length) focusFirst();
      setStatus(res.items.length ? (res.waiting ? res.waiting + ' more are being checked' : '') : res.waiting ? 'Nothing to show yet: ' + res.waiting + ' videos are being checked' : 'Nothing found');
    },
    function (err) {
      searched();
      setStatus('The search did not work: ' + (err as Error).message);
    },
  );
});

// ---------------------------------------------------------------- keys (a remote, or a keyboard)

// Samsung TV remotes: Back 10009, Play 415, Pause 19, Play/Pause 10252, Stop 413, Rewind 412, Forward 417
const KEY_BACK = [27, 10009, 461];
const KEY_PLAY = [415, 19, 10252, 179];

function focusables(container: HTMLElement): HTMLElement[] {
  const list = container.querySelectorAll('button, input');
  const out: HTMLElement[] = [];
  for (let i = 0; i < list.length; i++) {
    const n = list[i] as HTMLElement;
    if (n.offsetParent !== null) out.push(n);
  }
  return out;
}

/** The tile of a row that sits closest to horizontal position `x`. */
function nearestIn(strip: Element, x: number): HTMLElement | null {
  const tiles = strip.querySelectorAll('.kids-tile');
  let best: HTMLElement | null = null;
  let bestDist = Infinity;
  for (let i = 0; i < tiles.length; i++) {
    const box = tiles[i].getBoundingClientRect();
    const d = Math.abs(box.left + box.width / 2 - x);
    if (d < bestDist) {
      bestDist = d;
      best = tiles[i] as HTMLElement;
    }
  }
  return best;
}

function focusTile(t: HTMLElement | null): void {
  if (!t) return;
  t.focus();
  try {
    t.scrollIntoView({ block: 'center', inline: 'center' });
  } catch (e) {
    t.scrollIntoView();
  }
}

function moveInRows(key: number, active: HTMLElement): boolean {
  if (active.classList.contains('kids-tile')) {
    if (key === 37 || key === 39) {
      const sib = (key === 37 ? active.previousElementSibling : active.nextElementSibling) as HTMLElement | null;
      focusTile(sib);
      return true;
    }
    const strips = Array.prototype.slice.call(rowsEl.querySelectorAll('.kids-strip')) as Element[];
    const at = strips.indexOf(active.parentElement as Element);
    const box = active.getBoundingClientRect();
    const target = strips[at + (key === 38 ? -1 : 1)];
    if (target) focusTile(nearestIn(target, box.left + box.width / 2));
    else if (key === 38) {
      // above the first row: the buttons at the top
      const top = focusables(searchForm.classList.contains('hidden') ? el('top') : searchForm);
      if (top.length) {
        top[0].focus();
        window.scrollTo(0, 0);
      }
    }
    return true;
  }
  // in the top bar or the search form
  const here = focusables(active.closest('.kids-search') ? searchForm : el('top'));
  const i = here.indexOf(active);
  if (i < 0) return false;
  if (key === 37 || key === 39) {
    // inside a text field the arrows move the caret
    if (active.tagName === 'INPUT' && (active as HTMLInputElement).value) return false;
    const n = here[i + (key === 37 ? -1 : 1)];
    if (n) n.focus();
    return true;
  }
  if (key === 40) {
    focusFirst();
    return true;
  }
  return key === 38;
}

/** The player's buttons sit in three groups, top to bottom (data-group in kids.html). */
const PLAYER_GROUPS = ['top', 'mid', 'low'];

function moveInPlayer(key: number, active: HTMLElement): boolean {
  // the question "Block this channel?" is open: the arrows move between its two buttons
  if (!blockSheet.classList.contains('hidden')) {
    (active === blockNo ? blockYes : blockNo).focus();
    return true;
  }
  const group = barEl.contains(active) && active.closest ? (active.closest('[data-group]') as HTMLElement | null) : null;
  const hidden = barEl.classList.contains('away');
  showBar();
  if (hidden) {
    // the controls were away: left and right skip, as on any TV player; up / down only bring them back
    if (key === 37) seekBy(-10);
    if (key === 39) seekBy(10);
    if (!group) playBtn.focus();
    return true;
  }
  if (!group) {
    playBtn.focus();
    return true;
  }
  if (key === 37 || key === 39) {
    const list = focusables(group);
    const n = list[list.indexOf(active) + (key === 37 ? -1 : 1)];
    if (n) n.focus();
    return true;
  }
  const to = PLAYER_GROUPS[PLAYER_GROUPS.indexOf(group.getAttribute('data-group') || '') + (key === 38 ? -1 : 1)];
  if (to === 'mid') playBtn.focus();
  else if (to) {
    const target = focusables(barEl.querySelector('[data-group="' + to + '"]') as HTMLElement)[0];
    if (target) target.focus();
  }
  return true;
}

document.addEventListener('keydown', function (e) {
  const key = e.keyCode;
  const active = (document.activeElement || document.body) as HTMLElement;
  const inPlayer = !playerEl.classList.contains('hidden');
  if (KEY_BACK.indexOf(key) >= 0 || (key === 8 && active.tagName !== 'INPUT')) {
    if (inPlayer && !blockSheet.classList.contains('hidden')) {
      // Back answers the question with "Cancel"
      e.preventDefault();
      closeBlock();
    } else if (inPlayer) {
      e.preventDefault();
      closePlayer(true);
    } else if (!searchForm.classList.contains('hidden')) {
      e.preventDefault();
      el<HTMLButtonElement>('searchClose').click();
    }
    return;
  }
  if (inPlayer && !blockSheet.classList.contains('hidden')) {
    // only the question's two buttons: arrows move between them, OK presses the focused one
    if (key >= 37 && key <= 40) {
      e.preventDefault();
      moveInPlayer(key, active);
    } else if (key === 13 && active !== blockYes && active !== blockNo) {
      e.preventDefault();
      blockNo.focus();
    }
    return;
  }
  if (inPlayer) {
    if (KEY_PLAY.indexOf(key) >= 0 || (key === 32 && active.tagName !== 'BUTTON')) {
      e.preventDefault();
      togglePlay();
    } else if (key === 413) {
      e.preventDefault();
      closePlayer(true);
    } else if (key === 412 || key === 417) {
      e.preventDefault();
      seekBy(key === 412 ? -30 : 30);
    } else if (key >= 37 && key <= 40) {
      if (moveInPlayer(key, active)) e.preventDefault();
    } else if (key === 13) {
      // OK with the bar away brings it back instead of pressing a button nobody can see
      if (barEl.classList.contains('away')) {
        e.preventDefault();
        showBar();
        togglePlay();
      } else showBar();
    }
    return;
  }
  if (key >= 37 && key <= 40) {
    if (active === document.body || !document.body.contains(active)) {
      e.preventDefault();
      focusFirst();
    } else if (moveInRows(key, active)) e.preventDefault();
  }
});

// A Samsung TV app (not the TV's browser) gets the media keys only when it asks for them
try {
  const tizen = (window as unknown as { tizen?: { tvinputdevice?: { registerKey(name: string): void } } }).tizen;
  if (tizen && tizen.tvinputdevice) {
    const names = ['MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop', 'MediaRewind', 'MediaFastForward'];
    for (let i = 0; i < names.length; i++) tizen.tvinputdevice.registerKey(names[i]);
  }
} catch (e) {
  /* not a Samsung app */
}

// ---------------------------------------------------------------- start

el<HTMLButtonElement>('parentBtn').addEventListener('click', function () {
  // a kids device gets the password form; a parent's goes straight to the controls
  location.href = role === 'parent' ? '/parent.html' : '/login?next=' + encodeURIComponent('/parent.html');
});

call<KidsMeResponse>('GET', '/api/kids/me').then(
  function (me) {
    role = me.role;
  },
  function () {
    /* the rows still load */
  },
);
setStatus('Loading the videos', Date.now());
void loadHome();
