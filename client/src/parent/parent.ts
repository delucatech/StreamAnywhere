/**
 * Parental controls (parent.html): the rules of kids mode and what they decided.
 *
 * Everything on this page is the server's state (GET /api/parent/kids); every change is one POST
 * that answers with the new state, which is drawn again. Nothing is kept on the device. The page is
 * for parents only: the server refuses these routes to a device signed in with the kids password.
 *
 * Five sections, one on screen at a time (Overview, Rules, Channels, Videos, Watched). The section,
 * and the list shown inside Channels and Videos, is in the address (#videos/failed): Back moves
 * between sections, a reload stays where it was, and the overview's lines are plain links.
 */
import type {
  KidsChannel,
  KidsChannelRecord,
  KidsChannelRequest,
  KidsHistoryEntry,
  KidsParentState,
  KidsReviewEntry,
  KidsRulesPatch,
  KidsSkip,
  KidsVerdict,
  KidsVideo,
  KidsVideoRequest,
  KidsVideoResponse,
} from '../../../shared/kids';
import './parent.css';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as T;
};

// ---------------------------------------------------------------- the server

class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => undefined)) as { error?: string; kids?: boolean } | undefined;
  if (res.status === 401) {
    location.href = '/login?next=' + encodeURIComponent('/parent.html');
    throw new ApiError('Signed out', 401);
  }
  if (res.status === 403 && data?.kids) {
    // this device is signed in as a child: the password page is the way in
    location.href = '/login?next=' + encodeURIComponent('/parent.html');
    throw new ApiError('Parents only', 403);
  }
  if (!res.ok) throw new ApiError(data?.error || `The server answered ${res.status}`, res.status);
  return data as T;
}

// ---------------------------------------------------------------- the status line

const statusEl = $('status');
let statusTimer = 0;
let statusHide = 0;
/** One quiet line at the bottom: a wait (with its seconds), a result or an error (both leave by themselves). */
function setStatus(text: string, opts: { since?: number; error?: boolean; ms?: number } = {}): void {
  window.clearInterval(statusTimer);
  window.clearTimeout(statusHide);
  statusEl.classList.toggle('err', !!opts.error);
  statusEl.classList.toggle('wait', !!opts.since && !!text);
  if (!text) {
    statusEl.classList.add('hidden');
    return;
  }
  const show = (): void => {
    statusEl.textContent = opts.since ? `${text} (${Math.round((Date.now() - opts.since) / 1000)} s)` : text;
  };
  show();
  statusEl.classList.remove('hidden');
  if (opts.since) statusTimer = window.setInterval(show, 1000);
  else statusHide = window.setTimeout(() => statusEl.classList.add('hidden'), opts.ms ?? (opts.error ? 8000 : 3500));
}

/**
 * The button (or the switch's line) that was just pressed: the change it starts marks it as
 * waiting. Noted in the capture phase, so it is known before the control's own handler runs, and
 * forgotten right after, so a change nobody pressed for marks nothing.
 */
let pressed: HTMLElement | null = null;
function notePressed(e: Event): void {
  const t = e.target as HTMLElement | null;
  const el = t && t.closest ? (t.closest('button') as HTMLElement | null) || (t.closest('label') as HTMLElement | null) : null;
  if (!el) return;
  pressed = el;
  window.setTimeout(() => {
    if (pressed === el) pressed = null;
  }, 0);
}
document.addEventListener('click', notePressed, true);
document.addEventListener('change', notePressed, true);

/**
 * Runs one change: the pressed control turns into a spinner and cannot be pressed twice, the wait
 * is named at the bottom, the answer's state is drawn, an error is said.
 */
async function change<T>(label: string, work: () => Promise<T>, done?: string | ((out: T) => string)): Promise<T | undefined> {
  const el = pressed;
  pressed = null;
  if (el) {
    el.classList.add('busy');
    if (el instanceof HTMLButtonElement) el.disabled = true;
  }
  setStatus(label, { since: Date.now() });
  try {
    const out = await work();
    setStatus(typeof done === 'function' ? done(out) : done || '');
    return out;
  } catch (e) {
    if ((e as ApiError).status !== 401) setStatus((e as Error).message, { error: true });
    return undefined;
  } finally {
    if (el) {
      el.classList.remove('busy');
      if (el instanceof HTMLButtonElement) el.disabled = false;
    }
  }
}

// ---------------------------------------------------------------- small pieces

const clock = (seconds: number): string => {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

function ago(at: number): string {
  const min = Math.round((Date.now() - at) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(text: string, cls: string, onClick: () => void): HTMLButtonElement {
  const b = node('button', `par-btn small ${cls}`.trim(), text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function empty(parent: HTMLElement, text: string): void {
  parent.textContent = '';
  parent.appendChild(node('p', 'par-empty', text));
}

/** A removable chip (a word). */
function chip(label: string, title: string, onRemove: () => void): HTMLElement {
  const c = node('span', 'par-chip');
  c.appendChild(node('span', undefined, label));
  const x = node('button', undefined, '×');
  x.type = 'button';
  x.title = title;
  x.setAttribute('aria-label', `${title}: ${label}`);
  x.addEventListener('click', onRemove);
  c.appendChild(x);
  return c;
}

/** A row of a list: a name, a line under it, and its buttons. */
function row(title: string, detail: string, buttons: HTMLElement[]): HTMLElement {
  const r = node('div', 'par-row');
  const text = node('div', 'par-row-text');
  text.appendChild(node('b', undefined, title));
  if (detail) text.appendChild(node('small', undefined, detail));
  r.appendChild(text);
  if (buttons.length) {
    const acts = node('div', 'par-row-acts');
    for (const b of buttons) acts.appendChild(b);
    r.appendChild(acts);
  }
  return r;
}

// ---------------------------------------------------------------- the sections

type Tab = 'home' | 'rules' | 'channels' | 'videos' | 'watched';
const TITLES: Record<Tab, string> = { home: 'Parental controls', rules: 'Rules', channels: 'Channels', videos: 'Videos', watched: 'Watched' };
/** The lists inside a section; the first is the one shown when the address names none */
const SEGMENTS: { channels: string[]; videos: string[] } = { channels: ['approved', 'blocked', 'checked'], videos: ['blocked', 'approved', 'failed', 'waiting'] };

let tab: Tab = 'home';
const seg = { channels: 'approved', videos: 'blocked' };

function readAddress(): void {
  const parts = location.hash.replace(/^#/, '').split('/');
  tab = parts[0] in TITLES ? (parts[0] as Tab) : 'home';
  if ((tab === 'channels' || tab === 'videos') && parts[1] && SEGMENTS[tab].includes(parts[1])) seg[tab] = parts[1];
}

function showSection(toTop: boolean): void {
  for (const v of document.querySelectorAll<HTMLElement>('.par-view')) v.classList.toggle('hidden', v.dataset.view !== tab);
  for (const a of document.querySelectorAll<HTMLAnchorElement>('#tabs a')) {
    const on = a.dataset.tab === tab;
    a.classList.toggle('on', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  $('pageTitle').textContent = TITLES[tab];
  document.title = tab === 'home' ? 'StreamAnywhere – Parental controls' : `${TITLES[tab]} – Parental controls`;
  if (toTop) window.scrollTo(0, 0);
  closeSheet();
  drawnKey = '';
  if (state) draw(state);
}

window.addEventListener('hashchange', () => {
  readAddress();
  showSection(true);
});

/** The pills that pick a list inside a section. The choice goes into the address without a new history entry. */
function segments(target: HTMLElement, section: 'channels' | 'videos', items: { key: string; label: string; n: number; alert?: boolean }[]): void {
  target.textContent = '';
  for (const it of items) {
    const b = node('button', `par-seg${seg[section] === it.key ? ' on' : ''}${it.alert && it.n ? ' alert' : ''}`, it.label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(seg[section] === it.key));
    b.appendChild(node('small', undefined, String(it.n)));
    b.addEventListener('click', () => {
      seg[section] = it.key;
      history.replaceState(null, '', `#${section}/${it.key}`);
      showAllReview = false;
      drawnKey = '';
      if (state) draw(state);
    });
    target.appendChild(b);
  }
}

// ---------------------------------------------------------------- changes

let state: KidsParentState | undefined;
let drawnKey = '';
let showAllReview = false;

const saveRules = (patch: KidsRulesPatch, done = 'Saved'): Promise<void> =>
  change('Saving', () => call<KidsParentState>('POST', '/api/parent/kids/rules', patch), done).then((s) => {
    if (s) draw(s);
  });

/** Same channel: the same id, or (when one side has no id) the same @handle. As the server's sameChannel. */
function sameChannel(a: { id?: string; handle?: string }, b: { id?: string; handle?: string }): boolean {
  if (a.id && b.id) return a.id === b.id;
  return !!a.handle && !!b.handle && a.handle.toLowerCase() === b.handle.toLowerCase();
}

/** Which list a channel is on, as the rules stand. */
function listOf(ch: { id?: string; handle?: string }): 'approved' | 'blocked' | undefined {
  if (!state || (!ch.id && !ch.handle)) return undefined;
  if (state.rules.blockedChannels.some((c) => sameChannel(c, ch))) return 'blocked';
  if (state.rules.approvedChannels.some((c) => sameChannel(c, ch))) return 'approved';
  return undefined;
}
const channelState = (v: KidsVideo): 'approved' | 'blocked' | undefined => listOf({ id: v.channelId, handle: v.handle });

/** A channel change. The line that confirms it is read from the saved state, not assumed. */
const channelDo = (req: KidsChannelRequest, label: string): Promise<boolean> =>
  change(
    label,
    () => call<KidsParentState>('POST', '/api/parent/kids/channel', req),
    (s) => {
      const ref = req.channel || {};
      const on = (list: KidsChannel[]): KidsChannel | undefined => (req.channel ? list.find((c) => sameChannel(c, ref)) : list[list.length - 1]);
      const name = (c: KidsChannel | undefined): string => (c && c.name) || req.channel?.name || 'The channel';
      if (req.action === 'approve') {
        const c = on(s.rules.approvedChannels);
        return c ? `${name(c)} is approved: its videos are shown without a check` : 'The channel was not saved';
      }
      if (req.action === 'block') {
        const c = on(s.rules.blockedChannels);
        return c ? `${name(c)} is blocked: its videos are never shown` : 'The channel was not saved';
      }
      return `${name(undefined)} is on neither list now`;
    },
  ).then((s) => {
    if (s) draw(s);
    return !!s;
  });

async function videoDo(action: KidsVideoRequest['action'], ref: string, label: string): Promise<(KidsVideoResponse & { state: KidsParentState }) | undefined> {
  const done = (res: KidsVideoResponse): string => {
    if (action === 'approve') return 'Approved: this video is always shown';
    if (action === 'block') return 'Blocked: this video is never shown';
    if (action === 'clear') return 'Your decision is forgotten: the rules decide again';
    const v = res.verdict;
    return v ? `The AI: ${v.verdict === 'block' ? 'blocked' : v.skips?.length ? 'allowed with parts skipped' : 'allowed'}. ${v.reason}` : res.note || 'No verdict';
  };
  const res = await change(label, () => call<KidsVideoResponse & { state: KidsParentState }>('POST', '/api/parent/kids/video', { action, ref }), done);
  if (res) draw(res.state);
  return res;
}

// ---------------------------------------------------------------- everything about one video (the sheet)

interface Act {
  label: string;
  note: string;
  danger?: boolean;
  run?: () => Promise<unknown>;
  href?: string;
}

const sheetEl = $('sheet');

function closeSheet(): void {
  sheetEl.classList.add('hidden');
  sheetEl.classList.remove('working');
  document.body.classList.remove('sheet-open');
}

function openSheet(title: string, sub: string, acts: Act[]): void {
  $('sheetTitle').textContent = title;
  $('sheetSub').textContent = sub;
  const box = $('sheetActs');
  box.textContent = '';
  for (const a of acts) {
    const el = a.href ? node('a', 'par-act') : node('button', `par-act${a.danger ? ' danger' : ''}`);
    el.appendChild(node('b', undefined, a.label));
    el.appendChild(node('small', undefined, a.note));
    if (el instanceof HTMLAnchorElement) {
      el.href = a.href!;
      el.target = '_blank';
      el.rel = 'noopener';
    } else {
      el.type = 'button';
      el.addEventListener('click', () => {
        if (!a.run) return;
        // the pressed line spins, the others wait; the sheet leaves when the answer is in
        sheetEl.classList.add('working');
        void a.run().then(closeSheet, closeSheet);
      });
    }
    box.appendChild(el);
  }
  sheetEl.classList.remove('hidden', 'working');
  document.body.classList.add('sheet-open');
  $('sheetClose').focus();
}

$('sheetClose').addEventListener('click', closeSheet);
sheetEl.addEventListener('click', (e) => {
  // a tap beside the sheet closes it (not while one of its actions runs)
  if (e.target === sheetEl && !sheetEl.classList.contains('working')) closeSheet();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !sheetEl.classList.contains('hidden') && !sheetEl.classList.contains('working')) closeSheet();
});

/** What can be done with a video and its channel, each with a line that says what it means. */
function videoActs(v: KidsVideo, verdict?: KidsVerdict): Act[] {
  const acts: Act[] = [];
  const byParent = verdict?.by === 'parent';
  if (!(byParent && verdict?.verdict === 'allow')) acts.push({ label: 'Approve this video', note: 'Always shown, whatever the rules and the AI say.', run: () => videoDo('approve', v.id, 'Approving the video') });
  if (!(byParent && verdict?.verdict === 'block')) acts.push({ label: 'Block this video', note: 'Never shown.', danger: true, run: () => videoDo('block', v.id, 'Blocking the video') });
  if (byParent) acts.push({ label: 'Undo my decision', note: 'The rules and the AI decide about this video again.', run: () => videoDo('clear', v.id, 'Forgetting your decision') });
  if (state?.ai.configured) acts.push({ label: 'Check with the AI now', note: 'It reads the captions or watches the video. This can take a minute.', run: () => videoDo('screen', v.id, 'The AI is checking the video') });
  if (v.channelId || v.handle) {
    const ch = { id: v.channelId, handle: v.handle, name: v.channel };
    const name = v.channel || 'the channel';
    const on = channelState(v);
    if (on !== 'approved') acts.push({ label: `Approve ${name}`, note: 'All videos of this channel are shown without a check.', run: () => channelDo({ action: 'approve', channel: ch }, `Approving ${name}`) });
    if (on === 'approved') acts.push({ label: `Remove the approval of ${name}`, note: 'Its videos go back under the rules.', run: () => channelDo({ action: 'remove', channel: ch }, `Taking ${name} off the approved channels`) });
    if (on !== 'blocked') acts.push({ label: `Block ${name}`, note: 'No video of this channel is ever shown.', danger: true, run: () => channelDo({ action: 'block', channel: ch }, `Blocking ${name}`) });
    if (on === 'blocked') acts.push({ label: `Unblock ${name}`, note: 'Its videos go back under the rules.', run: () => channelDo({ action: 'remove', channel: ch }, `Unblocking ${name}`) });
  }
  acts.push({ label: 'Open on YouTube', note: 'Watch it yourself, in a new tab.', href: `https://www.youtube.com/watch?v=${v.id}` });
  return acts;
}

// ---------------------------------------------------------------- videos, drawn

function skipsList(skips: KidsSkip[] | undefined): HTMLElement | undefined {
  if (!skips?.length) return undefined;
  const ul = node('ul', 'par-video-skips');
  for (const s of skips) ul.appendChild(node('li', undefined, `${clock(s.start)} – ${clock(s.end)}: ${s.reason}`));
  return ul;
}

const DECIDED_BY: Record<string, string> = { parent: 'you', whitelist: 'approved channel', rule: 'a rule', ai: 'the AI', trust: 'trusted channel', youtubekids: 'YouTube Kids' };

function verdictLine(v: KidsVerdict): HTMLElement {
  const p = node('p', 'par-video-why');
  const skipping = v.verdict === 'allow' && !!v.skips?.length;
  p.appendChild(node('span', `par-badge ${v.verdict === 'block' ? 'block' : skipping ? 'skip' : 'allow'}`, v.verdict === 'block' ? 'Blocked' : skipping ? 'Parts skipped' : 'Allowed'));
  const how = v.by === 'ai' && v.method ? (v.method === 'video' ? ', watched the video' : ', read the captions') : '';
  p.appendChild(document.createTextNode(`${v.reason} (${DECIDED_BY[v.by] || v.by}${how}, ${ago(v.at)})`));
  return p;
}

/**
 * A video's row: its picture, title, channel (with the list the channel is on), whatever `extra`
 * adds, then the two decisions a parent takes most (approve, block) and "More" for the rest.
 */
function videoRow(v: KidsVideo, extra: (body: HTMLElement) => void, verdict?: KidsVerdict): HTMLElement {
  const r = node('div', 'par-video');
  const img = node('img');
  img.alt = '';
  img.loading = 'lazy';
  img.src = v.cover || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`;
  r.appendChild(img);
  const body = node('div', 'par-video-body');
  body.appendChild(node('div', 'par-video-title', v.title));
  const by = node('div', 'par-video-by', [v.channel, v.duration ? clock(v.duration) : ''].filter(Boolean).join(' · '));
  const chState = channelState(v);
  if (chState) by.appendChild(node('span', `par-badge ${chState === 'approved' ? 'allow' : 'block'} channel`, chState === 'approved' ? 'Channel approved' : 'Channel blocked'));
  body.appendChild(by);
  extra(body);
  const box = node('div', 'par-video-actions');
  const byParent = verdict?.by === 'parent';
  if (!(byParent && verdict?.verdict === 'allow')) box.appendChild(button('Approve', '', () => void videoDo('approve', v.id, 'Approving the video')));
  if (!(byParent && verdict?.verdict === 'block')) box.appendChild(button('Block', 'danger', () => void videoDo('block', v.id, 'Blocking the video')));
  if (byParent) box.appendChild(button('Undo', 'ghost', () => void videoDo('clear', v.id, 'Forgetting your decision')));
  box.appendChild(button('More', 'ghost', () => openSheet(v.title, [v.channel, v.duration ? clock(v.duration) : ''].filter(Boolean).join(' · '), videoActs(v, verdict))));
  r.appendChild(body);
  // the buttons get the row's whole width (under the picture too): three fit side by side on a phone
  r.appendChild(box);
  return r;
}

function reviewRow(e: KidsReviewEntry): HTMLElement {
  return videoRow(
    e.video,
    (body) => {
      body.appendChild(verdictLine(e));
      const skips = e.verdict === 'allow' ? skipsList(e.skips) : undefined;
      if (skips) body.appendChild(skips);
    },
    e,
  );
}

function historyRow(h: KidsHistoryEntry): HTMLElement {
  // the parent's own decision about a watched video, if there is one, decides which buttons its row has
  const mine = state?.review.find((e) => e.id === h.video.id && e.by === 'parent');
  return videoRow(h.video, (body) => body.appendChild(node('p', 'par-video-why', `Watched ${clock(h.seconds)}${h.plays > 1 ? `, ${h.plays} times` : ''} · ${ago(h.at)}`)), mine);
}

/** A blocked video, or one with parts skipped. A video the parent approved is neither: it has its own list. */
const blockedOrShortened = (e: KidsReviewEntry): boolean => e.verdict === 'block' || !!e.skips?.length;

// ---------------------------------------------------------------- the state, drawn

function aiText(s: KidsParentState): string {
  const ai = s.ai;
  if (!ai.configured) return 'The AI is not set up on this server (GEMINI_API_KEY is missing). Approved channels, blocked channels, blocked words and YouTube Kids work without it; nothing else is shown.';
  const parts = [`Google Gemini (${ai.model || ai.models[0] || 'no model'}) is set up.`];
  parts.push(`Today: ${count(ai.requestsToday, 'request')}, ${Math.round(ai.videoMinutesToday)} of ${ai.videoMinutesLimit} minutes of video watched.`);
  if (s.loading) parts.push(`Reading ${count(s.loading, 'list')} of videos.`);
  if (ai.running) parts.push(`Checking now; ${ai.waiting} waiting.`);
  else if (ai.waiting) parts.push(`${ai.waiting} waiting.`);
  if (ai.pausedUntil) parts.push(`Paused until ${new Date(ai.pausedUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}: ${ai.pauseReason || "Google's limit was reached"}.`);
  else if (ai.lastError) parts.push(`Last problem: ${ai.lastError}`);
  const c = s.counts;
  const kept: string[] = [];
  if (c.ai) kept.push(`${c.ai} by the AI`);
  if (c.parent) kept.push(`${c.parent} by you`);
  if (kept.length) parts.push(`Decisions kept: ${kept.join(', ')}${c.blocked || c.withSkips ? ` (${c.blocked || 0} blocked, ${c.withSkips || 0} with parts skipped)` : ''}.`);
  if (c.aiStale) parts.push(`${c.aiStale} earlier decision${c.aiStale === 1 ? ' was' : 's were'} made under an older list of things to check and ${c.aiStale === 1 ? 'is' : 'are'} made again when needed.`);
  return parts.join(' ');
}

function setIfIdle(input: HTMLInputElement, value: string): void {
  if (document.activeElement !== input) input.value = value;
}

function drawOverview(s: KidsParentState, blocked: KidsReviewEntry[]): void {
  const r = s.rules;
  const shown = [r.mode === 'approved' ? 'Approved channels only' : 'Approved channels, plus screened videos'];
  if (r.youtubeKids) shown.push('everything in YouTube Kids');
  shown.push(r.allowSearch ? 'the child may search' : 'no search');
  $('sumRules').textContent = shown.join(' · ');
  $('sumChannels').textContent = `${r.approvedChannels.length} approved · ${r.blockedChannels.length} blocked`;

  const videos: string[] = [];
  if (s.failed.length) videos.push(`${s.failed.length} could not be checked`);
  if (blocked.length) videos.push(`${blocked.length} blocked or shortened`);
  if (s.waiting.length) videos.push(`${s.waiting.length} waiting for the AI`);
  const sumVideos = $('sumVideos');
  sumVideos.textContent = videos.join(' · ') || 'Nothing blocked, nothing waiting';
  sumVideos.classList.toggle('par-warn', s.failed.length > 0);
  // the line leads to what needs the parent first
  $<HTMLAnchorElement>('sumVideosLink').href = s.failed.length ? '#videos/failed' : '#videos/blocked';

  const last = s.history[0];
  $('sumWatched').textContent = last ? `${count(s.history.length, 'video')} · last: ${last.video.title}, ${ago(last.at)}` : 'Nothing has been watched yet';

  const signin = $('signinText');
  signin.classList.toggle('par-warn', !s.sitePassword || !s.passwordSet);
  signin.textContent = !s.sitePassword
    ? 'This server has no site password, so there is no kids sign-in: every device is a parent’s. The kids screen still shows only what these rules allow.'
    : s.passwordSet
      ? 'A kids password is set. A device signed in with it shows only the kids screen.'
      : 'No kids password is set yet. Set one to sign a TV or an iPad in as the child’s.';
  $('pwForm').classList.toggle('hidden', !s.sitePassword);
  $('pwRemove').classList.toggle('hidden', !s.passwordSet);
  $<HTMLInputElement>('pwInput').placeholder = s.passwordSet ? 'A new kids password' : 'Kids password';
  $('aiText').textContent = aiText(s);
  $('aiText').classList.toggle('par-warn', !s.ai.configured || !!s.ai.pausedUntil);
}

function drawRules(s: KidsParentState): void {
  const r = s.rules;
  const words = (list: string[], target: HTMLElement, key: 'blockedWords' | 'searches'): void => {
    if (!list.length) return empty(target, 'None.');
    target.textContent = '';
    for (const w of list) target.appendChild(chip(w, 'Remove', () => void saveRules({ [key]: list.filter((x) => x !== w) } as KidsRulesPatch, 'Removed')));
  };
  words(r.blockedWords, $('wordList'), 'blockedWords');
  words(r.searches, $('searchList'), 'searches');
  $('searchCard').classList.toggle('hidden', r.mode !== 'screened' && !r.searches.length);

  const topics = $('topicList');
  topics.textContent = '';
  if (!r.topics.length) topics.appendChild(node('li', 'par-empty', r.baseline ? 'Nothing of your own yet: only what is plainly not for children is blocked.' : 'Nothing yet: the AI has nothing to check against.'));
  for (const t of r.topics) {
    const li = node('li');
    li.appendChild(node('span', undefined, t));
    li.appendChild(button('Remove', 'ghost', () => void saveRules({ topics: r.topics.filter((x) => x !== t) }, 'Removed')));
    topics.appendChild(li);
  }
}

function channelRow(c: KidsChannel, on: 'approved' | 'blocked'): HTMLElement {
  const ch = { id: c.id, handle: c.handle, name: c.name };
  const detail = [c.handle ? `@${c.handle}` : '', c.from === 'kids' ? 'blocked on the kids screen' : '', `added ${ago(c.addedAt)}`].filter(Boolean).join(' · ');
  return row(
    c.name,
    detail,
    on === 'approved'
      ? [button('Remove', 'ghost', () => void channelDo({ action: 'remove', channel: ch }, `Taking ${c.name} off the approved channels`)), button('Block', 'danger', () => void channelDo({ action: 'block', channel: ch }, `Blocking ${c.name}`))]
      : [button('Unblock', 'ghost', () => void channelDo({ action: 'remove', channel: ch }, `Unblocking ${c.name}`)), button('Approve', '', () => void channelDo({ action: 'approve', channel: ch }, `Approving ${c.name}`))],
  );
}

function recordRow(c: KidsChannelRecord): HTMLElement {
  const ch = { id: c.id, handle: c.handle, name: c.name };
  const on = listOf(ch);
  const record = c.trusted ? 'trusted' : `${c.clean} fine in a row${c.flagged ? `, ${c.flagged} flagged` : ''}`;
  const detail = [record, on === 'approved' ? 'approved' : on === 'blocked' ? 'blocked' : ''].filter(Boolean).join(' · ');
  const buttons: HTMLElement[] = [];
  if (c.id || c.handle) {
    if (on !== 'approved') buttons.push(button('Approve', '', () => void channelDo({ action: 'approve', channel: ch }, `Approving ${c.name}`)));
    if (on !== 'blocked') buttons.push(button('Block', 'danger', () => void channelDo({ action: 'block', channel: ch }, `Blocking ${c.name}`)));
  }
  return row(c.name, detail, buttons);
}

function drawChannels(s: KidsParentState): void {
  const r = s.rules;
  segments($('channelSegs'), 'channels', [
    { key: 'approved', label: 'Approved', n: r.approvedChannels.length },
    { key: 'blocked', label: 'Blocked', n: r.blockedChannels.length },
    { key: 'checked', label: 'Checked by the AI', n: s.channels.length },
  ]);
  const list = $('channelList');
  list.textContent = '';
  // the newest first: the channel just added is at the top
  if (seg.channels === 'approved') {
    if (!r.approvedChannels.length) empty(list, r.youtubeKids ? 'None yet. The kids screen shows YouTube Kids.' : 'None yet. With no approved channel and no search words, the kids screen is empty.');
    for (const c of [...r.approvedChannels].reverse()) list.appendChild(channelRow(c, 'approved'));
  } else if (seg.channels === 'blocked') {
    if (!r.blockedChannels.length) empty(list, 'No channel is blocked.');
    for (const c of [...r.blockedChannels].reverse()) list.appendChild(channelRow(c, 'blocked'));
  } else {
    if (!s.channels.length) empty(list, 'The AI has not checked a video yet. Channels appear here with how their videos did.');
    for (const c of s.channels) list.appendChild(recordRow(c));
  }
}

const REVIEW_FIRST = 20;

function drawVideos(s: KidsParentState, blocked: KidsReviewEntry[], approved: KidsReviewEntry[]): void {
  segments($('videoSegs'), 'videos', [
    { key: 'blocked', label: 'Blocked or shortened', n: blocked.length },
    { key: 'approved', label: 'Approved by you', n: approved.length },
    { key: 'failed', label: 'Could not be checked', n: s.failed.length, alert: true },
    { key: 'waiting', label: 'Waiting for the AI', n: s.waiting.length },
  ]);
  const list = $('videoList');
  const note = $('videoSegNote');
  const more = $('reviewMore');
  list.textContent = '';
  more.classList.add('hidden');
  if (seg.videos === 'blocked') {
    note.textContent = 'Newest first. Your own "Approve" or "Block" of one video overrules everything else.';
    if (!blocked.length) empty(list, 'Nothing has been blocked or shortened yet.');
    for (const e of showAllReview ? blocked : blocked.slice(0, REVIEW_FIRST)) list.appendChild(reviewRow(e));
    more.classList.toggle('hidden', showAllReview || blocked.length <= REVIEW_FIRST);
  } else if (seg.videos === 'approved') {
    note.textContent = 'Single videos you approved yourself. They are shown whatever the rules say; "Undo" hands them back to the rules.';
    if (!approved.length) empty(list, 'You have not approved a single video yet.');
    for (const e of approved) list.appendChild(reviewRow(e));
  } else if (seg.videos === 'failed') {
    note.textContent = 'Hidden from the kids screen until you approve them or the AI manages to check them.';
    if (!s.failed.length) empty(list, 'Every video could be checked.');
    for (const f of s.failed) list.appendChild(videoRow(f.video, (body) => body.appendChild(node('p', 'par-video-why', `${f.error} (${ago(f.at)})`))));
  } else {
    note.textContent = 'Found, not checked yet, and hidden until then.';
    if (!s.waiting.length) empty(list, 'Nothing is waiting.');
    for (const v of s.waiting.slice(0, 30)) list.appendChild(videoRow(v, () => undefined));
    if (s.waiting.length > 30) list.appendChild(node('p', 'par-empty', `…and ${s.waiting.length - 30} more.`));
  }
}

function draw(s: KidsParentState): void {
  state = s;
  const r = s.rules;
  // the controls always follow the server (they are not rebuilt, so typing is never lost)
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="mode"]')) {
    radio.checked = radio.value === r.mode;
    radio.closest('label')?.classList.toggle('on', radio.checked);
  }
  setIfIdle($<HTMLInputElement>('ageInput'), r.childAge ? String(r.childAge) : '');
  setIfIdle($<HTMLInputElement>('maxInput'), r.maxMinutes ? String(r.maxMinutes) : '');
  $<HTMLInputElement>('baselineBox').checked = r.baseline;
  $<HTMLInputElement>('searchBox').checked = r.allowSearch;
  $<HTMLInputElement>('ytKidsBox').checked = r.youtubeKids;
  $<HTMLInputElement>('trustBox').checked = r.earnTrust;

  const blocked = s.review.filter(blockedOrShortened);
  const approved = s.review.filter((e) => !blockedOrShortened(e));
  drawOverview(s, blocked);
  // a red dot on "Videos" while some could not be checked: those stay hidden until a parent decides
  $('videosDot').classList.toggle('hidden', !s.failed.length);

  // the lists are rebuilt only when they changed (a redraw would take a button from under a finger)
  const key = JSON.stringify([tab, seg, r, s.review, s.waiting, s.failed, s.history, s.channels, showAllReview, s.ai.configured]);
  if (key === drawnKey) return;
  drawnKey = key;

  drawRules(s);
  drawChannels(s);
  drawVideos(s, blocked, approved);
  const history = $('historyList');
  history.textContent = '';
  if (!s.history.length) empty(history, 'Nothing has been watched yet.');
  for (const h of s.history.slice(0, 60)) history.appendChild(historyRow(h));
}

// ---------------------------------------------------------------- the controls

for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="mode"]')) {
  radio.addEventListener('change', () => {
    if (radio.checked) void saveRules({ mode: radio.value === 'screened' ? 'screened' : 'approved' });
  });
}
$<HTMLInputElement>('baselineBox').addEventListener('change', (e) => void saveRules({ baseline: (e.target as HTMLInputElement).checked }));
$<HTMLInputElement>('searchBox').addEventListener('change', (e) => void saveRules({ allowSearch: (e.target as HTMLInputElement).checked }));
$<HTMLInputElement>('ytKidsBox').addEventListener('change', (e) => void saveRules({ youtubeKids: (e.target as HTMLInputElement).checked }));
$<HTMLInputElement>('trustBox').addEventListener('change', (e) => void saveRules({ earnTrust: (e.target as HTMLInputElement).checked }));

/** A number field: saved when it is left or Enter is pressed; empty means "not set". */
function numberField(id: string, key: 'childAge' | 'maxMinutes'): void {
  const input = $<HTMLInputElement>(id);
  input.addEventListener('change', () => {
    const n = Math.round(Number(input.value));
    // null clears the value on the server (undefined would not travel in JSON)
    void saveRules({ [key]: input.value.trim() && n > 0 ? n : null } as unknown as KidsRulesPatch);
  });
}
numberField('ageInput', 'childAge');
numberField('maxInput', 'maxMinutes');

/** A form that adds one line of text to a list of the rules. */
function addForm(formId: string, inputId: string, key: 'blockedWords' | 'topics' | 'searches'): void {
  const input = $<HTMLInputElement>(inputId);
  $(formId).addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.replace(/\s+/g, ' ').trim();
    if (!text || !state) return;
    const list = state.rules[key];
    if (list.some((x) => x.toLowerCase() === text.toLowerCase())) {
      setStatus('That is on the list already.');
      return;
    }
    input.value = '';
    void saveRules({ [key]: [...list, text] } as KidsRulesPatch, 'Added');
  });
}
addForm('wordForm', 'wordInput', 'blockedWords');
addForm('topicForm', 'topicInput', 'topics');
addForm('searchWordForm', 'searchWordInput', 'searches');

/** Which of a form's buttons was pressed (Enter in the field means the first one). */
function submitAction(e: SubmitEvent, fallback: string): string {
  const b = e.submitter as HTMLElement | null;
  return (b && b.dataset.action) || fallback;
}

$('channelForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('channelInput');
  const ref = input.value.trim();
  if (!ref) return;
  const action = submitAction(e as SubmitEvent, 'approve') === 'block' ? 'block' : 'approve';
  void channelDo({ action, ref }, action === 'block' ? 'Looking the channel up to block it' : 'Looking the channel up to approve it').then((ok) => {
    if (!ok) return;
    input.value = '';
    // the list the channel went on is the one on screen now
    seg.channels = action === 'block' ? 'blocked' : 'approved';
    history.replaceState(null, '', `#channels/${seg.channels}`);
    drawnKey = '';
    if (state) draw(state);
  });
});

$('videoForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const ref = $<HTMLInputElement>('videoInput').value.trim();
  if (!ref) return;
  const a = submitAction(e as SubmitEvent, 'approve');
  const action: KidsVideoRequest['action'] = a === 'screen' || a === 'block' ? a : 'approve';
  const out = $('videoResult');
  void videoDo(action, ref, action === 'screen' ? 'The AI is checking the video (a video without captions is watched, which takes longer)' : 'Saving your decision').then((res) => {
    out.textContent = '';
    if (!res) return;
    out.appendChild(
      videoRow(
        res.video,
        (body) => {
          if (res.verdict) {
            body.appendChild(verdictLine(res.verdict));
            const skips = res.verdict.verdict === 'allow' ? skipsList(res.verdict.skips) : undefined;
            if (skips) body.appendChild(skips);
          } else body.appendChild(node('p', 'par-video-why', res.note || 'No verdict.'));
        },
        res.verdict,
      ),
    );
  });
});

$('pwForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('pwInput');
  const password = input.value;
  if (!password) return;
  void change('Saving the kids password', () => call<KidsParentState>('POST', '/api/parent/kids/password', { password }), 'The kids password is set. Devices signed in with an earlier one are signed out.').then((s) => {
    if (!s) return;
    input.value = '';
    draw(s);
  });
});
$('pwRemove').addEventListener('click', () => {
  if (!window.confirm('Remove the kids password? Every kids device is signed out, and no device can sign in as a child until a new one is set.')) return;
  void change('Removing the kids password', () => call<KidsParentState>('POST', '/api/parent/kids/password', { password: '' }), 'The kids password is removed.').then((s) => {
    if (s) draw(s);
  });
});
$('reviewMore').addEventListener('click', () => {
  showAllReview = true;
  if (state) draw(state);
});

$('homeLink').addEventListener('click', () => {
  try {
    sessionStorage.setItem('streamanywhere.returnFrom', 'kids');
  } catch {
    /* the home screen opens without the zoom */
  }
});
try {
  // the home screen's splash is not continued here
  sessionStorage.removeItem('streamanywhere.launch');
} catch {
  /* ignore */
}

// ---------------------------------------------------------------- start, and keeping up

let pollTimer = 0;
async function refresh(first = false): Promise<void> {
  window.clearTimeout(pollTimer);
  try {
    if (first) setStatus('Loading', { since: Date.now() });
    const s = await call<KidsParentState>('GET', '/api/parent/kids');
    if (first) setStatus('');
    draw(s);
  } catch (e) {
    if (first && (e as ApiError).status !== 401) setStatus(`The settings could not be loaded: ${(e as Error).message}`, { error: true });
  }
  // while the AI works the lists change by themselves
  const busy = !!state && (state.ai.running || state.ai.waiting > 0 || state.loading > 0);
  pollTimer = window.setTimeout(() => void refresh(), document.hidden ? 60_000 : busy ? 5000 : 30_000);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh();
});
readAddress();
showSection(false);
void refresh(true);
