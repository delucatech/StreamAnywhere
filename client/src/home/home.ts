/**
 * The launcher: an iPad-style home screen with one icon per platform (and the lab player).
 * Tapping an icon zooms it up to fill the screen and opens that platform's feed; the feed's
 * Home button comes back here and the icon zooms back down.
 *
 * Icons come from the platform registry (src/platforms.ts); a green badge marks a platform
 * whose server-side sign-in is active (an orange one a sign-in in progress).
 */
import type { Platform, SessionStatus } from '../../../shared/types';
import '../activity';
import { accountIs, dropStoredVideos } from '../accountVideos';
import { api } from '../api';
import { startAppUpdates } from '../appUpdate';
import { PLATFORMS, rememberApp, type PlatformDef, type ToolApp } from '../platforms';
import { watchServer, type ServerWord } from '../serverStatus';

// The app opens from the copy on this device and looks for a newer version each time it is opened
// (public/sw.js, src/appUpdate.ts). A newer home screen loads at once - unless an app is being opened.
startAppUpdates({ canReload: () => !opening });

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as T;
};
const el = { screen: $('screen'), grid: $('grid'), dock: $('dock'), zoom: $('zoom') };

interface App {
  id: Platform | ToolApp;
  name: string;
  url: string;
  tile: string;
  icon: string;
  platform?: PlatformDef;
}

const LAB: App = {
  id: 'lab',
  name: 'Lab',
  url: 'index.html',
  tile: 'linear-gradient(145deg, #3b4a7a 0%, #16203f 100%)',
  icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#fff" d="M9 3h6v2h-1v5.3l5.2 8.6A2 2 0 0 1 17.5 22h-11a2 2 0 0 1-1.7-3.1L10 10.3V5H9z"/><path fill="#8fd3ff" d="M8.6 16h6.8l2.1 3.5H6.5z"/></svg>',
};
/** Video Library: saved links, synced; downloads for the player here or as files (library.html) */
const LIBRARY: App = {
  id: 'library',
  name: 'Library',
  url: 'library.html',
  tile: 'linear-gradient(145deg, #2ee6a6 0%, #0b8f6a 100%)',
  icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5" fill="none" stroke="#fff" stroke-width="1.9"/><path fill="#fff" d="M10 9.2v5.6l4.8-2.8z"/><path fill="#fff" opacity=".85" d="M7 21h10v1.6H7z"/></svg>',
};
/** Live TV: the channels of the configured providers (M3U playlists, Xtream accounts), played in the browser (livetv.html) */
const LIVETV: App = {
  id: 'livetv',
  name: 'Live TV',
  url: 'livetv.html',
  tile: 'linear-gradient(145deg, #ff8a5c 0%, #c2185b 100%)',
  icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6.5" width="18" height="12.5" rx="2.4" fill="none" stroke="#fff" stroke-width="1.9"/><path d="M8.5 2.8 12 6.5l3.5-3.7" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M9.6 10.2v5.2l4.4-2.6z" fill="#fff"/><path d="M8 22h8" stroke="#fff" stroke-width="1.9" stroke-linecap="round"/></svg>',
};
/** Mirror: an iPhone's (or a computer's) screen shown here (mirror.html; the phone runs the Mirror app) */
const MIRROR: App = {
  id: 'mirror',
  name: 'Mirror',
  url: 'mirror.html',
  tile: 'linear-gradient(145deg, #7aa7ff 0%, #2b4fd6 100%)',
  icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7.5" y="2.5" width="9" height="16" rx="2" fill="none" stroke="#fff" stroke-width="1.8"/><path d="M4 14.5v3.3A2.2 2.2 0 0 0 6.2 20h11.6a2.2 2.2 0 0 0 2.2-2.2v-3.3" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/><path d="M9.6 22h4.8" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="16.2" r="0.9" fill="#fff"/></svg>',
};
/** Kids: the Parental controls of kids mode (parent.html); the kids screen itself is kids.html, for a TV or an iPad */
const KIDS: App = {
  id: 'kids',
  name: 'Kids',
  url: 'parent.html',
  tile: 'linear-gradient(145deg, #ffd54a 0%, #ff8f1f 100%)',
  icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.6 4.5 5.4v5.4c0 4.7 3.1 8.6 7.5 10.6 4.4-2 7.5-5.9 7.5-10.6V5.4z" fill="none" stroke="#fff" stroke-width="1.9" stroke-linejoin="round"/><path d="M10.2 8.6v6l5-3z" fill="#fff"/></svg>',
};
const APPS: App[] = [...PLATFORMS.map((p) => ({ id: p.id, name: p.short, url: p.url, tile: p.tile, icon: p.icon, platform: p })), LIVETV, MIRROR, LIBRARY, KIDS, LAB];

const badges = new Map<string, HTMLElement[]>();

function makeIcon(app: App, inDock: boolean): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'app';
  b.dataset.app = app.id;
  b.setAttribute('aria-label', `Open ${app.name}`);
  const tile = document.createElement('span');
  tile.className = 'tile';
  tile.style.background = app.tile;
  tile.innerHTML = app.icon;
  const badge = document.createElement('span');
  badge.className = 'badge';
  tile.appendChild(badge);
  b.appendChild(tile);
  if (!inDock) {
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = app.name;
    b.appendChild(label);
  }
  badges.set(app.id, [...(badges.get(app.id) || []), badge]);
  b.addEventListener('click', () => open(app, tile));
  return b;
}

for (const app of APPS) el.grid.appendChild(makeIcon(app, false));
for (const app of APPS) if (app.platform) el.dock.appendChild(makeIcon(app, true));

let opening = false;

/**
 * The zoom surface: the tile's colour (a plain box, scaled to fill the screen) and the app's icon
 * on its own layer at its final size (scaled down to the tile at the start), so the icon never
 * stretches with the screen's shape and stays sharp. Below it, a spinner and "Opening …" fade in
 * while the app loads; feed.html shows the same splash until the feed is set up, so the hand-over
 * from this page to the app is seamless.
 */
const ZOOM_ICON = 150;
const zoomBg = document.createElement('div');
zoomBg.className = 'zoom-bg';
const zoomIcon = document.createElement('div');
zoomIcon.className = 'zoom-icon';
const zoomStatus = document.createElement('div');
zoomStatus.className = 'zoom-status';
zoomStatus.innerHTML = '<span class="zoom-spinner" aria-hidden="true"></span><span class="zoom-label"></span>';
el.zoom.append(zoomBg, zoomIcon, zoomStatus);

/** Puts the zoom layers on the tile; returns the two "full screen" transforms. */
function prepareZoom(app: App, r: DOMRect): { bgFull: string; iconAtTile: string } {
  el.zoom.classList.remove('hidden', 'waiting');
  zoomBg.style.background = app.tile;
  Object.assign(zoomBg.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  zoomIcon.innerHTML = app.icon;
  zoomStatus.querySelector('.zoom-label')!.textContent = `Opening ${app.name}…`;
  const sx = innerWidth / r.width;
  const sy = innerHeight / r.height;
  const dx = innerWidth / 2 - (r.left + r.width / 2);
  const dy = innerHeight / 2 - (r.top + r.height / 2);
  return {
    bgFull: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`,
    // the icon layer is centred on the screen at ZOOM_ICON px; at the tile it is moved back and shrunk
    iconAtTile: `translate(${-dx}px, ${-dy}px) scale(${r.width / ZOOM_ICON})`,
  };
}

/** Zoom the tapped tile up to the whole screen while the app's page is already being fetched. */
function open(app: App, tile: HTMLElement): void {
  if (opening) return;
  opening = true;
  rememberApp(app.id);
  // feed.html continues this splash until the feed is set up (its inline script reads this)
  try {
    sessionStorage.setItem('streamanywhere.launch', JSON.stringify({ tile: app.tile, icon: app.icon, name: app.name }));
  } catch {
    /* storage unavailable: the app opens without the splash */
  }
  const go = () => location.assign(app.url);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return go();
  const t = prepareZoom(app, tile.getBoundingClientRect());
  el.screen.classList.add('launching');
  const timing: KeyframeAnimationOptions = { duration: 320, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'forwards' };
  // transform and opacity only: both run on the compositor, smooth even while the next page loads
  zoomBg.animate(
    [
      { transform: 'translate(0, 0) scale(1)', borderRadius: '22.37%' },
      { transform: t.bgFull, borderRadius: '0%' },
    ],
    timing,
  );
  zoomIcon.animate([{ transform: t.iconAtTile }, { transform: 'translate(0, 0) scale(1)' }], timing);
  // the spinner fades in (CSS, delayed) in case the app takes a moment
  el.zoom.classList.add('waiting');
  // Ask for the page right away (the zoom is mostly done by the time the first bytes arrive),
  // instead of waiting for the animation to end.
  window.setTimeout(go, 120);
  // Still here long after the tap (the app's page never arrived): never hang on "Opening …".
  clearTimeout(stuckTimer);
  stuckTimer = window.setTimeout(() => launchStuck(app), 15_000);
  const since = Date.now();
  window.clearInterval(launchTicker);
  launchTicker = window.setInterval(() => tickLaunch(app, since), 1000);
}

/**
 * The splash's line while the app's page is on its way: "Opening Live TV…", then with the seconds
 * and what the server says it is doing once it takes more than a moment (the small VM is busy at
 * times; a line that says so beats a spinner that looks frozen).
 */
let launchTicker = 0;
function tickLaunch(app: App, since: number): void {
  const sec = Math.round((Date.now() - since) / 1000);
  const w = server.last();
  let text = sec < 3 ? `Opening ${app.name}…` : `Opening ${app.name}… ${sec} s`;
  if (sec >= 3) {
    if (w.line) text += `\n${w.line}`;
    else if (w.pendingMs && w.pendingMs > 3000) text += `\nThe server has not answered for ${Math.round(w.pendingMs / 1000)} s…`;
    else if (!navigator.onLine) text += '\nYou are offline.';
  }
  zoomStatus.querySelector('.zoom-label')!.textContent = text;
}

/** The app's page has not replaced this one 15 s after the tap: say so, tap to try again, tell the server. */
let stuckTimer = 0;
function launchStuck(app: App): void {
  window.clearInterval(launchTicker);
  zoomStatus.querySelector('.zoom-label')!.textContent = `Opening ${app.name} is taking too long. Tap to try again.${server.last().line ? `\n${server.last().line}` : ''}`;
  el.zoom.classList.add('stuck');
  el.zoom.onclick = () => location.assign(app.url);
  void api.report({
    kind: 'launch stuck',
    ok: false,
    connection: 'proxy',
    renderer: 'none',
    platform: app.platform?.id,
    detail: `still on the home screen 15 s after tapping ${app.name} (${app.url}); readyState ${document.readyState}, ${navigator.onLine ? 'online' : 'offline'}`,
    page: location.pathname,
    ua: navigator.userAgent,
  });
}

/** Coming back from an app: the full-screen tile shrinks back into its icon. */
function playReturn(): void {
  let from: string | null = null;
  try {
    from = sessionStorage.getItem('streamanywhere.returnFrom');
    sessionStorage.removeItem('streamanywhere.returnFrom');
  } catch {
    /* ignore */
  }
  const app = APPS.find((a) => a.id === from);
  const tile = app && el.grid.querySelector<HTMLElement>(`.app[data-app="${app.id}"] .tile`);
  if (!app || !tile || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const t = prepareZoom(app, tile.getBoundingClientRect());
  const timing: KeyframeAnimationOptions = { duration: 360, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'forwards' };
  const anim = zoomBg.animate(
    [
      { transform: t.bgFull, borderRadius: '0%', opacity: 1, offset: 0 },
      { transform: 'translate(0, 0) scale(1)', borderRadius: '22.37%', opacity: 1, offset: 0.8 },
      { transform: 'translate(0, 0) scale(1)', borderRadius: '22.37%', opacity: 0, offset: 1 },
    ],
    timing,
  );
  zoomIcon.animate(
    [
      { transform: 'translate(0, 0) scale(1)', opacity: 1, offset: 0 },
      { transform: t.iconAtTile, opacity: 1, offset: 0.8 },
      { transform: t.iconAtTile, opacity: 0, offset: 1 },
    ],
    timing,
  );
  const done = () => el.zoom.classList.add('hidden');
  anim.addEventListener('finish', done);
  window.setTimeout(done, 600);
}

// Back-forward cache: a page restored from it keeps the "launching" state; undo it.
window.addEventListener('pageshow', (e) => {
  if (e.persisted) {
    opening = false;
    clearTimeout(stuckTimer);
    window.clearInterval(launchTicker);
    el.zoom.onclick = null;
    el.screen.classList.remove('launching');
    el.zoom.classList.remove('waiting', 'stuck');
    el.zoom.classList.add('hidden');
  }
});

/** Sign-in badges: one status request per platform (TikTok's may take a moment on a cold server). */
async function refreshBadges(): Promise<void> {
  await Promise.all(
    PLATFORMS.map(async (p) => {
      let s: SessionStatus | undefined;
      try {
        s = await api.session(p.id, false, true);
      } catch {
        s = undefined;
      }
      // The server's account for this app is another one than the videos kept here were loaded as
      // (switched on another device, or in the app before it was left): they are not shown again.
      if (accountIs(p.id, s?.account)) void dropStoredVideos(p.id);
      // The app page asks for the account's own feed straight away on a device that knows the account
      // is signed in (feed.ts lastSignedIn): this screen knows it too, before the app was ever opened here.
      if (s?.state === 'logged_in') {
        try {
          localStorage.setItem(`streamanywhere.signedin.${p.id}`, s.username || '1');
        } catch {
          /* storage unavailable */
        }
      }
      for (const b of badges.get(p.id) || []) {
        b.textContent = s?.state === 'logged_in' ? '✓' : s?.state === 'login_pending' ? '…' : '';
        b.classList.toggle('pending', s?.state === 'login_pending');
        b.title = s?.state === 'logged_in' ? `Signed in as @${s.username || '?'}` : s?.state === 'login_pending' ? 'Sign-in in progress' : '';
      }
    }),
  );
}

// Arrow keys move between icons (the Tesla browser and desktops); Enter/Space opens (native button).
document.addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  const icons = [...el.grid.querySelectorAll<HTMLButtonElement>('.app')];
  const i = icons.indexOf(document.activeElement as HTMLButtonElement);
  const next = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? (i <= 0 ? icons.length - 1 : i - 1) : i < 0 || i >= icons.length - 1 ? 0 : i + 1;
  icons[next]?.focus();
  e.preventDefault();
});

/**
 * While the home screen idles, fetch the app page's scripts and styles into the browser cache (the
 * server marks them immutable), so tapping an icon only has to wait for the page itself.
 */
function warmAppPage(): void {
  const page = new URL('feed.html', location.href);
  fetch(page.href, { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.text() : ''))
    .then((html) => {
      const seen = new Set<string>();
      for (const m of html.matchAll(/(?:src|href)="([^"]*assets\/[^"]+\.(?:js|css))"/g)) {
        const href = new URL(m[1], page).href;
        if (seen.has(href)) continue;
        seen.add(href);
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.href = href;
        document.head.appendChild(link);
      }
    })
    .catch(() => undefined);
}

/**
 * While the home screen idles, one app at a time, at most once per PREFETCH_EVERY per app:
 *  - an app whose saved feed this device lacks (never opened, or the feed expired) gets a few
 *    videos from the server now – only what the server has ready, nothing started there – saved
 *    the way the feed page saves its own feed, so the app's first open plays at once. The feed
 *    asked for is the one the app will show (For You for a signed-in account, else Explore);
 *  - an app whose feed this device holds is only warmed: the server tops that feed's stock up in
 *    the background when it is low, so the app finds fresh videos when it is opened.
 * Instagram is never warmed: there the server works as the viewer's own account in a browser, and
 * that happens only while Instagram is open (the server ignores a warm-up for it as well).
 */
const RESUME_MAX_AGE = 7 * 24 * 3600_000;
const PREFETCH_EVERY = 10 * 60_000;
function hasSavedFeed(id: string): boolean {
  try {
    const r = JSON.parse(localStorage.getItem(`streamanywhere.resume.${id}`) || 'null') as { savedAt?: number; items?: unknown[] } | null;
    return !!r && Array.isArray(r.items) && r.items.length > 0 && Date.now() - Number(r.savedAt || 0) < RESUME_MAX_AGE;
  } catch {
    return false;
  }
}
/** The server reported this app's account signed in the last time it was asked from this device (feed.ts rememberSignedIn, the badges here). */
function knownSignedIn(id: string): boolean {
  try {
    return !!localStorage.getItem(`streamanywhere.signedin.${id}`);
  } catch {
    return false;
  }
}
/** The feed the app shows first (feed.ts: For You unless the viewer picked Explore), and its Explore category. */
function wantedFeed(p: PlatformDef): { source: 'foryou' | 'explore'; category: number } {
  try {
    const prefs = JSON.parse(localStorage.getItem(p.id === 'tiktok' ? 'streamanywhere.feed' : `streamanywhere.feed.${p.id}`) || '{}') as { source?: string; pick?: string; category?: number };
    const forYou = prefs.pick !== 'user' || prefs.source === 'foryou';
    return { source: forYou ? 'foryou' : 'explore', category: Number.isInteger(prefs.category) ? (prefs.category as number) : p.defaultCategory };
  } catch {
    return { source: 'foryou', category: p.defaultCategory };
  }
}
async function prefetchFeeds(tries = 0): Promise<void> {
  if (document.hidden) return;
  // Not while the server is starved or not answering: these requests ask it for background work
  // (it queues that one feed at a time, but a machine that is already struggling gets none). Asked
  // again a minute later, a few times.
  const w = server.last();
  if (w.failed || !w.status || w.status.pressure) {
    if (tries < 5) window.setTimeout(() => void prefetchFeeds(tries + 1), 60_000);
    return;
  }
  for (const p of PLATFORMS) {
    const stamp = `streamanywhere.prefetched.${p.id}`;
    try {
      if (Date.now() - Number(localStorage.getItem(stamp) || 0) < PREFETCH_EVERY) continue;
      localStorage.setItem(stamp, String(Date.now()));
    } catch {
      return; // no storage: nothing to save into
    }
    const want = wantedFeed(p);
    try {
      if (hasSavedFeed(p.id)) {
        if (p.id === 'instagram') continue;
        await api.feed({ platform: p.id, source: want.source, category: want.category, count: 1, warm: true });
        continue;
      }
      // the app's own feed first; a For You feed with nothing ready falls back to Explore - but only on a
      // device that has not seen the account signed in. "Nothing ready" is the normal state of a
      // signed-in For You feed after an idle hour, and the Explore videos saved here then were what the
      // app opened with: the guest feed for a signed-in viewer (2026-12-17). Such a device saves
      // nothing now, and the app asks for the account's feed when it is opened.
      let source = want.source;
      let r = await api.feed({ platform: p.id, source, category: want.category, count: 8, quick: true, prefetch: true });
      if (!r.items.length && source === 'foryou' && !p.loginRequired && !knownSignedIn(p.id)) {
        source = 'explore';
        r = await api.feed({ platform: p.id, source, category: want.category, count: 8, quick: true, prefetch: true });
      }
      if (!r.items.length || hasSavedFeed(p.id)) continue;
      localStorage.setItem(`streamanywhere.resume.${p.id}`, JSON.stringify({ v: 1, savedAt: Date.now(), source, category: want.category, items: r.items, index: 0 }));
    } catch {
      /* not signed in there, or the server is busy: the app loads its own feed when opened */
    }
  }
}

/**
 * The status line at the top: what is happening between this screen and the server, updated every
 * second - "Connecting to the server… 4 s" until the first answer, then what the server is busy
 * with or short of (from /api/health) while that is the case, nothing while all is well. Hidden
 * once the server has answered and has nothing to report.
 */
const statusEl = document.createElement('div');
statusEl.className = 'server-status hidden';
statusEl.setAttribute('role', 'status');
statusEl.innerHTML = '<span class="server-spinner" aria-hidden="true"></span><span class="server-text"></span>';
document.body.appendChild(statusEl);
const statusText = statusEl.querySelector<HTMLElement>('.server-text')!;
const loadedAt = Date.now();
let hideStatusAt = 0;
function showServer(w: ServerWord): void {
  const now = Date.now();
  let text = '';
  let spin = false;
  if (w.answeredAgoMs === undefined) {
    // nothing has answered yet: the seconds tick (only shown after a moment, so a quick start shows nothing)
    const sec = Math.round((now - loadedAt) / 1000);
    if (w.failed) text = w.line || 'The server did not answer.';
    else if (sec >= 2) {
      text = `Connecting to the server… ${sec} s`;
      spin = true;
    }
  } else if (w.pendingMs && w.pendingMs > 4000) {
    text = `The server is slow to answer (${Math.round(w.pendingMs / 1000)} s)…${w.line ? ` ${w.line}` : ''}`;
    spin = true;
  } else if (w.failed) text = w.line || 'The server did not answer.';
  else if (w.line) {
    text = w.line;
    spin = Boolean(w.status?.busy.length);
  } else if (w.tookMs !== undefined && w.tookMs > 3000 && w.answeredAgoMs < 10_000) text = `The server answered after ${Math.round(w.tookMs / 1000)} s; it may be busy.`;
  if (text) {
    hideStatusAt = 0;
    statusText.textContent = text;
    statusEl.classList.toggle('spin', spin);
    statusEl.classList.remove('hidden');
  } else if (!statusEl.classList.contains('hidden')) {
    // leaves a moment after the last word, so a flicker of "busy" does not blink
    if (!hideStatusAt) hideStatusAt = now + 1500;
    else if (now >= hideStatusAt) statusEl.classList.add('hidden');
  }
}
const server = watchServer(showServer, { everyMs: 10_000, timeoutMs: 8000 });

playReturn();
window.setTimeout(warmAppPage, 1200);
// the feeds' top-up starts the server's heavy work (TikTok's browser): not in the first seconds,
// when the viewer is most likely about to tap an app that then competes with it
window.setTimeout(() => void prefetchFeeds(), 12_000);
void refreshBadges();
window.setInterval(() => void refreshBadges(), 30_000);
