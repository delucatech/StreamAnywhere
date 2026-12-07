/**
 * Kids mode: the parent's rules, the verdicts kept per video, and the decision "may a child see this
 * video" (YouTube only). No network here; the AI screening is kidsScreen.ts, the routes kidsRoutes.ts.
 *
 * A video is decided by the cheapest thing that can decide it, in this order:
 *
 *  1. the parent's own decision for that one video (approve / block);
 *  2. a blocked channel, a blocked word in its title, description, tags or channel name, or a
 *     length over the limit: never shown, no AI;
 *  3. an approved channel: shown, no AI ("we know these are fine");
 *  4. mode "approved": anything else is simply not offered;
 *  5. a kept AI verdict made under the topics as they are now: shown (with its parts to skip) or not;
 *  6. a trusted channel (its last TRUST_AFTER screened videos were all clean): shown without a
 *     check, except one video in TRUST_SAMPLE, which is still screened;
 *  7. otherwise the video waits for the AI and is not shown until it has a verdict (fail closed).
 *
 * Steps 2-4 and 6 are worked out each time from the rules as they are, so a change to a list applies
 * at once to every video; only the parent's and the AI's verdicts are stored. An AI verdict carries
 * the version of the topics it was made under: changing a topic makes the old verdicts stale, and
 * those videos wait to be screened again.
 *
 * Everything is one JSON file (kids.json beside the other data folders), written a moment after a
 * change. It holds no secret but the kids password's salted scrypt hash.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_KIDS_RULES, TRUST_AFTER, TRUST_SAMPLE, type KidsChannel, type KidsChannelRecord, type KidsHistoryEntry, type KidsReviewEntry, type KidsRules, type KidsRulesPatch, type KidsSkip, type KidsVerdict, type KidsVideo } from '../../shared/kids';
import { lastFeedDir } from './lastBatch';

/** A video with what the rules look at; `desc` and `tags` are known once its details were read. */
export interface KidsCandidate extends KidsVideo {
  desc?: string;
  tags?: string[];
}

interface StoredVerdict extends KidsVerdict {
  /** The topics version an AI verdict was made under */
  rules?: string;
}

interface ChannelStats {
  name: string;
  id?: string;
  handle?: string;
  /** Clean AI verdicts in a row */
  clean: number;
  flagged: number;
}

interface Store {
  rules: KidsRules;
  /** scrypt:<salt hex>:<hash hex> of the kids password */
  passwordHash?: string;
  /** By video id: the parent's and the AI's verdicts */
  verdicts: Record<string, StoredVerdict>;
  /** Videos the lists below name */
  videos: Record<string, KidsVideo>;
  history: Record<string, { at: number; seconds: number; plays: number }>;
  channels: Record<string, ChannelStats>;
  /** Videos a rule blocked lately, for the parent's review list (the rule itself is not stored per video) */
  ruleLog: { id: string; reason: string; at: number }[];
  /** Videos the AI could not screen */
  failed: Record<string, { tries: number; at: number; error: string }>;
  /** Videos YouTube Kids named (its search, its home screen): id -> when it last did (epoch ms) */
  catalog: Record<string, number>;
}

const MAX_VERDICTS = 6000;
const MAX_HISTORY = 300;
const MAX_RULE_LOG = 120;
const MAX_CATALOG = 8000;
/** A video YouTube Kids has not named for this long no longer counts as being in it */
const CATALOG_KEEP_MS = 60 * 24 * 60 * 60 * 1000;
/** After this many failed screenings a video is left alone until the parent asks again */
export const MAX_TRIES = 3;

const fresh = (): Store => ({ rules: { ...DEFAULT_KIDS_RULES, approvedChannels: [], blockedChannels: [], blockedWords: [], topics: [], searches: [] }, verdicts: {}, videos: {}, history: {}, channels: {}, ruleLog: [], failed: {}, catalog: {} });

let store: Store = fresh();
let file = '';
let dirty: NodeJS.Timeout | undefined;
let log: (m: string) => void = () => undefined;

export const kidsFile = (): string => process.env.KIDS_FILE || path.join(path.dirname(lastFeedDir()), 'kids.json');

/** Reads kids.json (once, at start; tests pass their own file). A missing or broken file starts empty. */
export function loadKids(fromFile: string = kidsFile(), logger?: (m: string) => void): void {
  if (logger) log = logger;
  file = fromFile;
  store = fresh();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Store>;
    if (raw && typeof raw === 'object') {
      store = { ...fresh(), ...raw, rules: cleanRules({ ...DEFAULT_KIDS_RULES, ...(raw.rules || {}) }) };
      for (const k of ['verdicts', 'videos', 'history', 'channels', 'failed', 'catalog'] as const) if (!store[k] || typeof store[k] !== 'object') (store[k] as unknown) = {};
      if (!Array.isArray(store.ruleLog)) store.ruleLog = [];
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`kids: ${file} could not be read (${(e as Error).message}); starting with empty rules`);
  }
}

function changed(): void {
  if (!file || dirty) return;
  dirty = setTimeout(flushKids, 400);
  dirty.unref?.();
}

/** Writes pending changes now (also at shutdown). */
export function flushKids(): void {
  if (dirty) clearTimeout(dirty);
  dirty = undefined;
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    log(`kids: ${file} could not be written (${(e as Error).message})`);
  }
}

// ---------------------------------------------------------------- rules

const cleanList = (v: unknown, maxItems: number, maxLen: number): string[] => {
  const out: string[] = [];
  for (const raw of Array.isArray(v) ? v : []) {
    const s = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (s && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
};

const cleanChannels = (v: unknown): KidsChannel[] => {
  const out: KidsChannel[] = [];
  for (const c of Array.isArray(v) ? v : []) {
    const ch = normalChannel(c as Partial<KidsChannel>);
    if (ch && !out.some((x) => sameChannel(x, ch))) out.push({ ...ch, addedAt: Number((c as KidsChannel).addedAt) || Date.now() });
  }
  return out.slice(0, 500);
};

function cleanRules(r: KidsRules): KidsRules {
  const age = Number(r.childAge);
  const max = Number(r.maxMinutes);
  return {
    mode: r.mode === 'screened' ? 'screened' : 'approved',
    approvedChannels: cleanChannels(r.approvedChannels),
    blockedChannels: cleanChannels(r.blockedChannels),
    blockedWords: cleanList(r.blockedWords, 500, 60),
    topics: cleanList(r.topics, 40, 300),
    searches: cleanList(r.searches, 24, 80),
    baseline: r.baseline !== false,
    childAge: Number.isFinite(age) && age >= 1 && age <= 17 ? Math.round(age) : undefined,
    maxMinutes: Number.isFinite(max) && max >= 1 ? Math.min(600, Math.round(max)) : undefined,
    allowSearch: r.allowSearch === true,
    earnTrust: r.earnTrust !== false,
    youtubeKids: r.youtubeKids === true,
  };
}

export const kidsRules = (): KidsRules => store.rules;

export function patchRules(patch: KidsRulesPatch): KidsRules {
  const p = patch || {};
  const next: KidsRules = { ...store.rules };
  for (const k of ['mode', 'blockedWords', 'topics', 'searches', 'baseline', 'childAge', 'maxMinutes', 'allowSearch', 'earnTrust', 'youtubeKids'] as const) {
    if (k in p) (next as unknown as Record<string, unknown>)[k] = (p as Record<string, unknown>)[k] ?? undefined;
  }
  store.rules = cleanRules(next);
  changed();
  return store.rules;
}

/**
 * The version of what the AI screens against: the topics, the baseline switch and the child's age.
 * Lists of channels and words are not in it (they never reach the AI).
 */
export function topicsVersion(r: KidsRules = store.rules): string {
  const text = JSON.stringify([[...r.topics].map((t) => t.toLowerCase()).sort(), r.baseline, r.childAge ?? null]);
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
}

// ---------------------------------------------------------------- channels

const CHANNEL_ID = /^UC[\w-]{22}$/;
const HANDLE = /^[\w.\-]{1,64}$/;

function normalChannel(c: Partial<KidsChannel> | undefined): KidsChannel | undefined {
  if (!c) return undefined;
  const id = typeof c.id === 'string' && CHANNEL_ID.test(c.id) ? c.id : undefined;
  const h = typeof c.handle === 'string' ? c.handle.replace(/^@/, '') : '';
  const handle = HANDLE.test(h) ? h : undefined;
  if (!id && !handle) return undefined;
  const name = String(c.name || '').replace(/\s+/g, ' ').trim().slice(0, 120) || (handle ? `@${handle}` : id!);
  const avatar = typeof c.avatar === 'string' && /^https:\/\//.test(c.avatar) ? c.avatar.slice(0, 600) : undefined;
  return { id, handle, name, avatar, addedAt: Number(c.addedAt) || Date.now(), ...(c.from === 'kids' ? { from: 'kids' as const } : {}) };
}

/** Same channel: the same id, or (when one side has no id) the same handle. Names never match. */
export function sameChannel(a: { id?: string; handle?: string }, b: { id?: string; handle?: string }): boolean {
  if (a.id && b.id) return a.id === b.id;
  return Boolean(a.handle && b.handle && a.handle.toLowerCase() === b.handle.toLowerCase());
}

const onList = (list: KidsChannel[], v: { channelId?: string; handle?: string }): KidsChannel | undefined => {
  if (!v.channelId && !v.handle) return undefined;
  return list.find((c) => sameChannel(c, { id: v.channelId, handle: v.handle }));
};

/** What "@name", a channel address or a channel id names; undefined for anything else (a video address needs a lookup). */
export function parseChannelRef(ref: string): { id?: string; handle?: string } | undefined {
  const s = String(ref || '').trim();
  if (CHANNEL_ID.test(s)) return { id: s };
  if (/^@[\w.\-]{1,64}$/.test(s)) return { handle: s.slice(1) };
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return undefined;
    const at = /^\/@([^/?#]+)/.exec(u.pathname);
    if (at && HANDLE.test(decodeURIComponent(at[1]))) return { handle: decodeURIComponent(at[1]) };
    const ch = /^\/channel\/(UC[\w-]{22})/.exec(u.pathname);
    if (ch) return { id: ch[1] };
  } catch {
    /* not an address */
  }
  return undefined;
}

/**
 * Puts a channel on the approved or the blocked list (and takes it off the other one), or removes
 * it from both. Returns the rules, or undefined when the channel has neither an id nor a handle.
 */
export function setChannel(action: 'approve' | 'block' | 'remove', channel: Partial<KidsChannel>): KidsRules | undefined {
  const ch = normalChannel(channel);
  if (!ch) return undefined;
  const without = (list: KidsChannel[]): KidsChannel[] => list.filter((c) => !sameChannel(c, ch));
  // a list entry that knew only the handle learns the id (and the other way round) when the same channel comes again
  const known = [...store.rules.approvedChannels, ...store.rules.blockedChannels].find((c) => sameChannel(c, ch));
  // `from` is this change's own: a parent who blocks a channel again makes the block theirs
  const merged: KidsChannel = { ...ch, id: ch.id || known?.id, handle: ch.handle || known?.handle, avatar: ch.avatar || known?.avatar, addedAt: Date.now() };
  store.rules = {
    ...store.rules,
    approvedChannels: action === 'approve' ? [...without(store.rules.approvedChannels), merged] : without(store.rules.approvedChannels),
    blockedChannels: action === 'block' ? [...without(store.rules.blockedChannels), merged] : without(store.rules.blockedChannels),
  };
  changed();
  return store.rules;
}

/** Fills in what a list entry did not know yet (the id behind a handle, the name, the picture). */
export function learnChannel(ch: { id?: string; handle?: string; name?: string; avatar?: string }): void {
  let touched = false;
  for (const list of [store.rules.approvedChannels, store.rules.blockedChannels]) {
    for (const c of list) {
      if (!sameChannel(c, ch)) continue;
      if (!c.id && ch.id && CHANNEL_ID.test(ch.id)) (c.id = ch.id), (touched = true);
      if (!c.handle && ch.handle && HANDLE.test(ch.handle)) (c.handle = ch.handle), (touched = true);
      if (ch.name && (c.name === `@${c.handle}` || c.name === c.id)) (c.name = ch.name.slice(0, 120)), (touched = true);
      if (!c.avatar && ch.avatar && /^https:\/\//.test(ch.avatar)) (c.avatar = ch.avatar), (touched = true);
    }
  }
  if (touched) changed();
}

// ---------------------------------------------------------------- words

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The first of `words` found in `text` as a whole word or phrase, any case ("ass" is not found in
 * "class"; "slot machine" matches across any run of spaces). Undefined when none is.
 */
export function findWord(text: string, words: string[]): string | undefined {
  if (!text) return undefined;
  for (const w of words) {
    const parts = w.trim().split(/\s+/).filter(Boolean).map(escapeRe);
    if (!parts.length) continue;
    if (new RegExp(`(?<![\\p{L}\\p{N}])${parts.join('\\s+')}(?![\\p{L}\\p{N}])`, 'iu').test(text)) return w;
  }
  return undefined;
}

// ---------------------------------------------------------------- the decision

export type KidsDecision =
  /** May be shown (with these parts skipped) */
  | { state: 'allow'; verdict: KidsVerdict }
  /** Never shown; `silent` = not worth a line in the review list (not on an approved channel) */
  | { state: 'block'; verdict: KidsVerdict; silent?: boolean }
  /** Not shown until the AI has screened it */
  | { state: 'wait' };

const channelKeyOf = (v: { channelId?: string; handle?: string }): string | undefined => (v.channelId ? `id:${v.channelId}` : v.handle ? `h:${v.handle.toLowerCase()}` : undefined);

/** One video in TRUST_SAMPLE of a trusted channel is still screened: the same ones every time, by the video's id. */
export const sampled = (id: string): boolean => crypto.createHash('sha1').update(id).digest()[0] % TRUST_SAMPLE === 0;

function channelStats(v: { channelId?: string; handle?: string }): ChannelStats | undefined {
  const byId = v.channelId ? store.channels[`id:${v.channelId}`] : undefined;
  return byId || (v.handle ? store.channels[`h:${v.handle.toLowerCase()}`] : undefined);
}

export function channelTrusted(v: { channelId?: string; handle?: string }): boolean {
  if (!store.rules.earnTrust) return false;
  const st = channelStats(v);
  return Boolean(st && st.clean >= TRUST_AFTER);
}

const verdictOf = (id: string, verdict: 'allow' | 'block', by: KidsVerdict['by'], reason: string): KidsVerdict => ({ id, verdict, by, reason, at: Date.now() });

/** May a child see this video? See the order at the top of this file. */
export function decide(v: KidsCandidate): KidsDecision {
  const r = store.rules;
  const kept = store.verdicts[v.id];
  if (kept?.by === 'parent') return { state: kept.verdict, verdict: kept };

  const blocked = onList(r.blockedChannels, v);
  if (blocked) return { state: 'block', verdict: verdictOf(v.id, 'block', 'rule', `The channel ${blocked.name} is blocked`) };
  const word = findWord([v.title, v.channel, v.desc, (v.tags || []).join(' , ')].filter(Boolean).join(' \n '), r.blockedWords);
  if (word) return { state: 'block', verdict: verdictOf(v.id, 'block', 'rule', `Contains the blocked word "${word}"`) };
  if (r.maxMinutes && v.duration && v.duration > r.maxMinutes * 60) return { state: 'block', verdict: verdictOf(v.id, 'block', 'rule', `Longer than ${r.maxMinutes} minutes`), silent: true };

  // Videos of an approved channel, and of YouTube Kids when that switch is on, are never sent to
  // the AI. A verdict exists for one only because a parent had that very video checked ("Check
  // with AI"): what was found then stands.
  const found = kept?.by === 'ai' && kept.rules === topicsVersion(r) && (kept.verdict === 'block' || kept.skips?.length) ? kept : undefined;
  const approved = onList(r.approvedChannels, v);
  if (approved) {
    if (found) return { state: found.verdict, verdict: found };
    return { state: 'allow', verdict: verdictOf(v.id, 'allow', 'whitelist', `${approved.name} is an approved channel`) };
  }
  if (r.youtubeKids && inKidsCatalog(v.id)) {
    if (found) return { state: found.verdict, verdict: found };
    return { state: 'allow', verdict: verdictOf(v.id, 'allow', 'youtubekids', 'Is in YouTube Kids') };
  }
  if (r.mode === 'approved') return { state: 'block', verdict: verdictOf(v.id, 'block', 'rule', 'Not from an approved channel'), silent: true };

  if (kept?.by === 'ai' && kept.rules === topicsVersion(r)) return { state: kept.verdict, verdict: kept };
  if (channelTrusted(v) && !sampled(v.id)) return { state: 'allow', verdict: verdictOf(v.id, 'allow', 'trust', `${v.channel || 'The channel'} is trusted: its last ${TRUST_AFTER} screened videos were all clean`) };
  return { state: 'wait' };
}

// ---------------------------------------------------------------- YouTube Kids' catalog

/** YouTube Kids named these videos just now (its search or its home screen). */
export function noteKidsCatalog(ids: string[]): void {
  const now = Date.now();
  let fresh = false;
  for (const id of ids) {
    // written again only once a day: the lists are read every few hours
    if (!(now - (store.catalog[id] || 0) < 24 * 60 * 60 * 1000)) fresh = true;
    else continue;
    store.catalog[id] = now;
  }
  if (!fresh) return;
  const all = Object.keys(store.catalog);
  for (const id of all) if (now - store.catalog[id] > CATALOG_KEEP_MS) delete store.catalog[id];
  const left = Object.keys(store.catalog);
  if (left.length > MAX_CATALOG) for (const id of left.sort((a, b) => store.catalog[a] - store.catalog[b]).slice(0, left.length - MAX_CATALOG)) delete store.catalog[id];
  changed();
}

/** YouTube Kids named this video within the last 60 days. */
export const inKidsCatalog = (id: string): boolean => Date.now() - (store.catalog[id] || 0) < CATALOG_KEEP_MS;

// ---------------------------------------------------------------- verdicts

/** Remembers a video's details for the lists (the newest details win). */
export function rememberVideo(v: KidsVideo): void {
  const old = store.videos[v.id];
  store.videos[v.id] = { id: v.id, title: v.title || old?.title || v.id, channel: v.channel || old?.channel, channelId: v.channelId || old?.channelId, handle: v.handle || old?.handle, cover: v.cover || old?.cover, duration: v.duration || old?.duration };
}

export const knownVideo = (id: string): KidsVideo | undefined => store.videos[id];

/**
 * Skips as the player uses them: inside the video, in order, overlapping ones joined, each widened
 * by `pad` seconds on both sides (captions are a second or two off). Parts shorter than a second
 * after cleaning are dropped.
 */
export function cleanSkips(skips: unknown, duration: number | undefined, pad = 1.5): KidsSkip[] {
  const end = duration && duration > 0 ? duration : Number.MAX_SAFE_INTEGER;
  const list: KidsSkip[] = [];
  for (const s of Array.isArray(skips) ? skips : []) {
    const a = Number((s as KidsSkip)?.start);
    const b = Number((s as KidsSkip)?.end);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue;
    const start = Math.max(0, a - pad);
    const stop = Math.min(end, b + pad);
    if (stop - start < 1) continue;
    list.push({ start: Math.round(start * 10) / 10, end: Math.round(stop * 10) / 10, reason: String((s as KidsSkip).reason || '').slice(0, 200) });
  }
  list.sort((x, y) => x.start - y.start);
  const out: KidsSkip[] = [];
  for (const s of list) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
      if (s.reason && !last.reason.includes(s.reason)) last.reason = `${last.reason}; ${s.reason}`.slice(0, 200);
    } else out.push({ ...s });
  }
  return out;
}

/** Seconds of the video the skips take away. */
export const skippedSeconds = (skips: KidsSkip[]): number => skips.reduce((n, s) => n + (s.end - s.start), 0);

function prune(): void {
  const ids = Object.keys(store.verdicts);
  if (ids.length > MAX_VERDICTS) {
    const old = ids.filter((id) => store.verdicts[id].by !== 'parent').sort((a, b) => store.verdicts[a].at - store.verdicts[b].at);
    for (const id of old.slice(0, ids.length - MAX_VERDICTS)) delete store.verdicts[id];
  }
  const hist = Object.keys(store.history);
  if (hist.length > MAX_HISTORY) for (const id of hist.sort((a, b) => store.history[a].at - store.history[b].at).slice(0, hist.length - MAX_HISTORY)) delete store.history[id];
  if (store.ruleLog.length > MAX_RULE_LOG) store.ruleLog = store.ruleLog.slice(-MAX_RULE_LOG);
  const used = new Set<string>([...Object.keys(store.verdicts), ...Object.keys(store.history), ...Object.keys(store.failed), ...store.ruleLog.map((x) => x.id)]);
  for (const id of Object.keys(store.videos)) if (!used.has(id)) delete store.videos[id];
}

/** The AI's verdict for a video, made under the topics as they are now; the channel's record follows. */
export function recordAiVerdict(v: KidsVideo, verdict: 'allow' | 'block', reason: string, skips: KidsSkip[], method: 'captions' | 'video', model: string): KidsVerdict {
  rememberVideo(v);
  const rec: StoredVerdict = { id: v.id, verdict, reason: reason.slice(0, 400), by: 'ai', at: Date.now(), method, model, rules: topicsVersion() };
  if (verdict === 'allow' && skips.length) rec.skips = skips;
  store.verdicts[v.id] = rec;
  delete store.failed[v.id];
  const key = channelKeyOf(v);
  if (key) {
    const st = (store.channels[key] ||= { name: v.channel || (v.handle ? `@${v.handle}` : v.channelId || '?'), id: v.channelId, handle: v.handle, clean: 0, flagged: 0 });
    if (v.channel) st.name = v.channel;
    if (verdict === 'allow' && !skips.length) st.clean++;
    else {
      st.flagged++;
      st.clean = 0;
    }
  }
  prune();
  changed();
  return rec;
}

/** The parent's decision for one video; `clear` forgets it (and any AI verdict, so the video is screened again). */
export function setParentVerdict(v: KidsVideo, action: 'approve' | 'block' | 'clear'): KidsVerdict | undefined {
  rememberVideo(v);
  delete store.failed[v.id];
  if (action === 'clear') {
    delete store.verdicts[v.id];
    prune();
    changed();
    return undefined;
  }
  const rec: StoredVerdict = { id: v.id, verdict: action === 'approve' ? 'allow' : 'block', reason: action === 'approve' ? 'Approved by a parent' : 'Blocked by a parent', by: 'parent', at: Date.now() };
  store.verdicts[v.id] = rec;
  changed();
  return rec;
}

/** A rule blocked this video: one line in the parent's review list (the newest MAX_RULE_LOG). */
export function noteRuleBlock(v: KidsVideo, reason: string): void {
  if (store.ruleLog.some((x) => x.id === v.id && x.reason === reason)) return;
  rememberVideo(v);
  store.ruleLog = store.ruleLog.filter((x) => x.id !== v.id);
  store.ruleLog.push({ id: v.id, reason, at: Date.now() });
  prune();
  changed();
}

/** A screening that failed; after MAX_TRIES the video is left for the parent. Returns the tries so far. */
export function noteScreenFailure(v: KidsVideo, error: string): number {
  rememberVideo(v);
  const f = (store.failed[v.id] ||= { tries: 0, at: 0, error: '' });
  f.tries++;
  f.at = Date.now();
  f.error = error.slice(0, 300);
  changed();
  return f.tries;
}

export const screenFailure = (id: string): { tries: number; at: number; error: string } | undefined => store.failed[id];

/** Videos the AI could not screen after MAX_TRIES tries, newest first. */
export function kidsFailed(): { video: KidsVideo; error: string; at: number }[] {
  return Object.entries(store.failed)
    .filter(([, f]) => f.tries >= MAX_TRIES)
    .map(([id, f]) => ({ video: store.videos[id] || { id, title: id }, error: f.error, at: f.at }))
    .sort((a, b) => b.at - a.at);
}

export function forgetScreenFailure(id: string): void {
  if (store.failed[id]) {
    delete store.failed[id];
    changed();
  }
}

// ---------------------------------------------------------------- history

export function noteWatched(v: KidsVideo, seconds: number): void {
  rememberVideo(v);
  const h = store.history[v.id];
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  // a new play: the first report of a video, or one that starts over after a longer watch
  if (!h) store.history[v.id] = { at: Date.now(), seconds: s, plays: 1 };
  else {
    if (s + 30 < h.seconds && Date.now() - h.at > 60_000) h.plays++;
    h.seconds = Math.max(h.seconds, s);
    h.at = Date.now();
  }
  prune();
  changed();
}

export function kidsHistory(): KidsHistoryEntry[] {
  return Object.entries(store.history)
    .map(([id, h]) => ({ video: store.videos[id] || { id, title: id }, ...h }))
    .sort((a, b) => b.at - a.at);
}

// ---------------------------------------------------------------- the parent's lists

/** Blocked videos and videos with skipped parts, newest first: the AI's, the parent's and the rules'. */
export function kidsReview(limit = 150): KidsReviewEntry[] {
  const out: KidsReviewEntry[] = [];
  const version = topicsVersion();
  for (const v of Object.values(store.verdicts)) {
    if (v.by === 'ai' && v.rules !== version) continue;
    if (v.verdict === 'block' || v.skips?.length || v.by === 'parent') {
      const { rules: _rules, ...rest } = v;
      out.push({ ...rest, video: store.videos[v.id] || { id: v.id, title: v.id } });
    }
  }
  for (const r of store.ruleLog) {
    if (store.verdicts[r.id]?.by === 'parent') continue;
    out.push({ id: r.id, verdict: 'block', reason: r.reason, by: 'rule', at: r.at, video: store.videos[r.id] || { id: r.id, title: r.id } });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

export function kidsChannelRecords(): KidsChannelRecord[] {
  return Object.entries(store.channels)
    .map(([key, st]) => ({ key, name: st.name, id: st.id, handle: st.handle, clean: st.clean, flagged: st.flagged, trusted: store.rules.earnTrust && st.clean >= TRUST_AFTER }))
    .sort((a, b) => b.clean + b.flagged - (a.clean + a.flagged))
    .slice(0, 100);
}

export function kidsCounts(): Record<string, number> {
  const counts: Record<string, number> = { parent: 0, ai: 0, aiStale: 0, blocked: 0, withSkips: 0 };
  const version = topicsVersion();
  for (const v of Object.values(store.verdicts)) {
    if (v.by === 'parent') counts.parent++;
    else if (v.rules === version) counts.ai++;
    else counts.aiStale++;
    if (v.verdict === 'block') counts.blocked++;
    if (v.skips?.length) counts.withSkips++;
  }
  return counts;
}

// ---------------------------------------------------------------- the kids password

const SCRYPT_LEN = 32;

function scrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => crypto.scrypt(password, salt, SCRYPT_LEN, (err, key) => (err ? reject(err) : resolve(key))));
}

export const kidsPasswordSet = (): boolean => Boolean(store.passwordHash);

/** Sets the kids password (at least 4 characters); an empty one turns the kids sign-in off. */
export async function setKidsPassword(password: string): Promise<void> {
  const p = String(password || '');
  if (!p) store.passwordHash = undefined;
  else {
    if (p.length < 4) throw new Error('The kids password needs at least 4 characters');
    const salt = crypto.randomBytes(16);
    store.passwordHash = `scrypt:${salt.toString('hex')}:${(await scrypt(p, salt)).toString('hex')}`;
  }
  changed();
}

export async function kidsPasswordMatches(input: string): Promise<boolean> {
  const [kind, saltHex, hashHex] = String(store.passwordHash || '').split(':');
  if (kind !== 'scrypt' || !saltHex || !hashHex || !input) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const got = await scrypt(input, Buffer.from(saltHex, 'hex'));
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

/**
 * What signs kids cookies besides the server's secret: a new kids password signs every kids device
 * out, like a new site password does for the others.
 */
export const kidsPasswordStamp = (): string => store.passwordHash || '';
