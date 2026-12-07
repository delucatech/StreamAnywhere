/**
 * Kids mode: where the videos come from, and the routes of the kids page (/api/kids/, open to a
 * device signed in with the kids password) and of the Parental controls page (/api/parent/kids,
 * parents only; auth.ts keeps a kids device out of everything that is not listed there).
 *
 * Sources (YouTube only): the newest videos of every approved channel, - in mode "screened" - the
 * results of the parent's search words, and - with the "everything in YouTube Kids" switch on -
 * YouTube Kids' home screen (youtubeKids.ts). Each list is read by yt-dlp / YouTube's search in the
 * background, one at a time, kept three hours (on disk too: a restart shows the rows at once) and
 * served older than that while a fresh one is read. Every video of a list then goes through
 * decide() (kids.ts): allowed ones are offered, undecided ones are put in line for the AI
 * (kidsScreen.ts) and offered once they have a verdict.
 *
 * The check is made again when a video is played: /api/kids/play answers only for a video that is
 * allowed under the rules as they are at that moment, and hands out its files together with the
 * parts to skip. A child cannot ask for an arbitrary video id: only videos the server itself listed
 * or a parent approved are known.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { KidsBlockChannelRequest, KidsBlockChannelResponse, KidsChannel, KidsChannelRequest, KidsHomeResponse, KidsMeResponse, KidsParentState, KidsPlayResponse, KidsRow, KidsRulesPatch, KidsVideo, KidsVideoRequest, KidsVideoResponse, KidsWatchedRequest } from '../../shared/kids';
import type { FeedItem } from '../../shared/types';
import { isSitePassword, requestRole, sitePasswordOn } from './auth';
import { sharedJob } from './jobs';
import { decide, findWord, kidsChannelRecords, kidsCounts, kidsFailed, kidsHistory, kidsPasswordSet, kidsReview, kidsRules, knownVideo, learnChannel, noteKidsCatalog, noteRuleBlock, noteWatched, parseChannelRef, patchRules, rememberVideo, sameChannel, setChannel, setKidsPassword, setParentVerdict, type KidsCandidate } from './kids';
import { GeminiError, geminiConfigured } from './kidsGemini';
import { enqueue, kidsAiStatus, screenNow, screenWaiting } from './kidsScreen';
import { entryToFeedItem, resolveYouTube, searchYouTube, youTubeVideoId, YouTubeError } from './youtube';
import { corpusForAge, youtubeKidsHome, youtubeKidsSearch, type KidsCorpus, type YoutubeKidsRow } from './youtubeKids';
import { playerAnswerRaw } from './youtubePlayer';
import { ytdlpInfo } from './ytdlp';

/** Videos read per channel */
const PER_CHANNEL = 24;
const FRESH_MS = 3 * 60 * 60 * 1000;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** A source is asked for again (which serves the kept list and refreshes a stale one) this long after the last ask */
const REASK_MS = 20 * 60 * 1000;
const LIST_TIMEOUT_MS = 60_000;
const ROW_MAX = 24;

let log: (m: string) => void = () => undefined;

interface Source {
  key: string;
  title: string;
  kind: 'channel' | 'search' | 'ytkids';
  channel?: KidsChannel;
  q?: string;
  /** YouTube Kids' age group (kind ytkids) */
  corpus?: KidsCorpus;
}

interface Listing {
  items: KidsCandidate[];
  /** YouTube Kids' home screen: its categories, one row each (kind ytkids) */
  rows?: YoutubeKidsRow[];
  askedAt: number;
  error?: string;
}

const listings = new Map<string, Listing>();
const queue: Source[] = [];
let loadingNow: string | undefined;
/** Every video a list named, by id: what /api/kids/play may be asked for */
const listed = new Map<string, KidsCandidate>();

const toCandidate = (it: FeedItem): KidsCandidate => ({ id: it.id, title: it.desc || it.id, channel: it.author?.nickname, channelId: it.author?.id, handle: it.author?.uniqueId, duration: it.duration });

const channelUrl = (c: { id?: string; handle?: string }): string => (c.id ? `https://www.youtube.com/channel/${c.id}/videos` : `https://www.youtube.com/@${encodeURIComponent(c.handle || '')}/videos`);

interface ChannelListing {
  channel: { id?: string; handle?: string; name?: string };
  items: KidsCandidate[];
}

/** A channel's newest videos, and what the listing says the channel is (its id, @handle and name). */
async function readChannel(c: { id?: string; handle?: string }): Promise<ChannelListing> {
  const json = await ytdlpInfo({ url: channelUrl(c), flat: true, playlistItems: `1-${PER_CHANNEL}` }, LIST_TIMEOUT_MS);
  const handle = typeof json?.uploader_id === 'string' && json.uploader_id.startsWith('@') ? json.uploader_id.slice(1) : c.handle;
  const channel = { id: typeof json?.channel_id === 'string' ? json.channel_id : c.id, handle, name: typeof json?.channel === 'string' ? json.channel : typeof json?.uploader === 'string' ? json.uploader : undefined };
  const items: KidsCandidate[] = [];
  for (const e of Array.isArray(json?.entries) ? json.entries : []) {
    const it = entryToFeedItem(e);
    if (!it || items.some((x) => x.id === it.id)) continue;
    // a channel's own listing does not repeat the channel on every entry: these are its videos
    items.push({ ...toCandidate(it), channel: channel.name || it.author?.nickname, channelId: channel.id, handle: channel.handle });
  }
  return { channel, items };
}

/**
 * A channel that went on a list knowing only its id or only its @handle is read once, later, to
 * learn the other: a video names its channel by either, and the list has to match both.
 */
function learnLater(ch: { id?: string; handle?: string }): void {
  if (ch.id && ch.handle) return;
  readChannel(ch).then(
    (res) => learnChannel(res.channel),
    (e) => log(`kids: channel ${ch.handle || ch.id} could not be read after it was listed (${String((e as Error).message || e).slice(0, 160)})`),
  );
}

function sources(): Source[] {
  const r = kidsRules();
  const out: Source[] = r.approvedChannels.map((c) => ({ key: `kids-ch-${c.id || `@${(c.handle || '').toLowerCase()}`}`, title: c.name, kind: 'channel' as const, channel: c }));
  if (r.mode === 'screened') for (const q of r.searches) out.push({ key: `kids-q-${q.toLowerCase()}`, title: q, kind: 'search', q });
  if (r.youtubeKids) {
    const corpus = corpusForAge(r.childAge);
    out.push({ key: `kids-yk-home-${corpus.toLowerCase()}`, title: 'YouTube Kids', kind: 'ytkids', corpus });
  }
  return out;
}

async function load(s: Source): Promise<void> {
  const prev = listings.get(s.key);
  try {
    if (s.kind === 'ytkids') {
      const rows = await sharedJob<YoutubeKidsRow[]>(s.key, () => youtubeKidsHome(s.corpus!, log), { freshMs: FRESH_MS, keepMs: KEEP_MS, persist: true, log });
      const all = rows.flatMap((r) => r.items);
      noteKidsCatalog(all.map((v) => v.id));
      listings.set(s.key, { items: all, rows, askedAt: Date.now() });
      for (const v of all) listed.set(v.id, v);
      return;
    }
    const items = await sharedJob<KidsCandidate[]>(
      s.key,
      async () => {
        if (s.kind === 'channel') {
          const res = await readChannel(s.channel!);
          learnChannel(res.channel);
          return res.items;
        }
        const res = await searchYouTube(s.q!, 0, log);
        return res.items.map(toCandidate);
      },
      { freshMs: FRESH_MS, keepMs: KEEP_MS, persist: true, log },
    );
    listings.set(s.key, { items, askedAt: Date.now() });
    for (const v of items) listed.set(v.id, v);
  } catch (e) {
    const error = (e as Error).message || String(e);
    log(`kids: ${s.kind} "${s.title}" could not be listed (${error.slice(0, 200)})`);
    listings.set(s.key, { items: prev?.items || [], askedAt: Date.now(), error });
  }
}

async function runQueue(): Promise<void> {
  if (loadingNow) return;
  for (;;) {
    const s = queue.shift();
    if (!s) break;
    loadingNow = s.key;
    try {
      await load(s);
    } finally {
      loadingNow = undefined;
    }
  }
}

/** Queues every source that was never read or not asked for lately. Returns how many lists are still to come. */
function refreshSources(): number {
  const now = Date.now();
  const all = sources();
  const keys = new Set(all.map((s) => s.key));
  for (const k of [...listings.keys()]) if (!keys.has(k)) listings.delete(k);
  for (const s of all) {
    const l = listings.get(s.key);
    if ((!l || now - l.askedAt > REASK_MS) && loadingNow !== s.key && !queue.some((q) => q.key === s.key)) queue.push(s);
  }
  void runQueue();
  return all.filter((s) => !listings.has(s.key)).length;
}

/** The videos of a list a child may see now; undecided ones go in line for the AI. */
function allowedOf(items: KidsCandidate[], screen: boolean): KidsVideo[] {
  const out: KidsVideo[] = [];
  for (const v of items) {
    const d = decide(v);
    if (d.state === 'allow') out.push(publicVideo(v));
    else if (d.state === 'wait') {
      if (screen) enqueue(v);
    } else if (!d.silent) noteRuleBlock(v, d.verdict.reason);
  }
  return out;
}

const publicVideo = (v: KidsVideo): KidsVideo => ({ id: v.id, title: v.title, channel: v.channel, channelId: v.channelId, handle: v.handle, duration: v.duration, cover: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg` });

function home(): KidsHomeResponse {
  const r = kidsRules();
  const loading = refreshSources();
  const rows: KidsRow[] = [];
  const perSource: KidsVideo[][] = [];
  for (const s of sources()) {
    const l = listings.get(s.key);
    // YouTube Kids' home screen is several rows (its categories); every other source is one
    for (const part of s.kind === 'ytkids' ? l?.rows || [] : [{ title: s.title, items: l?.items || [] }]) {
      const items = allowedOf(part.items, true).slice(0, ROW_MAX);
      if (!items.length) continue;
      perSource.push(items);
      rows.push({ title: part.title, items });
    }
  }
  // single videos a parent approved that no row shows
  const shown = new Set(rows.flatMap((x) => x.items.map((v) => v.id)));
  const picked = kidsReview(400)
    .filter((e) => e.by === 'parent' && e.verdict === 'allow' && !shown.has(e.id))
    .map((e) => publicVideo(e.video))
    .slice(0, ROW_MAX);
  if (picked.length) {
    perSource.push(picked);
    rows.push({ title: 'Picked for you', items: picked });
  }
  // "Watch again": what was played before and is still allowed
  const again = kidsHistory()
    .filter((h) => decide(listed.get(h.video.id) || h.video).state === 'allow')
    .slice(0, 12)
    .map((h) => publicVideo(h.video));
  // a mix on top: two from each row in turn, the ones not watched yet first
  const watched = new Set(kidsHistory().map((h) => h.video.id));
  const mix: KidsVideo[] = [];
  for (let i = 0; mix.length < ROW_MAX && perSource.some((l) => l.length > i); i += 2) {
    for (const l of perSource) for (const v of l.slice(i, i + 2)) if (!mix.some((x) => x.id === v.id)) mix.push(v);
  }
  mix.sort((a, b) => Number(watched.has(a.id)) - Number(watched.has(b.id)));
  const top: KidsRow[] = [];
  if (rows.length > 1 && mix.length) top.push({ title: 'For you', items: mix.slice(0, ROW_MAX) });
  if (again.length) top.push({ title: 'Watch again', items: again });
  const all = [...top, ...rows];
  let notice: string | undefined;
  if (!all.length && !loading) {
    if (!r.approvedChannels.length && !(r.mode === 'screened' && r.searches.length) && !r.youtubeKids) notice = 'No channels are approved yet. A parent can add some under Parental controls.';
    else if (screenWaiting().length) notice = 'Videos are being checked. They appear here as soon as they are ready.';
    else notice = 'Nothing to show right now.';
  }
  return { rows: all, waiting: screenWaiting().length, loading, notice, allowSearch: r.allowSearch };
}

/** A video's details by its id: what a list or an earlier lookup knows, else YouTube's player answer. */
async function videoById(id: string): Promise<KidsCandidate> {
  const known = listed.get(id) || knownVideo(id);
  try {
    const json = await playerAnswerRaw(id, log);
    const vd = json?.videoDetails || {};
    if (vd.videoId === id) {
      return {
        id,
        title: typeof vd.title === 'string' && vd.title ? vd.title : known?.title || id,
        channel: typeof vd.author === 'string' ? vd.author : known?.channel,
        channelId: typeof vd.channelId === 'string' ? vd.channelId : known?.channelId,
        handle: known?.handle,
        duration: Number(vd.lengthSeconds) > 0 ? Number(vd.lengthSeconds) : known?.duration,
        desc: typeof vd.shortDescription === 'string' ? vd.shortDescription : undefined,
        tags: Array.isArray(vd.keywords) ? vd.keywords.filter((k: unknown) => typeof k === 'string').slice(0, 40) : undefined,
      };
    }
  } catch (e) {
    log(`kids: details of ${id} could not be read (${(e as Error).message})`);
  }
  return known || { id, title: id };
}

const videoIdOf = (ref: unknown): string | undefined => {
  const s = String(ref || '').trim();
  return /^[\w-]{11}$/.test(s) ? s : youTubeVideoId(s);
};

function parentState(): KidsParentState {
  // What the kids screen would show is worked out here too: a parent who adds a channel or a search
  // word sets the lists and the AI to work at once, not only when a child next opens the screen.
  const loading = home().loading;
  return {
    rules: kidsRules(),
    passwordSet: kidsPasswordSet(),
    sitePassword: sitePasswordOn(),
    ai: kidsAiStatus(),
    loading,
    review: kidsReview(),
    waiting: screenWaiting(),
    failed: kidsFailed(),
    history: kidsHistory().slice(0, 100),
    channels: kidsChannelRecords(),
    counts: kidsCounts(),
  };
}

export function registerKids(app: FastifyInstance, limit: { config: { rateLimit: { max: number; timeWindow: string } } }): void {
  log = (m) => app.log.info({ what: 'kids' }, m);

  // ---- the kids page (a kids device or a parent)
  app.get('/api/kids/me', async (req): Promise<KidsMeResponse> => ({ role: requestRole(req) === 'kid' ? 'kid' : 'parent' }));

  app.get('/api/kids/home', async (_req, reply): Promise<KidsHomeResponse> => {
    reply.header('cache-control', 'no-store');
    return home();
  });

  app.post<{ Body: { id?: string; ahead?: boolean } }>('/api/kids/play', limit, async (req, reply) => {
    const id = videoIdOf(req.body?.id);
    const v = id ? listed.get(id) || knownVideo(id) : undefined;
    if (!id || !v) return reply.code(404).send({ error: 'This video is not available' });
    const d = decide(v);
    if (d.state !== 'allow') return reply.code(403).send({ error: d.state === 'wait' ? 'This video is still being checked' : 'This video is not available' });
    try {
      const res = await resolveYouTube(`https://www.youtube.com/watch?v=${id}`, log, undefined, undefined, { ahead: req.body?.ahead === true });
      rememberVideo({ ...v, duration: v.duration || res.duration });
      const out: KidsPlayResponse = { ...res, skips: d.verdict.skips || [] };
      return out;
    } catch (e) {
      const err = e as Error;
      // the reason is for the log (and /api/log); a child's screen gets one plain sentence
      req.log.warn({ err: err.message, id }, 'kids play failed');
      log(`kids: ${id} could not be played: ${err.message}`);
      return reply.code(e instanceof YouTubeError ? e.status : 502).send({ error: 'This video cannot be played right now' });
    }
  });

  // "Block channel" on the kids screen itself. A kids device may do this without the parent's
  // password because it can only take videos away; the Parental controls list it and can undo it.
  app.post<{ Body: KidsBlockChannelRequest }>('/api/kids/block-channel', limit, async (req, reply) => {
    const id = videoIdOf(req.body?.id);
    const v = id ? listed.get(id) || knownVideo(id) : undefined;
    if (!v || !(v.channelId || v.handle)) return reply.code(404).send({ error: 'The channel of this video is not known' });
    const kid = requestRole(req) === 'kid';
    const rules = setChannel('block', { id: v.channelId, handle: v.handle, name: v.channel, ...(kid ? { from: 'kids' as const } : {}) });
    if (!rules) return reply.code(400).send({ error: 'That is not a YouTube channel' });
    const ch = rules.blockedChannels[rules.blockedChannels.length - 1];
    req.log.info({ channel: ch.handle || ch.id, by: kid ? 'kids screen' : 'parent, on the kids screen' }, 'kids channel blocked');
    learnLater(ch);
    const out: KidsBlockChannelResponse = { ok: true, channel: ch.name };
    return out;
  });

  app.post<{ Body: KidsWatchedRequest }>('/api/kids/watched', async (req, reply) => {
    const id = videoIdOf(req.body?.id);
    const v = id ? listed.get(id) || knownVideo(id) : undefined;
    if (!v || decide(v).state !== 'allow') return reply.code(404).send({ error: 'Unknown video' });
    noteWatched(v, Number(req.body?.seconds) || 0);
    return { ok: true };
  });

  app.get<{ Querystring: { q?: string } }>('/api/kids/search', limit, async (req, reply) => {
    const r = kidsRules();
    const q = String(req.query.q || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!r.allowSearch) return reply.code(403).send({ error: 'Search is turned off' });
    if (!q) return { items: [], waiting: 0 };
    // a search for a blocked word finds nothing (and is not sent to YouTube)
    if (findWord(q, r.blockedWords)) return { items: [], waiting: 0 };
    try {
      let items: KidsCandidate[];
      if (r.youtubeKids) {
        // YouTube Kids' own search: what it finds is in its catalog, and shown at once
        items = await youtubeKidsSearch(q, corpusForAge(r.childAge), log);
        noteKidsCatalog(items.map((v) => v.id));
      } else items = (await searchYouTube(q, 0, log)).items.map(toCandidate);
      for (const v of items) listed.set(v.id, v);
      const before = screenWaiting().length;
      const allowed = allowedOf(items, r.mode === 'screened');
      return { items: allowed, waiting: Math.max(0, screenWaiting().length - before) };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  // ---- Parental controls (parents only; auth.ts already keeps kids devices out of /api/parent/)
  const parentOnly = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (requestRole(req) === 'parent') return true;
    void reply.code(403).send({ error: 'Parents only' });
    return false;
  };

  app.get('/api/parent/kids', async (req, reply) => {
    if (!parentOnly(req, reply)) return reply;
    reply.header('cache-control', 'no-store');
    return parentState();
  });

  app.post<{ Body: KidsRulesPatch }>('/api/parent/kids/rules', async (req, reply) => {
    if (!parentOnly(req, reply)) return reply;
    patchRules(req.body || {});
    return parentState();
  });

  app.post<{ Body: { password?: string } }>('/api/parent/kids/password', limit, async (req, reply) => {
    if (!parentOnly(req, reply)) return reply;
    try {
      if (await isSitePassword(String(req.body?.password || ''))) return reply.code(400).send({ error: 'The kids password must be different from your own password' });
      await setKidsPassword(String(req.body?.password || ''));
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    req.log.info(kidsPasswordSet() ? 'kids password set' : 'kids password removed');
    return parentState();
  });

  app.post<{ Body: KidsChannelRequest }>('/api/parent/kids/channel', limit, async (req, reply) => {
    if (!parentOnly(req, reply)) return reply;
    const b = req.body || ({} as KidsChannelRequest);
    if (!['approve', 'block', 'remove'].includes(b.action)) return reply.code(400).send({ error: 'action must be approve, block or remove' });
    let ch: { id?: string; handle?: string; name?: string } | undefined = b.channel && (b.channel.id || b.channel.handle) ? b.channel : undefined;
    const ref = String(b.ref || '').trim();
    if (!ch && ref) {
      ch = parseChannelRef(ref);
      if (!ch) {
        // a video's address: its channel is meant
        const id = videoIdOf(ref);
        if (id) {
          const v = await videoById(id);
          if (v.channelId || v.handle) ch = { id: v.channelId, handle: v.handle, name: v.channel };
        }
      }
    }
    if (!ch) return reply.code(400).send({ error: 'Enter a channel as @name, its address, or the address of one of its videos' });
    if (b.action !== 'remove') {
      const already = [...kidsRules().approvedChannels, ...kidsRules().blockedChannels].find((c) => sameChannel(c, ch!));
      if (!ch.name && already) ch = { ...ch, name: already.name };
      // A channel typed by hand (no name yet) is read once: it proves the channel exists, and names
      // its id, @handle and title. A channel taken from a video is saved at once - the video proves
      // it exists, and reading it takes yt-dlp several seconds the button should not wait for; what
      // is missing is learnt afterwards (its first listing when approved, learnLater when blocked).
      if (!ch.name) {
        try {
          const res = await readChannel(ch);
          ch = { id: res.channel.id || ch.id, handle: res.channel.handle || ch.handle, name: res.channel.name || ch.name };
          for (const v of res.items) listed.set(v.id, v);
        } catch (e) {
          const msg = (e as Error).message || String(e);
          if (/does not exist|not found|404/i.test(msg)) return reply.code(404).send({ error: `That channel was not found on YouTube` });
          // YouTube did not answer: the channel goes on the list as given, and learns the rest with its first listing
          log(`kids: channel ${ch.handle || ch.id} could not be read while adding it (${msg.slice(0, 160)})`);
        }
      }
    }
    if (!setChannel(b.action, ch)) return reply.code(400).send({ error: 'That is not a YouTube channel' });
    if (b.action === 'block') learnLater(ch);
    req.log.info({ channel: ch.handle || ch.id, action: b.action }, 'kids channel list changed');
    return parentState();
  });

  app.post<{ Body: KidsVideoRequest }>('/api/parent/kids/video', limit, async (req, reply) => {
    if (!parentOnly(req, reply)) return reply;
    const b = req.body || ({} as KidsVideoRequest);
    const id = videoIdOf(b.ref);
    if (!id) return reply.code(400).send({ error: 'Enter the address of a YouTube video' });
    if (!['approve', 'block', 'clear', 'screen'].includes(b.action)) return reply.code(400).send({ error: 'action must be approve, block, clear or screen' });
    const v = await videoById(id);
    listed.set(id, v);
    const video = publicVideo(v);
    if (b.action !== 'screen') {
      const verdict = setParentVerdict(v, b.action);
      const out: KidsVideoResponse & { state: KidsParentState } = { video, verdict, state: parentState() };
      return out;
    }
    if (!geminiConfigured()) return reply.code(503).send({ error: 'The AI is not set up on this server (GEMINI_API_KEY)' });
    try {
      const res = await screenNow(v);
      const out: KidsVideoResponse & { state: KidsParentState } = { video, verdict: res.verdict, note: res.note, state: parentState() };
      return out;
    } catch (e) {
      const err = e as Error;
      req.log.warn({ err: err.message, id }, 'kids screening on request failed');
      return reply.code(e instanceof GeminiError && e.kind === 'limit' ? 429 : 502).send({ error: err.message });
    }
  });
}

/** Tests: forget every list. */
export function resetKidsSources(): void {
  listings.clear();
  listed.clear();
  queue.length = 0;
}
