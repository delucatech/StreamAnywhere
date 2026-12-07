/**
 * Parental controls (parent.html): the rules of kids mode and what they decided.
 *
 * Everything on this page is the server's state (GET /api/parent/kids); every change is one POST
 * that answers with the new state, which is drawn again. Nothing is kept on the device. The page is
 * for parents only: the server refuses these routes to a device signed in with the kids password.
 */
import type {
  KidsChannel,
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
 * The button (or the tick box's line) that was just pressed: the change it starts marks it as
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
  parent.appendChild(node('span', 'par-empty', text));
}

/** A removable chip. */
function chip(label: string, detail: string | undefined, title: string, onRemove?: () => void): HTMLElement {
  const c = node('span', onRemove ? 'par-chip' : 'par-chip plain');
  const s = node('span', undefined, label);
  if (detail) {
    s.appendChild(document.createTextNode(' '));
    s.appendChild(node('small', undefined, detail));
  }
  c.appendChild(s);
  if (onRemove) {
    const x = node('button', undefined, '×');
    x.type = 'button';
    x.title = title;
    x.setAttribute('aria-label', `${title}: ${label}`);
    x.addEventListener('click', onRemove);
    c.appendChild(x);
  }
  return c;
}

// ---------------------------------------------------------------- the state, drawn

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

/** Which list a video's channel is on, as the rules stand. */
function channelState(v: KidsVideo): 'approved' | 'blocked' | undefined {
  if (!state || (!v.channelId && !v.handle)) return undefined;
  const ch = { id: v.channelId, handle: v.handle };
  if (state.rules.blockedChannels.some((c) => sameChannel(c, ch))) return 'blocked';
  if (state.rules.approvedChannels.some((c) => sameChannel(c, ch))) return 'approved';
  return undefined;
}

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
      return `${name(undefined)} is off the list`;
    },
  ).then((s) => {
    if (s) draw(s);
    return !!s;
  });

async function videoDo(action: KidsVideoRequest['action'], ref: string, label: string): Promise<(KidsVideoResponse & { state: KidsParentState }) | undefined> {
  const res = await change(label, () => call<KidsVideoResponse & { state: KidsParentState }>('POST', '/api/parent/kids/video', { action, ref }));
  if (res) draw(res.state);
  return res;
}

function channelChips(list: KidsChannel[], target: HTMLElement, none: string): void {
  if (!list.length) return empty(target, none);
  target.textContent = '';
  for (const c of list) {
    target.appendChild(
      chip(c.name, [c.handle ? `@${c.handle}` : '', c.from === 'kids' ? 'blocked on the kids screen' : ''].filter(Boolean).join(' · ') || undefined, 'Remove', () =>
        void channelDo({ action: 'remove', channel: { id: c.id, handle: c.handle, name: c.name } }, `Removing ${c.name}`),
      ),
    );
  }
}

function wordChips(list: string[], target: HTMLElement, none: string, key: 'blockedWords' | 'searches'): void {
  if (!list.length) return empty(target, none);
  target.textContent = '';
  for (const w of list) target.appendChild(chip(w, undefined, 'Remove', () => void saveRules({ [key]: list.filter((x) => x !== w) } as KidsRulesPatch)));
}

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
  const badge = node('span', `par-badge ${v.verdict === 'block' ? 'block' : skipping ? 'skip' : 'allow'}`, v.verdict === 'block' ? 'Blocked' : skipping ? 'Parts skipped' : 'Allowed');
  p.appendChild(badge);
  const how = v.by === 'ai' && v.method ? (v.method === 'video' ? ', watched the video' : ', read the captions') : '';
  p.appendChild(document.createTextNode(`${v.reason} (${DECIDED_BY[v.by] || v.by}${how}, ${ago(v.at)})`));
  return p;
}

function videoRow(v: KidsVideo, extra: (body: HTMLElement) => void): HTMLElement {
  const row = node('div', 'par-video');
  const img = node('img');
  img.alt = '';
  img.loading = 'lazy';
  img.src = v.cover || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`;
  row.appendChild(img);
  const body = node('div', 'par-video-body');
  const a = node('a', 'par-video-title', v.title);
  a.href = `https://www.youtube.com/watch?v=${v.id}`;
  a.target = '_blank';
  a.rel = 'noopener';
  body.appendChild(a);
  const by = node('div', 'par-video-by', [v.channel, v.duration ? clock(v.duration) : ''].filter(Boolean).join(' · '));
  const chState = channelState(v);
  if (chState) by.appendChild(node('span', `par-badge ${chState === 'approved' ? 'allow' : 'block'} channel`, chState === 'approved' ? 'Channel approved' : 'Channel blocked'));
  body.appendChild(by);
  extra(body);
  row.appendChild(body);
  return row;
}

/** The buttons under a video: the parent's own decision, the AI again, and its channel. */
function videoActions(v: KidsVideo, verdict?: KidsVerdict): HTMLElement {
  const box = node('div', 'par-video-actions');
  const byParent = verdict?.by === 'parent';
  if (!(byParent && verdict?.verdict === 'allow')) box.appendChild(button('Approve', '', () => void videoDo('approve', v.id, 'Approving the video')));
  if (!(byParent && verdict?.verdict === 'block')) box.appendChild(button('Block', 'danger', () => void videoDo('block', v.id, 'Blocking the video')));
  if (byParent) box.appendChild(button('Undo my decision', 'ghost', () => void videoDo('clear', v.id, 'Forgetting your decision')));
  if (state?.ai.configured) {
    box.appendChild(
      button('Check with AI', 'ghost', () => {
        void videoDo('screen', v.id, 'The AI is checking the video').then((res) => {
          if (res) setStatus(res.verdict ? `The AI: ${res.verdict.verdict === 'block' ? 'blocked' : res.verdict.skips?.length ? 'allowed with parts skipped' : 'allowed'}. ${res.verdict.reason}` : res.note || 'No verdict', { ms: 9000 });
        });
      }),
    );
  }
  if (v.channelId || v.handle) {
    // what can still be done with the channel: the list it is on already is not offered again
    const ch = { id: v.channelId, handle: v.handle, name: v.channel };
    const name = v.channel || 'the channel';
    const on = channelState(v);
    if (on !== 'approved') box.appendChild(button('Approve channel', 'ghost', () => void channelDo({ action: 'approve', channel: ch }, `Approving ${name}`)));
    if (on === 'approved') box.appendChild(button('Remove channel approval', 'ghost', () => void channelDo({ action: 'remove', channel: ch }, `Taking ${name} off the approved channels`)));
    if (on !== 'blocked') box.appendChild(button('Block channel', 'ghost', () => void channelDo({ action: 'block', channel: ch }, `Blocking ${name}`)));
    if (on === 'blocked') box.appendChild(button('Unblock channel', 'ghost', () => void channelDo({ action: 'remove', channel: ch }, `Unblocking ${name}`)));
  }
  return box;
}

function reviewRow(e: KidsReviewEntry): HTMLElement {
  return videoRow(e.video, (body) => {
    body.appendChild(verdictLine(e));
    const skips = e.verdict === 'allow' ? skipsList(e.skips) : undefined;
    if (skips) body.appendChild(skips);
    body.appendChild(videoActions(e.video, e));
  });
}

function historyRow(h: KidsHistoryEntry): HTMLElement {
  return videoRow(h.video, (body) => {
    body.appendChild(node('p', 'par-video-why', `Watched ${clock(h.seconds)}${h.plays > 1 ? `, ${h.plays} times` : ''} · ${ago(h.at)}`));
    body.appendChild(videoActions(h.video));
  });
}

function aiText(s: KidsParentState): string {
  const ai = s.ai;
  if (!ai.configured) return 'The AI is not set up on this server (GEMINI_API_KEY is missing). Approved channels, blocked channels and blocked words work without it; nothing else is shown.';
  const parts = [`Google Gemini (${ai.model || ai.models[0] || 'no model'}) is set up.`];
  parts.push(`Today: ${ai.requestsToday} request${ai.requestsToday === 1 ? '' : 's'}, ${Math.round(ai.videoMinutesToday)} of ${ai.videoMinutesLimit} minutes of video watched.`);
  if (s.loading) parts.push(`Reading ${s.loading} list${s.loading === 1 ? '' : 's'} of videos.`);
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

function draw(s: KidsParentState): void {
  state = s;
  const r = s.rules;
  // the controls always follow the server (they are not rebuilt, so typing is never lost)
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="mode"]')) radio.checked = radio.value === r.mode;
  setIfIdle($<HTMLInputElement>('ageInput'), r.childAge ? String(r.childAge) : '');
  setIfIdle($<HTMLInputElement>('maxInput'), r.maxMinutes ? String(r.maxMinutes) : '');
  $<HTMLInputElement>('baselineBox').checked = r.baseline;
  $<HTMLInputElement>('searchBox').checked = r.allowSearch;
  $<HTMLInputElement>('ytKidsBox').checked = r.youtubeKids;
  $<HTMLInputElement>('trustBox').checked = r.earnTrust;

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

  // the lists are rebuilt only when they changed (a redraw would take a button from under a finger)
  const key = JSON.stringify([r, s.review, s.waiting, s.failed, s.history, s.channels, showAllReview, s.ai.configured]);
  if (key === drawnKey) return;
  drawnKey = key;

  $('approvedCount').textContent = r.approvedChannels.length ? `(${r.approvedChannels.length})` : '';
  $('blockedCount').textContent = r.blockedChannels.length ? `(${r.blockedChannels.length})` : '';
  channelChips(r.approvedChannels, $('approvedList'), r.youtubeKids ? 'None yet. The kids screen shows YouTube Kids.' : 'None yet. With no approved channel and no search words, the kids screen is empty.');
  channelChips(r.blockedChannels, $('blockedList'), 'None.');
  wordChips(r.blockedWords, $('wordList'), 'None.', 'blockedWords');
  wordChips(r.searches, $('searchList'), 'None.', 'searches');
  $('searchCard').classList.toggle('hidden', r.mode !== 'screened' && !r.searches.length);

  const topics = $('topicList');
  topics.textContent = '';
  if (!r.topics.length) topics.appendChild(node('li', 'par-empty', r.baseline ? 'Nothing of your own yet: only what is plainly not for children is blocked.' : 'Nothing yet: the AI has nothing to check against.'));
  for (const t of r.topics) {
    const li = node('li');
    li.appendChild(node('span', undefined, t));
    li.appendChild(button('Remove', 'ghost', () => void saveRules({ topics: r.topics.filter((x) => x !== t) })));
    topics.appendChild(li);
  }

  const review = $('reviewList');
  const REVIEW_FIRST = 20;
  $('reviewCount').textContent = s.review.length ? `(${s.review.length})` : '';
  if (!s.review.length) empty(review, 'Nothing has been blocked or shortened yet.');
  else {
    review.textContent = '';
    for (const e of showAllReview ? s.review : s.review.slice(0, REVIEW_FIRST)) review.appendChild(reviewRow(e));
  }
  $('reviewMore').classList.toggle('hidden', showAllReview || s.review.length <= REVIEW_FIRST);

  $('failedCard').classList.toggle('hidden', !s.failed.length);
  $('failedCount').textContent = `(${s.failed.length})`;
  const failed = $('failedList');
  failed.textContent = '';
  for (const f of s.failed) {
    failed.appendChild(
      videoRow(f.video, (body) => {
        body.appendChild(node('p', 'par-video-why', `${f.error} (${ago(f.at)})`));
        body.appendChild(videoActions(f.video));
      }),
    );
  }

  $('waitingCard').classList.toggle('hidden', !s.waiting.length);
  $('waitingCount').textContent = `(${s.waiting.length})`;
  const waiting = $('waitingList');
  waiting.textContent = '';
  for (const v of s.waiting.slice(0, 12)) waiting.appendChild(videoRow(v, (body) => body.appendChild(videoActions(v))));
  if (s.waiting.length > 12) waiting.appendChild(node('p', 'par-empty', `…and ${s.waiting.length - 12} more.`));

  const history = $('historyList');
  $('historyCount').textContent = s.history.length ? `(${s.history.length})` : '';
  if (!s.history.length) empty(history, 'Nothing has been watched yet.');
  else {
    history.textContent = '';
    for (const h of s.history.slice(0, 30)) history.appendChild(historyRow(h));
  }

  $('trustCard').classList.toggle('hidden', !s.channels.length);
  const trust = $('trustList');
  trust.textContent = '';
  for (const c of s.channels) trust.appendChild(chip(c.name, c.trusted ? 'trusted' : `${c.clean} fine in a row${c.flagged ? `, ${c.flagged} flagged` : ''}`, ''));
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
    void saveRules({ [key]: [...list, text] } as KidsRulesPatch);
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
    if (ok) input.value = '';
  });
});

$('videoForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const ref = $<HTMLInputElement>('videoInput').value.trim();
  if (!ref) return;
  const a = submitAction(e as SubmitEvent, 'screen');
  const action: KidsVideoRequest['action'] = a === 'approve' || a === 'block' ? a : 'screen';
  const out = $('videoResult');
  void videoDo(action, ref, action === 'screen' ? 'The AI is checking the video (a video without captions is watched, which takes longer)' : 'Saving your decision').then((res) => {
    out.textContent = '';
    if (!res) return;
    out.appendChild(
      videoRow(res.video, (body) => {
        if (res.verdict) {
          body.appendChild(verdictLine(res.verdict));
          const skips = res.verdict.verdict === 'allow' ? skipsList(res.verdict.skips) : undefined;
          if (skips) body.appendChild(skips);
        } else body.appendChild(node('p', 'par-video-why', res.note || 'No verdict.'));
        body.appendChild(videoActions(res.video, res.verdict));
      }),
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
void refresh(true);
