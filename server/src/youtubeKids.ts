/**
 * YouTube Kids' own catalog: its search and its home screen (Shows, Music, Learning, Explore),
 * asked the way the youtubekids.com page asks (the WEB_KIDS client of YouTube's internal API), as a
 * guest. No sign-in, no browser, no key.
 *
 * Kids mode uses it for one rule ("everything that is in YouTube Kids is allowed", kids.ts): a
 * video counts as being in YouTube Kids when this search or this home screen named it. There is no
 * way to ask about one video: YouTube Kids' player answers the server "The page needs to be
 * reloaded" for every video, in the catalog or not (probed 2026-12-07).
 *
 * What YouTube Kids offers depends on the age setting of its profile ("corpus"): preschool (4 and
 * under), younger (5 to 8), older (9 to 12). The parent's "child's age" picks it. This is YouTube's
 * filter, not ours: a search for scary words still finds what YouTube Kids holds for that age.
 */
import * as zlib from 'node:zlib';
import { openUpstream, readBody } from './http';
import type { KidsCandidate } from './kids';

export type KidsCorpus = 'PRESCHOOL' | 'YOUNGER' | 'TWEEN';

/** YouTube Kids' age groups: 4 and under, 5 to 8, 9 to 12. No age given: the middle one. */
export const corpusForAge = (age: number | undefined): KidsCorpus => (!age ? 'YOUNGER' : age <= 4 ? 'PRESCHOOL' : age <= 8 ? 'YOUNGER' : 'TWEEN');

const HOST = 'www.youtubekids.com';
const CLIENT_VERSION = '2.20261201.00.00';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TIMEOUT_MS = 15_000;
/** The categories a YouTube Kids profile has switched on (the page sends them all) */
const CATEGORIES = ['approved_for_you', 'black_joy', 'camp', 'collections', 'earth', 'explore', 'favorites', 'gaming', 'halloween', 'hero', 'learning', 'move', 'music', 'reading', 'shared_by_parents', 'shows', 'soccer', 'sports', 'spotlight', 'winter'];

const context = (corpus: KidsCorpus): unknown => ({
  client: {
    clientName: 'WEB_KIDS',
    clientVersion: CLIENT_VERSION,
    hl: 'en',
    gl: 'US',
    kidsAppInfo: {
      categorySettings: { enabledCategories: CATEGORIES },
      contentSettings: { corpusPreference: `KIDS_CORPUS_PREFERENCE_${corpus}`, kidsNoSearchMode: 'YT_KIDS_NO_SEARCH_MODE_OFF' },
    },
  },
});

/** One call of YouTube Kids' API: (endpoint, body without the context, age group) -> the JSON answer. */
export type YoutubeKidsTransport = (endpoint: 'search' | 'browse', body: Record<string, unknown>, corpus: KidsCorpus) => Promise<any>;

const httpTransport: YoutubeKidsTransport = async (endpoint, body, corpus) => {
  const { res, status } = await openUpstream(`https://${HOST}/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    body: JSON.stringify({ context: context(corpus), ...body }),
    headers: {
      'content-type': 'application/json',
      'accept-encoding': 'gzip',
      'user-agent': UA,
      origin: `https://${HOST}`,
      'x-youtube-client-name': '76',
      'x-youtube-client-version': CLIENT_VERSION,
    },
    allowlist: [HOST],
    timeoutMs: TIMEOUT_MS,
  });
  let buf = await readBody(res, 6 * 1024 * 1024);
  if (res.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
  if (status !== 200) throw new Error(`YouTube Kids answered ${status}`);
  return JSON.parse(buf.toString('utf8'));
};
let transport: YoutubeKidsTransport = httpTransport;
/** Tests: replace the requests (undefined restores them). */
export const setYoutubeKidsTransport = (t: YoutubeKidsTransport | undefined): void => {
  transport = t || httpTransport;
};

const text = (v: any): string => (typeof v?.simpleText === 'string' ? v.simpleText : Array.isArray(v?.runs) ? v.runs.map((r: any) => r?.text || '').join('') : '');

/** "7:38" or "1:02:47" -> seconds */
function seconds(clock: string): number | undefined {
  const parts = clock.trim().split(':').map(Number);
  if (!parts.length || parts.length > 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return parts.reduce((sum, n) => sum * 60 + n, 0) || undefined;
}

/** Every video an answer names (its compactVideoRenderer entries), in order, each once. */
export function parseKidsVideos(json: unknown): KidsCandidate[] {
  const out: KidsCandidate[] = [];
  const seen = new Set<string>();
  const walk = (o: any, depth: number): void => {
    if (!o || typeof o !== 'object' || depth > 40) return;
    if (Array.isArray(o)) {
      for (const x of o) walk(x, depth + 1);
      return;
    }
    const v = o.compactVideoRenderer;
    if (v && typeof v.videoId === 'string' && /^[\w-]{11}$/.test(v.videoId) && !seen.has(v.videoId)) {
      seen.add(v.videoId);
      const by = v.longBylineText?.runs?.[0] || v.shortBylineText?.runs?.[0];
      const base = by?.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl;
      const channelId = v.kidsVideoOwnerExtension?.externalChannelId || by?.navigationEndpoint?.browseEndpoint?.browseId;
      out.push({
        id: v.videoId,
        title: text(v.title) || v.videoId,
        channel: text(v.longBylineText) || text(v.shortBylineText) || undefined,
        channelId: typeof channelId === 'string' && /^UC[\w-]{22}$/.test(channelId) ? channelId : undefined,
        handle: typeof base === 'string' && base.startsWith('/@') ? decodeURIComponent(base.slice(2)) : undefined,
        duration: seconds(text(v.lengthText)),
      });
    }
    for (const k of Object.keys(o)) if (k !== 'compactVideoRenderer') walk(o[k], depth + 1);
  };
  walk(json, 0);
  return out;
}

/** YouTube Kids' search results for the age group. */
export async function youtubeKidsSearch(q: string, corpus: KidsCorpus, log: (m: string) => void): Promise<KidsCandidate[]> {
  const t0 = Date.now();
  const items = parseKidsVideos(await transport('search', { query: q }, corpus));
  log(`youtube kids search "${q.slice(0, 60)}" (${corpus.toLowerCase()}): ${items.length} videos, ${Date.now() - t0} ms`);
  return items;
}

export interface YoutubeKidsRow {
  title: string;
  items: KidsCandidate[];
}

/**
 * YouTube Kids' home screen: one row per category (Shows, Music, Learning, Explore). The first
 * answer carries the first category's videos and names the others, which are asked for one by one.
 * A category that fails is left out; no category at all is an error.
 */
export async function youtubeKidsHome(corpus: KidsCorpus, log: (m: string) => void): Promise<YoutubeKidsRow[]> {
  const t0 = Date.now();
  const first = await transport('browse', { browseId: 'FEkids_home' }, corpus);
  const anchors: any[] = first?.contents?.kidsHomeScreenRenderer?.anchors || [];
  const rows: YoutubeKidsRow[] = [];
  for (const a of anchors) {
    const r = a?.anchoredSectionRenderer;
    const title = typeof r?.title === 'string' ? r.title : text(r?.title);
    if (!r || !title) continue;
    let items = parseKidsVideos(r.content);
    const ep = r.navigationEndpoint?.browseEndpoint;
    if (!items.length && ep?.browseId) {
      try {
        const more = await transport('browse', { browseId: ep.browseId, params: ep.params }, corpus);
        const section = (more?.contents?.kidsHomeScreenRenderer?.anchors || []).map((x: any) => x?.anchoredSectionRenderer).find((x: any) => x?.content && (x.title === title || text(x.title) === title));
        items = parseKidsVideos(section ? section.content : more?.contents);
      } catch (e) {
        log(`youtube kids home: "${title}" could not be read (${(e as Error).message})`);
      }
    }
    if (items.length) rows.push({ title, items });
  }
  if (!rows.length) throw new Error('YouTube Kids named no videos on its home screen');
  log(`youtube kids home (${corpus.toLowerCase()}): ${rows.map((r) => `${r.title} ${r.items.length}`).join(', ')}, ${Date.now() - t0} ms`);
  return rows;
}
