import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { EXPLORE_CATEGORIES, YOUTUBE_CATEGORIES, platformOf } from '../../shared/types';
import type { TikTokAccountRequest, TikTokAccountsResponse, AvatarRequest, AvatarResponse, CommentRepliesRequest, CommentsRequest, Platform as PlatformId, ConversationRequest, DownloadProbeRequest, InboxCancelResponse, LibraryCategoryRequest, LibraryEntryPatch, LibrarySaveRequest, DownloadStartRequest, FeedItem, FeedRequest, FeedResponse, FollowRequest, HealthResponse, ServerStatus, ProbeRequest, ProfileRequest, ProfileResponse, ReportRequest, ResolveRequest, ResolveResponse, SearchRequest, SearchResponse, SendMessageRequest, SessionActionRequest, SessionInputRequest, SessionLoginRequest, SessionStatus } from '../../shared/types';
import { registerAuth } from './auth';
import { flushKids, loadKids } from './kids';
import { registerKids } from './kidsRoutes';
import { setKidsScreenLogger } from './kidsScreen';
import { mirrorStats, registerMirror, shutdownMirror } from './mirror';
import { config, findUp } from './config';
import { registerProxyRoutes } from './proxy';
import { isTikTokUrl, probeUrl, resolveTikTokNative, TikTokError } from './tiktok';
import { detectFfmpeg } from './ffmpeg';
import { cancelJob, DOWNLOAD_SOURCES, DownloadError, downloaderStats, getJob, jobFile, jobServed, MAX_BYTES, probeDownload, setDownloaderLogger, shutdownDownloader, startDownload } from './downloader';
import { addCategory, cleanHint, deleteCategory, deleteEntry, deleteFile, entryOptions, flushLibrary, LibraryError, libraryState, libraryStats, patchEntry, refreshEntry, renameCategory, saveLink, setLibraryLogger, thumbFile } from './library';
import { cancelImport, dismissImport, fileInfo, importLink, importStats, resumeImports, startImport, sweepFiles } from './libraryFiles';
import { daemonStatus, detectYtDlp, resolveWithYtDlp, setYtDlpLogger, shutdownYtDlp, warmYtDlp } from './ytdlp';
import { guestLastGoodVideo, tiktokGuestStatus } from './tiktokGuest';
import { closeTlsBridge, setTlsBridgeLogger } from './tlsBridge';
import { activeAccountId, TikTokAccountError } from './tiktokAccounts';
import { logStream, recentLog } from './logbuf';
import { defaultExpiry, mediaCount, registerMedia } from './mediaStore';
import { hostAllowed } from './ssrf';
import { EXPLORE_DEFAULT_CATEGORY, FeedError, fetchExploreFeed, normalizeExploreOptions, type ExploreResult } from './feed';
import { addTikTokAccount, onTikTokAccountChange, removeTikTokAccount, setTikTokDirect, switchTikTokAccount, tiktokAccountList, tiktokDirectOn, wireReport, cancelLogin, fetchExploreViaBrowser, fetchForYou, forYouCheap, forYouPutBack, forYouQuick, forYouStock, forYouWantsWarm, forYouWarm, headlessRunning, logout, parkHeadlessBrowser, rememberLog, workState, sessionInput, sessionLog, sessionProbe, sessionStatus, sessionSupported, shutdownBrowsers, startLogin } from './session';
import { Reservoir, type ReservoirStats } from './reservoir';
import { hasBatch, reviveItems, slimItems } from './lastBatch';
import { invalidateJobs, jobStats, sharedJob } from './jobs';
import { getProgress } from './progress';
import { registerActivity } from './activityRoutes';
import { say } from './activity';
import { cancelInboxReads, cancelReads, commentsDebug, conversation, fetchCommentReplies, fetchComments, fetchCommentsAsGuest, fetchProfile, followUser, inbox, inboxDebug, isCancelled, searchTikTok, sendMessage, SocialError } from './social';
import { channelVideos, exploreYouTube, isYouTubeUrl, recommendedYouTube, recommendedYouTubeTv, resolveYouTube, searchYouTube, setYouTubeRoomMaker, withYouTubeAvatars, youTubeCategory, YouTubeError, youtubeSlowLookups } from './youtube';
import { avatarRefreshing, channelAvatar, loadAvatarStore, saveAvatarStore, youtubeAvatarStatus } from './youtubeAvatar';
import { youtubePlayerStatus } from './youtubePlayer';
import { youtubeSearchStatus } from './youtubeSearch';
import { exploreInstagram, followInstagram, forYouInstagram, instagramCategory, instagramFollowStates, instagramStats, InstagramError, isInstagramUrl, parkInstagramBrowser, pauseInstagramPages, profileInstagram, resolveInstagram, searchInstagram, setInstagramLogger, shutdownInstagram } from './instagram';
import { instagramCancelLogin, instagramLoginInput, instagramLogout, instagramMaySignIn, instagramSessionLog, ensureInstagramSession, instagramSessionLost, instagramSessionStatus, instagramSignedIn, instagramStartLogin, InstagramSessionError, setInstagramSessionLogger, shutdownInstagramSession } from './instagramSession';
import { setYouTubeSessionLogger, shutdownYouTubeSession, youtubeCancelLogin, youtubeCookieFile, youtubeLogout, youtubeSessionLog, youtubeSessionLost, youtubeSessionStatus, youtubeSignInKind, youtubeStartLogin, YouTubeSessionError } from './youtubeSession';
import { TvAuthError } from './youtubeTv';
import { exploreFacebook, facebookCategory, facebookStats, FacebookError, forYouFacebook, isFacebookUrl, profileFacebook, resolveFacebook, searchFacebook, setFacebookLogger } from './facebook';
import { flushLiveTv, liveTvBusy, liveTvStats, registerLiveTv, setLiveTvLogger } from './livetv';
import { serverPressure } from './pressure';
import { createTopUpQueue, type TopUpJob } from './homeTopUps';
import { ensureFacebookSession, facebookCancelLogin, facebookLogout, facebookMaySignIn, facebookSessionLog, facebookSessionLost, facebookSessionStatus, facebookSignedIn, facebookStartLogin, FacebookSessionError, setFacebookSessionLogger, shutdownFacebookSession } from './facebookSession';

/** After the browser path rescued an explore request, prefer it for a while (datacenter IPs). */
let exploreViaBrowserUntil = 0;
const EXPLORE_VIA_BROWSER_ENV = /^(1|true|yes)$/i.test(process.env.EXPLORE_VIA_BROWSER || '');

/**
 * One Explore batch from TikTok: the plain request first, the headless browser as rescue (and
 * preferred for 15 min after a rescue, since datacenter IPs get refused by the plain request).
 */
async function fetchExploreAny(category: number, count: number, log: (m: string) => void, warn: (err: string, msg: string) => void, idle = false): Promise<ExploreResult> {
  const browserOk = sessionSupported().ok;
  // an idle top-up (nobody watching) never starts the headless browser: the plain request, or nothing
  const viaBrowser = { noLaunch: idle };
  if (browserOk && (EXPLORE_VIA_BROWSER_ENV || Date.now() < exploreViaBrowserUntil)) {
    try {
      return await fetchExploreViaBrowser(category, count, log, viaBrowser);
    } catch (e) {
      if (!idle) warn((e as Error).message, 'explore via browser failed; trying the direct request');
    }
  }
  try {
    return await fetchExploreFeed({ category, count, log });
  } catch (e) {
    if (!browserOk) throw e;
    if (!idle) warn((e as Error).message, 'direct explore request failed; trying through the headless browser');
    const r = await fetchExploreViaBrowser(category, count, log, viaBrowser);
    r.warnings.push('direct explore request was blocked; served through the headless browser');
    exploreViaBrowserUntil = Date.now() + 15 * 60 * 1000;
    return r;
  }
}

/**
 * Explore stock per category, filled in the background while someone is watching (see reservoir.ts).
 *
 * Measured 2026-10-10: TikTok answers the same category+count from a cache for about a minute (a
 * repeat within seconds is identical), while a different count gives a fresh sample at once; the
 * pool behind "All" holds roughly 110 distinct videos per minute, then repeats until it rotates.
 * So every fill uses a different count, and "All" borrows from another category when it runs dry.
 */
const exploreReservoirs = new Map<number, Reservoir>();
function exploreReservoir(category: number, log: (m: string) => void, warn: (err: string, msg: string) => void): Reservoir {
  let r = exploreReservoirs.get(category);
  if (!r) {
    r = new Reservoir(
      `explore ${category}`,
      ({ count, index, lastAdded, idle }) => {
        const n = Math.max(12, count - (index % 8));
        let cat = category;
        if (category === EXPLORE_DEFAULT_CATEGORY && lastAdded !== undefined && lastAdded < 5) {
          const others = EXPLORE_CATEGORIES.filter((c) => c.id !== category);
          cat = others[index % others.length].id;
          log(`explore ${category}: pool dry (${lastAdded} new last time), borrowing from category ${cat}`);
        }
        return fetchExploreAny(cat, n, log, warn, idle);
      },
      // Kept stocked around the clock once used (one call an hour: TikTok's play URLs last about an
      // hour), so the first open of the day is answered from the stock, not after TikTok.
      { log, persistKey: `tiktok-explore-${category}`, keepStocked: true },
    );
    exploreReservoirs.set(category, r);
  }
  return r;
}
export const exploreStock = (): Record<string, ReservoirStats> => Object.fromEntries([...exploreReservoirs].map(([k, v]) => [String(k), v.stats]));

/**
 * YouTube guest Explore stock per category: page after page of the hashtag's Shorts tab. "All"
 * rotates through the other hashtags, a page of each in turn.
 */
const youtubeReservoirs = new Map<number, Reservoir>();
function youtubeReservoir(categoryId: number, log: (m: string) => void): Reservoir {
  let r = youtubeReservoirs.get(categoryId);
  if (!r) {
    const cat = youTubeCategory(categoryId);
    const others = YOUTUBE_CATEGORIES.filter((c) => c.id !== 0);
    r = new Reservoir(
      `youtube ${cat.tag}`,
      async ({ count, index }) => {
        const tag = cat.id === 0 ? others[index % others.length].tag : cat.tag;
        const page = cat.id === 0 ? Math.floor(index / others.length) : index;
        const res = await exploreYouTube(tag, page, count, log);
        return { items: res.items, warnings: res.hasMore ? [] : [`#${tag} has no more Shorts`] };
      },
      { log, batch: 30, target: 45, low: 25, gapMs: 1000 },
    );
    youtubeReservoirs.set(categoryId, r);
  }
  return r;
}
export const youtubeStock = (): Record<string, ReservoirStats> => Object.fromEntries([...youtubeReservoirs].map(([k, v]) => [String(k), v.stats]));

/**
 * The signed-in account's YouTube feed, stocked like the others: the home feed of YouTube's TV API
 * when the account signed in with a code (each fill continues the previous one's "load more"), else
 * youtube.com/feed/recommended through the saved cookies (each fill walks a different "load more"
 * page; YouTube re-samples the recommendations on every load, so the pages differ between fills).
 */
let youtubeForYou: Reservoir | undefined;
function youtubeForYouReservoir(log: (m: string) => void): Reservoir {
  if (!youtubeForYou) {
    youtubeForYou = new Reservoir(
      'youtube foryou',
      async ({ count, index }) => {
        if (youtubeSignInKind() === 'code') {
          try {
            const tv = await recommendedYouTubeTv(count, log);
            return { items: tv.items, warnings: tv.items.length ? [] : ['YouTube returned no recommendations this time'] };
          } catch (e) {
            if (!(e instanceof TvAuthError)) throw e;
            // Google dropped the code sign-in: the check forgets it; saved cookies (if any) take over below.
            const lost = await youtubeSessionLost();
            if (!youtubeSignInKind()) throw new FeedError(`Not signed in to YouTube any more: ${lost || (e as Error).message}`, 'youtube_not_signed_in', 401);
          }
        }
        const file = youtubeSignInKind() === 'cookies' ? youtubeCookieFile() : undefined;
        if (!file) throw new FeedError('Not signed in to YouTube: sign in from Profile to see your For You feed.', 'youtube_not_signed_in', 401);
        const res = await recommendedYouTube((index % 3) * count, count, file, log);
        if (!res.items.length) {
          // A signed-out visitor gets an empty recommended feed, not an error: ask YouTube who we are.
          const lost = await youtubeSessionLost();
          if (lost) throw new FeedError(`Not signed in to YouTube any more: ${lost}`, 'youtube_not_signed_in', 401);
        }
        return { items: res.items, warnings: res.items.length ? [] : ['YouTube returned no recommendations this time'] };
      },
      { log, batch: 30, target: 45, low: 25, gapMs: 1500 },
    );
  }
  return youtubeForYou;
}

/**
 * Instagram "Reels" stock per category (signed-in only): the latest Reels of a rotation of big public
 * accounts (instagram.ts explains why there is no global feed to list). Fills are slow-ish (a profile
 * page load each, paced by the module) so the stock is deep and refilled early.
 */
const instagramReservoirs = new Map<number, Reservoir>();
function instagramReservoir(categoryId: number, log: (m: string) => void): Reservoir {
  let r = instagramReservoirs.get(categoryId);
  if (!r) {
    const cat = instagramCategory(categoryId);
    r = new Reservoir(`instagram ${cat.label}`, ({ count }) => exploreInstagram(cat.id, count, log), { log, batch: 30, target: 45, low: 25, gapMs: 4000, waitMs: 110_000, persistKey: `instagram-explore-${cat.id}` });
    instagramReservoirs.set(categoryId, r);
  }
  return r;
}
export const instagramStock = (): Record<string, ReservoirStats> => Object.fromEntries([...instagramReservoirs].map(([k, v]) => [String(k), v.stats]));

/** The signed-in account's Reels page, stocked like the others (a fill pages the Reels viewer for ~20 s). */
let instagramForYou: Reservoir | undefined;
function instagramForYouReservoir(log: (m: string) => void): Reservoir {
  if (!instagramForYou) {
    instagramForYou = new Reservoir(
      'instagram foryou',
      async ({ count }) => {
        let res: Awaited<ReturnType<typeof forYouInstagram>>;
        try {
          res = await forYouInstagram(count, log);
        } catch (e) {
          // The Reels page went to the login page: only a conclusive account check ends the sign-in (the
          // same redirect is how Instagram limits a busy server address).
          if (!(e instanceof InstagramError && e.code === 'instagram_not_signed_in')) throw e;
          const lost = await instagramSessionLost();
          if (lost) throw new FeedError(`Not signed in to Instagram any more: ${lost}`, 'instagram_not_signed_in', 401);
          // No verdict: leave the Reels page alone for a while too, or the stock's background fills would keep loading it.
          pauseInstagramPages();
          throw new FeedError("Instagram sent the Reels page to its login page but would not say whether the saved cookies still work (it is limiting this server's address); try again in a few minutes, or sign out and paste a fresh export.", 'instagram_rate_limited', 429);
        }
        if (!res.items.length) {
          const lost = await instagramSessionLost();
          if (lost) throw new FeedError(`Not signed in to Instagram any more: ${lost}`, 'instagram_not_signed_in', 401);
        }
        return res;
      },
      // A fill from cold on the 1 GB VM (browser start, slow Reels page, video lookups) can take two
      // minutes; the viewer is shown each step meanwhile (/api/feed/progress), so the request waits it out.
      { log, batch: 20, target: 30, low: 15, gapMs: 3000, waitMs: 170_000 },
    );
  }
  return instagramForYou;
}

/**
 * Facebook "Reels" stock per category: the latest reels of a rotation of public Pages, read from the
 * Pages' own HTML (facebook.ts). A fill is quick (saved listings) or one Page load (a few seconds).
 */
const facebookReservoirs = new Map<number, Reservoir>();
function facebookReservoir(categoryId: number, log: (m: string) => void): Reservoir {
  let r = facebookReservoirs.get(categoryId);
  if (!r) {
    const cat = facebookCategory(categoryId);
    r = new Reservoir(`facebook ${cat.label}`, ({ count }) => exploreFacebook(cat.id, count, log), { log, batch: 24, target: 40, low: 20, gapMs: 2500, waitMs: 60_000, persistKey: `facebook-explore-${cat.id}` });
    facebookReservoirs.set(categoryId, r);
  }
  return r;
}
export const facebookStock = (): Record<string, ReservoirStats> => Object.fromEntries([...facebookReservoirs].map(([k, v]) => [String(k), v.stats]));

/** The signed-in account's Reels feed (facebook.com/reel/ loaded with the saved cookies), stocked like the others. */
let facebookForYou: Reservoir | undefined;
function facebookForYouReservoir(log: (m: string) => void): Reservoir {
  if (!facebookForYou) {
    facebookForYou = new Reservoir(
      'facebook foryou',
      async ({ count }) => {
        let res: Awaited<ReturnType<typeof forYouFacebook>>;
        try {
          res = await forYouFacebook(count, log);
        } catch (e) {
          if (!(e instanceof FacebookError && e.code === 'facebook_not_signed_in')) throw e;
          const lost = await facebookSessionLost();
          throw new FeedError(lost ? `Not signed in to Facebook any more: ${lost}` : e.message, 'facebook_not_signed_in', 401);
        }
        if (!res.items.length) {
          const lost = await facebookSessionLost();
          if (lost) throw new FeedError(`Not signed in to Facebook any more: ${lost}`, 'facebook_not_signed_in', 401);
        }
        return res;
      },
      { log, batch: 12, target: 24, low: 12, gapMs: 2500, waitMs: 60_000 },
    );
  }
  return facebookForYou;
}

export async function buildServer() {
  const app = Fastify({
    // stdout (journald) plus the in-memory tail served by /api/log
    logger: { level: config.logLevel, stream: logStream },
    bodyLimit: 64 * 1024,
    disableRequestLogging: config.logLevel !== 'debug',
    // Behind Caddy (reverse_proxy from 127.0.0.1) every request would otherwise count as coming from
    // 127.0.0.1: one bucket for all visitors, so ten anonymous wrong passwords a minute would lock
    // the owner out of /login. Trust X-Forwarded-For/-Proto only from a loopback peer (TRUST_PROXY
    // overrides, e.g. "true" on a hosting platform whose proxy is not local).
    trustProxy: config.trustProxy,
    // Live TV segment tokens (an encrypted upstream URL in the path) run past the default 100 characters
    maxParamLength: 4096,
  });

  // Same-origin deployments (SERVE_CLIENT) need no CORS; otherwise allow the configured client origins.
  await app.register(cors, {
    origin: config.clientOrigins.includes('*') || config.serveClient ? true : config.clientOrigins,
    methods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Range'],
    exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Type', 'X-Proxy-Upstream-Host', 'X-Proxy-Upstream-Status', 'X-Proxy-Redirects'],
    maxAge: 600,
  });

  // Public-deployment protection: per-IP limits on the endpoints that cause upstream traffic.
  await app.register(rateLimit, { global: false, timeWindow: '1 minute', max: config.rateLimit.mediaPerMinute });
  const resolveLimit = { config: { rateLimit: { max: config.rateLimit.resolvePerMinute, timeWindow: '1 minute' } } };
  const jobsLog = (m: string) => app.log.info({ what: 'jobs' }, m);

  // Kids mode's rules and verdicts (kids.json); read before the sign-in, which checks the kids password too
  loadKids(undefined, (m) => app.log.info({ what: 'kids' }, m));
  setKidsScreenLogger((m) => app.log.info({ what: 'kids' }, m));
  // Site password: everything below (pages, API, media) needs the login cookie.
  registerAuth(app);
  // What the server is doing, for the pages' waiting screens (activity.ts): before the routes, so its hook covers them all.
  registerActivity(app, () => serverStatusNow());
  // Mirror: the phone's screen to the Tesla through this server (relay + WebRTC signalling)
  registerMirror(app);
  setYtDlpLogger((m) => app.log.info({ what: 'yt-dlp' }, m));
  setTlsBridgeLogger((m) => app.log.info({ what: 'tiktok-guest' }, m));
  setYouTubeSessionLogger((m) => app.log.info({ what: 'youtube-session' }, m));
  setInstagramSessionLogger((m) => app.log.info({ what: 'instagram-session' }, m));
  setInstagramLogger((m) => app.log.info({ what: 'instagram' }, m));
  setFacebookSessionLogger((m) => app.log.info({ what: 'facebook-session' }, m));
  setFacebookLogger((m) => app.log.info({ what: 'facebook' }, m));
  setDownloaderLogger((m) => app.log.info({ what: 'downloader' }, m));
  setLibraryLogger((m) => app.log.info({ what: 'library' }, m));
  setLiveTvLogger((m) => app.log.info({ what: 'livetv' }, m));

  // YouTube channel pictures are kept 30 days, across restarts (every deploy is one): beside the other data folders.
  loadAvatarStore(path.join(process.env.TIKTOK_PROFILE_DIR ? path.dirname(process.env.TIKTOK_PROFILE_DIR) : path.join(os.homedir(), '.streamanywhere'), 'youtube-avatars.json'), (m) => app.log.info({ what: 'youtube' }, m));
  /** Feed items on their way out: YouTube's get the channel pictures the server has kept. */
  const pictured = <T extends FeedItem>(platform: PlatformId, items: T[]): T[] => (platform === 'youtube' ? withYouTubeAvatars(items, (m) => app.log.info({ what: 'youtube' }, m)) : items);

  /** What the server is doing right now, in words, for the pages' "the server is busy: …" lines. */
  const serverBusy = (): string[] => {
    const out: string[] = [...liveTvBusy()];
    const w = workState();
    if (w.busy) out.push(`TikTok browser: ${w.op}${w.waiting ? ` (+${w.waiting} waiting)` : ''}`);
    if (forYouStock().pumping) out.push('loading the TikTok For You feed');
    for (const [cat, st] of Object.entries(exploreStock())) if (st.filling) out.push(`topping up TikTok Explore ${cat}`);
    if (instagramStats().browser) out.push('the Instagram browser is open');
    const dl = downloaderStats();
    if (dl.running) out.push(`${dl.running} download${dl.running > 1 ? 's' : ''} running`);
    const im = importStats();
    if (im.running) out.push(`importing ${im.running} file${im.running > 1 ? 's' : ''} to the library`);
    const lookups = (jobStats() as { inFlight?: unknown[] }).inFlight?.length || 0;
    if (lookups) out.push(`${lookups} video lookup${lookups > 1 ? 's' : ''}`);
    const slow = youtubeSlowLookups();
    if (slow.running + slow.queued) out.push(`${slow.running + slow.queued} slow YouTube video lookup${slow.running + slow.queued > 1 ? 's' : ''} (yt-dlp)`);
    return out;
  };

  // A slow YouTube lookup (yt-dlp with Deno, for a "made for kids" video) takes 10 s on the quiet
  // VM and two minutes beside a headless browser (seen 2026-11-23: TikTok's and Instagram's were
  // open from the apps the viewer had just left, and every kids' video failed with "HTTP 504").
  // So a browser nothing is using is closed when such a lookup starts; one in use stays.
  setYouTubeRoomMaker(() => {
    void parkHeadlessBrowser((m) => app.log.info({ platform: 'tiktok' }, `${m} (a slow YouTube lookup needs the memory)`)).catch(() => false);
    void parkInstagramBrowser('to free memory for a slow YouTube lookup').catch(() => false);
  });

  /**
   * Home-screen top-ups run one at a time and only when the machine has room (homeTopUps.ts): this
   * says what is in a job's way. Anything the server is doing for a viewer comes first, and so does
   * another platform's headless browser while it is open - two of them do not fit in the VM's 1 GB.
   */
  const noRoomForTopUp = (job: TopUpJob): string | undefined => {
    const p = serverPressure();
    if (p.pressure) return `the server is under pressure: ${p.reason || 'little memory left'}`;
    const busy = serverBusy();
    if (busy.length) return busy[0];
    const stocks: [string, Record<string, ReservoirStats>][] = [
      ['YouTube', { ...youtubeStock(), ...(youtubeForYou ? { foryou: youtubeForYou.stats } : {}) }],
      ['Instagram', { ...instagramStock(), ...(instagramForYou ? { foryou: instagramForYou.stats } : {}) }],
      ['Facebook', { ...facebookStock(), ...(facebookForYou ? { foryou: facebookForYou.stats } : {}) }],
    ];
    for (const [name, stock] of stocks) if (Object.values(stock).some((st) => st.filling)) return `loading ${name} videos`;
    if (job.uses !== 'tiktok' && headlessRunning()) return "TikTok's browser is open";
    return undefined;
  };
  const homeTopUps = createTopUpQueue({ noRoom: noRoomForTopUp });

  /** The machine's state and what the server is busy with (/api/health and /api/activity). */
  const serverStatusNow = (): ServerStatus => {
    const p = serverPressure();
    return { memoryMb: p.availableMb, memoryTotalMb: p.totalMb, swapMb: p.swapUsedMb, swapTotalMb: p.swapTotalMb, rssMb: p.rssMb, load: p.load, lagMs: p.lagMs, pressure: p.pressure, reason: p.reason, busy: serverBusy(), browser: headlessRunning() };
  };

  app.get('/api/health', async (): Promise<HealthResponse> => {
    return {
      ok: true,
      node: process.version,
      ytdlp: await detectYtDlp(),
      ytdlpDaemon: daemonStatus(),
      ffmpeg: await detectFfmpeg(),
      youtubeSearch: youtubeSearchStatus(),
      youtubePlayer: youtubePlayerStatus(),
      youtubeAvatar: youtubeAvatarStatus(),
      youtubeSlow: youtubeSlowLookups(),
      tiktokGuest: tiktokGuestStatus(),
      resolver: config.resolver,
      proxyAllowedHosts: config.proxyAllowedHosts,
      uptimeSec: Math.round(process.uptime()),
      server: serverStatusNow(),
    };
  });

  app.post<{ Body: ResolveRequest }>('/api/resolve', resolveLimit, async (req, reply) => {
    const body = req.body || ({} as ResolveRequest);
    const url = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return reply.code(400).send({ error: 'Body must contain an http(s) "url"' });
    const origin = body.origin || (req.headers.origin as string | undefined) || config.clientOrigins[0] || 'http://localhost:5173';
    const log = (msg: string, data?: Record<string, unknown>) => req.log.info(data || {}, msg);
    const t0 = Date.now();

    if (isYouTubeUrl(url)) {
      try {
        return await resolveYouTube(url, (m) => log(m), youtubeCookieFile(), undefined, { ahead: body.ahead === true });
      } catch (e) {
        const err = e as Error;
        req.log.warn({ err: err.message }, 'youtube resolve failed');
        return reply.code(e instanceof YouTubeError ? e.status : 502).send({ error: err.message, attempts: [{ resolver: 'ytdlp', ok: false, error: err.message, elapsedMs: Date.now() - t0 }], elapsedMs: Date.now() - t0 });
      }
    }

    if (isInstagramUrl(url)) {
      try {
        say('checking the Instagram sign-in on the server (this can start its browser: up to a minute on the small server)');
        await ensureInstagramSession();
        say("asking Instagram for the video's files");
        return await resolveInstagram(url, (m) => log(m));
      } catch (e) {
        const err = e as Error;
        req.log.warn({ err: err.message }, 'instagram resolve failed');
        return reply.code(e instanceof InstagramError ? e.status : 502).send({ error: err.message, attempts: [{ resolver: 'native', ok: false, error: err.message, elapsedMs: Date.now() - t0 }], elapsedMs: Date.now() - t0 });
      }
    }

    if (isFacebookUrl(url)) {
      try {
        say('checking the Facebook sign-in on the server');
        await ensureFacebookSession();
        say("reading the video's page on Facebook for its files");
        return await resolveFacebook(url, (m) => log(m));
      } catch (e) {
        const err = e as Error;
        req.log.warn({ err: err.message }, 'facebook resolve failed');
        return reply.code(e instanceof FacebookError ? e.status : 502).send({ error: err.message, attempts: [{ resolver: 'native', ok: false, error: err.message, elapsedMs: Date.now() - t0 }], elapsedMs: Date.now() - t0 });
      }
    }

    if (!isTikTokUrl(url)) {
      // Plain MP4 (or any media URL): pass through, probe CORS server-side, offer the proxy if allowlisted.
      const host = new URL(url).hostname;
      const warnings: string[] = [];
      if (body.probe !== false) say(`testing the address from the server (asking ${host} for the first bytes)`);
      const probe = body.probe === false ? undefined : await probeUrl(url, origin, ['*']);
      let proxyUrl: string | undefined;
      let mediaId: string | undefined;
      if (hostAllowed(host, config.proxyAllowedHosts)) {
        const rec = registerMedia({ url, headers: {}, label: `mp4 ${url}`, source: 'mp4', expiresAt: defaultExpiry() });
        proxyUrl = `/api/media/${rec.id}`;
        mediaId = rec.id;
      } else {
        warnings.push(`Host ${host} is not in PROXY_ALLOWED_HOSTS; proxy relay disabled for this URL`);
      }
      const resp: ResolveResponse = {
        source: 'mp4',
        resolver: 'passthrough',
        id: url,
        inputUrl: url,
        formats: [
          {
            id: 'origin',
            label: 'Original URL',
            codec: 'unknown',
            directUrl: url,
            directKind: 'origin',
            serverProbe: probe,
            proxyUrl,
            mediaId,
            requiresCookies: false,
            upstreamHost: host,
          },
        ],
        warnings,
        elapsedMs: Date.now() - t0,
        attempts: [{ resolver: 'passthrough', ok: true, elapsedMs: Date.now() - t0 }],
      };
      log('resolved plain media url', { host, probeStatus: probe?.status, acao: probe?.headers.accessControlAllowOrigin });
      return resp;
    }

    // One job per video (jobs.ts): the request sent again after a dropped connection joins the
    // running one or gets the kept answer; a resolve is final for 5 min and kept 30: an older one
    // still goes out at once (as it is) while the job runs again in the background.
    const order: ('native' | 'ytdlp')[] = config.resolver === 'native' ? ['native'] : config.resolver === 'ytdlp' ? ['ytdlp'] : ['native', 'ytdlp'];
    const work = async (): Promise<ResolveResponse> => {
      const attempts: ResolveResponse['attempts'] = [];
      let lastError: Error | undefined;
      for (const strategy of order) {
        const ta = Date.now();
        try {
          say(strategy === 'native' ? "reading the video's page on TikTok for its files" : 'asking yt-dlp for the TikTok video (the second way: slower)');
          const result = strategy === 'native' ? await resolveTikTokNative(url, { probeOrigin: origin, probe: body.probe !== false, log }) : await resolveWithYtDlp(url);
          attempts.push({ resolver: strategy, ok: true, elapsedMs: Date.now() - ta });
          result.attempts = attempts;
          result.elapsedMs = Date.now() - t0;
          req.log.info(
            { resolver: strategy, id: result.id, formats: result.formats.map((f) => ({ id: f.id, codec: f.codec, direct: f.directKind || 'none', probe: f.serverProbe?.status })) },
            'tiktok resolved',
          );
          return result;
        } catch (e) {
          const err = e as Error;
          lastError = err;
          say(`${strategy === 'native' ? "reading TikTok's page" : 'yt-dlp'} failed (${err.message.slice(0, 80)})`);
          attempts.push({ resolver: strategy, ok: false, error: err.message, elapsedMs: Date.now() - ta });
          req.log.warn({ resolver: strategy, err: err.message }, 'resolver attempt failed');
          // Do not fall through to yt-dlp for definitive answers (private/not found)
          if (err instanceof TikTokError && /^tiktok_status_|unsupported_photo|not_tiktok|bad_path/.test(err.code)) break;
        }
      }
      throw Object.assign(new Error(lastError?.message || 'resolution failed'), { attempts });
    };
    try {
      const result = await sharedJob<ResolveResponse>(`resolve|tiktok|${url}|${body.probe !== false ? 'probe' : 'noprobe'}`, work, { freshMs: 5 * 60_000, keepMs: 30 * 60_000, log: jobsLog });
      return { ...result, elapsedMs: Date.now() - t0 };
    } catch (e) {
      const err = e as Error & { attempts?: ResolveResponse['attempts'] };
      return reply.code(502).send({ error: err.message, attempts: err.attempts || [], elapsedMs: Date.now() - t0 });
    }
  });

  app.post<{ Body: ProbeRequest }>('/api/probe', resolveLimit, async (req, reply) => {
    const url = String(req.body?.url || '').trim();
    if (!/^https:\/\//i.test(url)) return reply.code(400).send({ error: 'Body must contain an https "url"' });
    const origin = req.body?.origin || (req.headers.origin as string | undefined) || 'http://localhost:5173';
    return probeUrl(url, origin, ['*']);
  });

  app.post<{ Body: ReportRequest }>('/api/report', async (req) => {
    const b = req.body || ({} as ReportRequest);
    const fields = { client: true, kind: b.kind, platform: b.platform, connection: b.connection, renderer: b.renderer, ok: b.ok, mediaId: b.mediaId, url: b.url?.slice(0, 120), detail: b.detail?.slice(0, 500), page: b.page?.slice(0, 120), ua: b.ua?.slice(0, 160) };
    if (b.kind) {
      // The feed page reporting what went wrong on the viewer's device (see feed.ts reportProblem)
      if (b.ok) req.log.info(fields, `client: ${b.kind}`);
      else req.log.warn(fields, `client problem: ${b.kind}`);
    } else req.log.info(fields, b.ok ? `client played media via ${b.connection}` : `client playback via ${b.connection} failed`);
    return { ok: true };
  });

  // The last log lines as text (newest last): ?n=300 lines, ?level=warn for problems only.
  app.get<{ Querystring: { n?: string; level?: string } }>('/api/log', async (req, reply) => {
    const n = Math.max(1, Math.min(800, Number(req.query.n) || 300));
    const level = /^(warn|error)$/i.test(req.query.level || '') ? 40 : /^debug$/i.test(req.query.level || '') ? 20 : 30;
    return reply.type('text/plain; charset=utf-8').header('cache-control', 'no-store').send(recentLog(n, level) + '\n');
  });

  // What a slow fill is doing right now, for the viewer's loading screen (polled while a feed request runs).
  app.get<{ Querystring: { platform?: string } }>('/api/feed/progress', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return getProgress(platformOf(req.query.platform));
  });

  // ---- feed (TikTok-style stream): explore needs no login; foryou needs the browser session.
  app.post<{ Body: FeedRequest }>('/api/feed', resolveLimit, async (req, reply) => {
    const b = req.body || ({} as FeedRequest);
    const platform = platformOf(b.platform);
    const source = b.source === 'foryou' ? 'foryou' : 'explore';
    const count = Math.max(1, Math.min(30, Number(b.count) || 12));
    // The viewer has nothing on screen: earlier videos beat waiting (reservoir.ts takeStale)
    const quick = b.quick === true;
    // The home screen filling the device's saved feeds: only what is ready, nothing started, no waiting
    const prefetch = b.prefetch === true;
    // The home screen, for a feed the device holds already: top the stock up in the background, hand out nothing
    const warm = b.warm === true;
    const t0 = Date.now();
    const log = (msg: string) => app.log.info({ platform, source }, msg);
    const warn = (err: string, msg: string) => app.log.warn({ platform, source, err }, msg);
    /**
     * The answer may never reach the viewer (the car's link dropped while the fill ran): the videos
     * it carried are not lost – `back` puts them at the front of the stock, so the request the
     * viewer sends when the link is back gets them at once.
     */
    const undelivered = (items: FeedItem[], what: string, back: (items: FeedItem[]) => void): void => {
      const raw = reply.raw;
      raw.once('close', () => {
        if (raw.writableFinished) return;
        log(`${what}: the answer was not delivered (connection closed); ${items.length} videos back in stock`);
        back(items);
      });
    };
    const served = (r: { items: FeedItem[]; warnings: string[]; stale?: boolean; fromStock?: boolean; ready?: number } | undefined, what: string, back?: (items: FeedItem[]) => void): FeedResponse => {
      if (!r) {
        log(`${what}: nothing handed out (${warm ? 'warm-up' : 'nothing ready for a prefetch'})`);
        return { source, items: [], hasMore: true, warnings: [], elapsedMs: Date.now() - t0 };
      }
      // Instagram's videos were read before they are shown: who is followed is taken from what is known now.
      const out = platform === 'instagram' ? instagramFollowStates({ items: r.items }).items : r.items;
      const resp: FeedResponse = { source, items: slimItems(pictured(platform, out)), hasMore: true, warnings: r.warnings, elapsedMs: Date.now() - t0, stale: r.stale };
      log(`${what}: ${r.items.length} served ${r.stale ? 'from the last good batch' : r.fromStock ? 'from stock' : 'after a fill'}${prefetch ? ' (prefetch)' : ''}, ${r.ready ?? 0} ready, ${resp.elapsedMs} ms`);
      if (back && r.items.length && !r.stale) undelivered(r.items, what, back);
      return resp;
    };
    /**
     * A home screen request (warm, or a prefetch that found nothing fresh): top the feed up in the
     * background when the server has served it before - queued, one feed at a time and only when
     * the machine has room (homeTopUps.ts; all platforms at once froze the VM on 2026-11-19).
     * `gate` is the sign-in check some platforms need first (it may start a browser: part of the
     * queued job, never awaited by the home screen).
     */
    const homeScreen = (reservoir: Reservoir, what: string, gate?: () => Promise<boolean>, uses?: TopUpJob['uses']): FeedResponse | undefined => {
      if (!warm && !prefetch) return undefined;
      const r = prefetch ? reservoir.takeCheap(count) : undefined;
      if ((!r || r.stale) && reservoir.wantsWarm()) {
        homeTopUps.add({ key: what, what, uses, log, start: async () => (gate ? await gate() : true) && reservoir.warmIfKnown(), running: () => reservoir.busy });
      }
      return served(r, what);
    };
    try {
      if (platform === 'instagram') {
        const cat = instagramCategory(b.category);
        const reservoir = source === 'foryou' ? instagramForYouReservoir(log) : instagramReservoir(cat.id, log);
        const what = source === 'foryou' ? 'instagram foryou' : `instagram explore ${cat.label}`;
        // The home screen never starts Instagram work (no sign-in check, no top-up: that is a browser
        // acting as the viewer's account while nobody has opened Instagram). A device without a saved
        // feed gets what the server holds already; everything else waits for the app to be opened.
        if (warm || prefetch) return served(prefetch && instagramMaySignIn() ? reservoir.takeCheap(count) : undefined, what);
        // A viewer with nothing on screen does not wait for the sign-in check (a browser start on the
        // server): earlier videos go out now, and the check plus a fill run meanwhile.
        const quickBatch = quick && instagramMaySignIn() ? reservoir.takeStale(count) : undefined;
        if (quickBatch) {
          void ensureInstagramSession().then((ok) => ok && reservoir.warm(), () => undefined);
          return served(quickBatch, what);
        }
        say('checking the Instagram sign-in on the server (this can start its browser: up to a minute on the small server)');
        await ensureInstagramSession();
        if (!instagramSignedIn()) throw new FeedError('Instagram needs a sign-in: open Profile and sign in.', 'instagram_not_signed_in', 401);
        return served(await reservoir.take(count, quick), what, (items) => reservoir.putBack(items));
      }
      if (platform === 'facebook') {
        if (source === 'foryou') {
          const reservoir = facebookForYouReservoir(log);
          if (warm || prefetch) return facebookMaySignIn() ? homeScreen(reservoir, 'facebook foryou', ensureFacebookSession)! : served(undefined, 'facebook foryou');
          const quickBatch = quick && facebookMaySignIn() ? reservoir.takeStale(count) : undefined;
          if (quickBatch) {
            void ensureFacebookSession().then((ok) => ok && reservoir.warm(), () => undefined);
            return served(quickBatch, 'facebook foryou');
          }
          say('checking the Facebook sign-in on the server');
          await ensureFacebookSession();
          if (!facebookSignedIn()) throw new FeedError('Not signed in to Facebook: sign in from Profile to see your For You feed.', 'facebook_not_signed_in', 401);
          return served(await reservoir.take(count, quick), 'facebook foryou', (items) => reservoir.putBack(items));
        }
        const cat = facebookCategory(b.category);
        const reservoir = facebookReservoir(cat.id, log);
        if (warm || prefetch) return homeScreen(reservoir, `facebook explore ${cat.label}`)!;
        return served(await reservoir.take(count, quick), `facebook explore ${cat.label}`, (items) => reservoir.putBack(items));
      }
      if (platform === 'youtube') {
        if (source === 'foryou') {
          if (!youtubeSignInKind()) {
            if (warm || prefetch) return served(undefined, 'youtube foryou');
            throw new FeedError('Not signed in to YouTube: sign in from Profile to see your For You feed.', 'youtube_not_signed_in', 401);
          }
          const reservoir = youtubeForYouReservoir(log);
          if (warm || prefetch) return homeScreen(reservoir, 'youtube foryou')!;
          return served(await reservoir.take(count, quick), 'youtube foryou', (items) => reservoir.putBack(items));
        }
        const cat = youTubeCategory(b.category);
        const reservoir = youtubeReservoir(cat.id, log);
        if (warm || prefetch) return homeScreen(reservoir, `youtube explore ${cat.tag}`)!;
        return served(await reservoir.take(count, quick), `youtube explore ${cat.tag}`, (items) => reservoir.putBack(items));
      }
      if (source === 'explore') {
        const category = b.category !== undefined && Number.isInteger(Number(b.category)) ? Number(b.category) : undefined;
        const norm = normalizeExploreOptions({ category, count });
        const reservoir = exploreReservoir(norm.category, log, warn);
        if (warm || prefetch) return homeScreen(reservoir, `explore ${norm.category}`)!;
        // Served from the stock (filled in the background); only an empty stock waits for TikTok.
        return served(await reservoir.take(norm.count, quick), `explore ${norm.category}`, (items) => reservoir.putBack(items));
      }
      if (warm || prefetch) {
        const r = prefetch ? forYouCheap(count) : undefined;
        if ((!r || r.stale) && forYouWantsWarm()) {
          homeTopUps.add({ key: 'foryou', what: 'foryou', uses: 'tiktok', log, start: () => forYouWarm(log), running: () => forYouStock().pumping || workState().busy });
        }
        return served(r, 'foryou');
      }
      // (an account that asks TikTok without the browser has its own videos in a few seconds: it waits for those)
      if (quick && !tiktokDirectOn()) {
        // Nothing on screen and nothing captured yet: the last visit's For You videos go out at once,
        // topped up with Explore videos from the stock (kept fresh) when few of them are left, so the
        // viewer has a batch to watch while the browser starts and the page loads (about a minute on
        // the small VM). The next request waits for the real For You items, which the player puts
        // right after the video in view.
        const q = forYouQuick(count, log);
        if (q) {
          const want = count - q.items.length;
          const explore = exploreReservoir(EXPLORE_DEFAULT_CATEGORY, log, warn);
          const filler = want > 0 ? explore.takeCheap(want) : undefined;
          if (filler?.items.length) {
            const ids = new Set(q.items.map((it) => it.id));
            const extra = filler.items.filter((it) => !ids.has(it.id));
            q.items.push(...extra);
            log(`foryou: ${extra.length} Explore videos added while the page loads (${filler.stale ? 'earlier ones' : 'from stock'})`);
            if (!explore.warmIfKnown()) explore.warm();
          } else if (want > 0) explore.warm();
          if (q.items.length) {
            const resp: FeedResponse = { source, items: slimItems(pictured(platform, q.items)), hasMore: true, warnings: q.warnings, elapsedMs: Date.now() - t0, stale: true, account: activeAccountId() };
            if (filler?.items.length) resp.note = q.items.length === filler.items.length ? `Explore videos first – your For You feed is loading` : `Recent videos and Explore first – your For You feed is loading`;
            log(`foryou: ${q.items.length} served from the last good batch, ${resp.elapsedMs} ms`);
            return resp;
          }
        }
      }
      const account = activeAccountId();
      const r = await fetchForYou(count, log, quick);
      const resp: FeedResponse = { source, items: slimItems(pictured(platform, r.items)), hasMore: true, warnings: r.warnings, elapsedMs: Date.now() - t0, stale: r.stale, via: r.stale ? undefined : r.via, account: activeAccountId() };
      // (videos that never reached the viewer go back to the stock - unless another account is the active one by then)
      if (r.items.length && !r.stale) undelivered(r.items, 'foryou', (items) => void (activeAccountId() === account && forYouPutBack(items)));
      return resp;
    } catch (e) {
      const err = e as Error;
      req.log.warn({ source, err: err.message }, 'feed request failed');
      const status = err instanceof FeedError ? err.status : err instanceof YouTubeError || err instanceof InstagramError || err instanceof FacebookError ? err.status : 502;
      // `code` lets the client tell a sign-out (open the sign-in panel) from a check still running (ask again)
      const code = (err as { code?: unknown }).code;
      return reply.code(status).send({ error: err.message, code: typeof code === 'string' ? code : undefined, source, elapsedMs: Date.now() - t0 });
    }
  });

  // ---- search / profiles / follow / messages (headless work page; see social.ts)
  const socialLog = (what: string) => rememberLog((msg: string) => app.log.info({ what }, msg));
  const socialFail = (reply: import('fastify').FastifyReply, e: unknown, t0: number) => {
    const err = e as Error;
    if (isCancelled(e)) app.log.info({ what: 'inbox' }, 'messages: read cancelled, the work page is free again');
    else app.log.warn({ err: err.message }, 'social request failed');
    return reply.code(e instanceof SocialError || e instanceof YouTubeError || e instanceof InstagramError || e instanceof FacebookError ? e.status : 502).send({ error: err.message, elapsedMs: Date.now() - t0 });
  };
  const youtubeLog = (m: string) => app.log.info({ what: 'youtube' }, m);
  const instagramLog = (m: string) => app.log.info({ what: 'instagram' }, m);
  const facebookLog = (m: string) => app.log.info({ what: 'facebook' }, m);
  const handle = (user: unknown): string => {
    const u = String(user || '')
      .trim()
      .replace(/^@/, '');
    if (!/^[\w.\-]{1,64}$/.test(u)) throw new SocialError('That is not an account name', 400);
    return u;
  };
  // Search answers and account pages are kept for every device (jobs.ts): a repeat (the same
  // phrase on the car and the phone, the next page of the same account, the request sent again after
  // the car's link dropped) is answered at once – from the running job, or from the kept answer.
  // After SOCIAL_FRESH_MS the kept answer still goes out at once, with `cachedAgeSec`, and the job
  // runs again in the background; the client asks again a little later for the fresh one. Kept on
  // disk for a day (expired play URLs are stripped on the way out). A follow drops the account's entry.
  const SOCIAL_FRESH_MS = 10 * 60 * 1000;
  const SOCIAL_KEEP_MS = 24 * 60 * 60 * 1000;
  const cachedSocial = <T extends { items: FeedItem[]; cachedAgeSec?: number }>(key: string, work: () => Promise<T>): Promise<T> =>
    sharedJob<T>(key, work, {
      freshMs: SOCIAL_FRESH_MS,
      keepMs: SOCIAL_KEEP_MS,
      persist: true,
      log: jobsLog,
      revive: (v, age) => ({ ...v, items: reviveItems(v.items, Date.now()), ...(age >= SOCIAL_FRESH_MS ? { cachedAgeSec: Math.round(age / 1000) } : {}) }),
    });
  app.post<{ Body: SearchRequest }>('/api/search', resolveLimit, async (req, reply) => {
    const t0 = Date.now();
    try {
      const q = String(req.body?.q || '').trim().slice(0, 100);
      if (!q) throw new SocialError('Type something to search for', 400);
      const offset = Math.max(0, Math.min(500, Number(req.body?.offset) || 0));
      const platform = platformOf(req.body?.platform);
      const r = await cachedSocial<SearchResponse>(`search|${platform}|${q.toLowerCase()}|${offset}`, async () => {
        if (platform === 'youtube') return searchYouTube(q, offset, youtubeLog);
        if (platform === 'instagram') {
          await ensureInstagramSession();
          return searchInstagram(q, offset, instagramLog);
        }
        if (platform === 'facebook') {
          await ensureFacebookSession();
          return searchFacebook(q, offset, facebookLog);
        }
        return searchTikTok(q, offset, socialLog('search'));
      });
      const known = platform === 'instagram' ? instagramFollowStates(r) : r;
      return { ...known, items: slimItems(pictured(platform, known.items)), elapsedMs: Date.now() - t0 };
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  app.post<{ Body: ProfileRequest }>('/api/profile', resolveLimit, async (req, reply) => {
    const t0 = Date.now();
    try {
      const user = handle(req.body?.user);
      const offset = Math.max(0, Math.min(2000, Number(req.body?.offset) || 0));
      const count = Math.max(1, Math.min(60, Number(req.body?.count) || 24));
      const platform = platformOf(req.body?.platform);
      const r = await cachedSocial<ProfileResponse>(`profile|${platform}|${user.toLowerCase()}|${offset}|${count}`, async () => {
        if (platform === 'instagram') {
          await ensureInstagramSession();
          return profileInstagram(user, offset, count, instagramLog);
        }
        if (platform === 'facebook') {
          await ensureFacebookSession();
          return profileFacebook(user, offset, count, facebookLog);
        }
        if (platform === 'youtube') {
          // (the channel's picture: half a kilobyte from YouTube, asked beside the list, never in its way)
          const [c, avatar] = await Promise.all([channelVideos(user, offset, count, youtubeLog), offset ? undefined : channelAvatar({ handle: user }, youtubeLog)]);
          const resp: ProfileResponse = { user: { uniqueId: user, nickname: c.items[0]?.author.nickname, avatar }, items: c.items, offset, hasMore: c.hasMore, warnings: [], elapsedMs: Date.now() - t0 };
          return resp;
        }
        return fetchProfile(user, offset, count, socialLog('profile'));
      });
      // A kept Instagram page says who was followed when it was read: what is known now goes over it.
      const known = platform === 'instagram' ? instagramFollowStates(r) : r;
      return { ...known, items: slimItems(pictured(platform, known.items)), elapsedMs: Date.now() - t0 };
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  // The profile picture of a video's channel. YouTube's listings name the channel only, so the
  // feed asks here when a video comes into view; one small request to YouTube per channel, kept a day.
  app.post<{ Body: AvatarRequest }>('/api/avatar', resolveLimit, async (req): Promise<AvatarResponse> => {
    const b = req.body || ({} as AvatarRequest);
    if (platformOf(b.platform) !== 'youtube') return {};
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= 200 ? v : undefined);
    const ref = { videoId: str(b.videoId), channelId: str(b.channelId), handle: str(b.handle) };
    // A kept picture is answered at once (30 days); one older than a day is checked behind this answer.
    const avatar = await channelAvatar(ref, (m) => req.log.info({ what: 'youtube' }, m));
    return { avatar, refreshing: (avatar && avatarRefreshing(ref)) || undefined };
  });

  app.post<{ Body: FollowRequest }>('/api/follow', resolveLimit, async (req, reply) => {
    const t0 = Date.now();
    try {
      const user = handle(req.body?.user);
      const platform = platformOf(req.body?.platform);
      const follow = req.body?.follow !== false;
      if (platform === 'instagram') {
        await ensureInstagramSession();
        const r = await followInstagram(user, follow, instagramLog, typeof req.body?.id === 'string' ? req.body.id : undefined);
        // The account's kept pages carry the state from before.
        invalidateJobs(`profile|instagram|${user.toLowerCase()}|`);
        return r;
      }
      if (platform !== 'tiktok') throw new SocialError(`Following accounts is not available for ${platform} here`, 400);
      invalidateJobs(`profile|tiktok|${user.toLowerCase()}|`);
      return await followUser(user, follow, socialLog('follow'));
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  // Messages are read through the headless page, which takes a while (navigation + TikTok's
  // scripts) and holds the work page meanwhile. A read whose viewer is gone (the panel closed,
  // Cancel pressed, the car's link dropped) is stopped: `untilGone` aborts when the connection
  // closes before the answer went out, and POST /api/inbox/cancel stops every read in flight (the
  // viewer sends it with its own abort, for the browsers that keep the socket open a while).
  const untilGone = (reply: import('fastify').FastifyReply): AbortSignal => {
    const ctl = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) ctl.abort();
    });
    return ctl.signal;
  };
  app.get('/api/inbox', async (req, reply) => {
    const t0 = Date.now();
    try {
      return await inbox(socialLog('inbox'), untilGone(reply));
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  app.get('/api/inbox/debug', async (req, reply) => {
    const t0 = Date.now();
    try {
      return await inboxDebug(socialLog('inbox'), untilGone(reply));
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  app.post('/api/inbox/cancel', async (): Promise<InboxCancelResponse> => {
    const cancelled = cancelInboxReads();
    if (cancelled) app.log.info({ what: 'inbox' }, `messages: ${cancelled} read(s) cancelled by the viewer`);
    return { cancelled };
  });
  // A video's comments (the bubble beside it): asked as a guest without a browser (about a second), else read from the
  // signed-in work page (slow). Cancellable like the messages either way.
  const commentArgs = (body: CommentsRequest | undefined): { id: string; author: string; cursor: number } => {
    if (platformOf(body?.platform) !== 'tiktok') throw new SocialError('Comments are available for TikTok videos only for now', 400);
    const id = String(body?.id || '').trim();
    if (!/^\d{5,30}$/.test(id)) throw new SocialError('That is not a TikTok video id', 400);
    return { id, author: handle(body?.author), cursor: Math.max(0, Math.min(5000, Math.floor(Number(body?.cursor) || 0))) };
  };
  app.post<{ Body: CommentsRequest }>('/api/comments', resolveLimit, async (req, reply) => {
    const t0 = Date.now();
    try {
      const { id, author, cursor } = commentArgs(req.body);
      return await fetchComments(id, author, cursor, socialLog('comments'), untilGone(reply));
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  // The replies under one comment (asked without a browser; the panel shows them under the comment).
  app.post<{ Body: CommentRepliesRequest }>('/api/comments/replies', resolveLimit, async (req, reply) => {
    const t0 = Date.now();
    try {
      const { id, cursor } = commentArgs({ platform: req.body?.platform, id: String(req.body?.id || ''), author: '_', cursor: req.body?.cursor });
      const commentId = String(req.body?.commentId || '').trim();
      if (!/^\d{5,30}$/.test(commentId)) throw new SocialError('That is not a TikTok comment id', 400);
      return await fetchCommentReplies(id, commentId, cursor, socialLog('comments'), untilGone(reply));
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  app.post('/api/comments/cancel', async (): Promise<InboxCancelResponse> => {
    const cancelled = cancelReads('comments');
    if (cancelled) app.log.info({ what: 'comments' }, `comments: ${cancelled} read(s) cancelled by the viewer`);
    return { cancelled };
  });
  // The path without a browser alone, on one video (the id given, else the last one it read): is TikTok still answering it?
  app.get<{ Querystring: { id?: string } }>('/api/comments/check', resolveLimit, async (req, reply) => {
    const t0 = Date.now();
    const id = String(req.query.id || guestLastGoodVideo() || '').trim();
    try {
      if (!/^\d{5,30}$/.test(id)) throw new SocialError('Give a TikTok video id: /api/comments/check?id=<digits> (none has been read yet to ask again)', 400);
      const r = await fetchCommentsAsGuest(id, 0, socialLog('comments'), untilGone(reply));
      const status = tiktokGuestStatus();
      if (!r) return { ok: false, id, reason: `not tried: ${status.state}${status.helper.reason ? ` (${status.helper.reason})` : status.pausedUntil ? ` until ${status.pausedUntil}` : ''}`, elapsedMs: Date.now() - t0, status };
      return { ok: true, id, comments: r.comments.length, total: r.total, hasMore: r.hasMore, first: r.comments[0] ? { text: r.comments[0].text.slice(0, 80), by: r.comments[0].user.uniqueId } : undefined, elapsedMs: r.elapsedMs, status };
    } catch (e) {
      if (e instanceof SocialError) return socialFail(reply, e, t0);
      return { ok: false, id, reason: (e as Error).message, elapsedMs: Date.now() - t0, status: tiktokGuestStatus() };
    }
  });
  app.get<{ Querystring: { id?: string; author?: string } }>('/api/comments/debug', async (req, reply) => {
    const t0 = Date.now();
    try {
      const { id, author } = commentArgs({ id: String(req.query.id || ''), author: String(req.query.author || '') });
      return await commentsDebug(id, author, socialLog('comments'), untilGone(reply));
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  app.post<{ Body: ConversationRequest }>('/api/inbox/open', resolveLimit, async (req, reply) => {
    const t0 = Date.now();
    try {
      const id = String(req.body?.id || '').trim();
      if (!id) throw new SocialError('Which conversation?', 400);
      if (id.startsWith('@')) handle(id);
      return await conversation(id, socialLog('inbox'), untilGone(reply));
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });
  app.post<{ Body: SendMessageRequest }>('/api/inbox/send', resolveLimit, async (req, reply) => {
    const t0 = Date.now();
    try {
      const id = String(req.body?.id || '').trim();
      if (!id) throw new SocialError('Which conversation?', 400);
      if (id.startsWith('@')) handle(id);
      return await sendMessage(id, String(req.body?.text || ''), socialLog('inbox'), untilGone(reply));
    } catch (e) {
      return socialFail(reply, e, t0);
    }
  });

  app.get<{ Querystring: { platform?: string; recheck?: string; badge?: string } }>('/api/session', async (req): Promise<SessionStatus> => {
    const platform = platformOf(req.query.platform);
    // badge=1 is the home screen's sign-in badge. For Instagram it says what the server knows and
    // nothing more: the home screen never makes the server contact Instagram. (Until 2026-12-06 the
    // badge queued the check of saved cookies after every restart: a headless browser signing in to
    // the account from the server's address - the account API and at times the account settings
    // page - without anybody having opened Instagram. Six such checks in twelve days against one
    // real visit of the app, and Instagram ended the session and asked for a new password.)
    // The check runs when Instagram is opened: its feed and its Profile panel ask without `badge`.
    if (platform === 'instagram' && req.query.badge === '1') return instagramSessionStatus(false, true);
    // recheck=1 is the panel's "Check again": a deliberate check of saved Instagram cookies goes past the probe pacing.
    return platform === 'youtube' ? youtubeSessionStatus() : platform === 'instagram' ? instagramSessionStatus(req.query.recheck === '1') : platform === 'facebook' ? facebookSessionStatus(req.query.recheck === '1') : sessionProbe();
  });
  // TikTok keeps several sign-ins (tiktokAccounts.ts): the list, and add / switch / remove. One is active at a time;
  // the main account's saved sign-in is never touched by any of these.
  const accountsNow = async (): Promise<TikTokAccountsResponse> => ({ accounts: tiktokAccountList(), active: activeAccountId(), session: await sessionProbe() });
  app.get('/api/session/accounts', async () => accountsNow());
  // Search answers and account pages kept for every device (cachedSocial) were read as the account that was active:
  // they carry its follow states and its video addresses, so they go when another account becomes the active one.
  onTikTokAccountChange(() => {
    invalidateJobs('search|tiktok|');
    invalidateJobs('profile|tiktok|');
  });
  app.post<{ Body: TikTokAccountRequest }>('/api/session/accounts', resolveLimit, async (req, reply) => {
    const log = (m: string): void => req.log.info({ what: 'tiktok-session' }, m);
    try {
      const action = req.body?.action;
      const id = String(req.body?.id || '');
      if (action === 'add') await addTikTokAccount(typeof req.body?.label === 'string' ? req.body.label : undefined, log);
      else if (action === 'switch') await switchTikTokAccount(id, log);
      else if (action === 'remove') removeTikTokAccount(id, log);
      else if (action === 'direct') setTikTokDirect(id, req.body?.on === true, log);
      else throw new TikTokAccountError('action must be add, switch, remove or direct');
      return await accountsNow();
    } catch (e) {
      return reply.code(e instanceof TikTokAccountError ? e.status : 500).send({ ...(await accountsNow()), error: (e as Error).message });
    }
  });
  // What the signed-in For You page sends by itself (names and sizes, never values) and, with ?storage=1, the shapes of
  // what it keeps: does the page prove a key that cannot leave the browser? Looks only; opens nothing, asks TikTok nothing.
  app.get<{ Querystring: { storage?: string } }>('/api/session/wire', async (req) => wireReport(req.query.storage === '1'));
  // The last sign-in log lines (what the server did on TikTok's page / with the YouTube cookies), for diagnosing without a shell.
  app.get<{ Querystring: { platform?: string } }>('/api/session/log', async (req) => {
    const platform = platformOf(req.query.platform);
    return platform === 'youtube' ? youtubeSessionLog() : platform === 'instagram' ? instagramSessionLog() : platform === 'facebook' ? facebookSessionLog() : sessionLog();
  });
  // A cookies.txt export can run to a few hundred KB when a whole browser was exported (the server keeps youtube.com only).
  app.post<{ Body: SessionLoginRequest }>('/api/session/login', { ...resolveLimit, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const platform = platformOf(req.body?.platform);
    try {
      if (platform === 'instagram') {
        instagramForYou = undefined;
        // 'page' = Instagram's own sign-in page, open in the server's browser and shown in the app (no cookie export).
        const mode = req.body?.mode === 'window' ? 'window' : req.body?.mode === 'page' ? 'page' : 'cookies';
        // The pasting browser is normally the one the cookies came from: its identity goes with them.
        return await instagramStartLogin(mode, typeof req.body?.cookies === 'string' ? req.body.cookies : undefined, (m) => req.log.info({ what: 'instagram-session' }, m), req.headers['user-agent']);
      }
      if (platform === 'youtube') {
        const mode = req.body?.mode === 'window' ? 'window' : req.body?.mode === 'code' ? 'code' : 'cookies';
        // A new sign-in may be another account: its feed starts from an empty stock.
        if (mode === 'code') youtubeForYou = undefined;
        return await youtubeStartLogin(mode, typeof req.body?.cookies === 'string' ? req.body.cookies : undefined, (m) => req.log.info({ what: 'youtube-session' }, m));
      }
      if (platform === 'facebook') {
        facebookForYou = undefined;
        const mode = req.body?.mode === 'window' ? 'window' : 'cookies';
        return await facebookStartLogin(mode, typeof req.body?.cookies === 'string' ? req.body.cookies : undefined, (m) => req.log.info({ what: 'facebook-session' }, m), req.headers['user-agent']);
      }
      // TikTok: the QR code, a window on the server, or the cookies of a browser that is signed in (for an account that cannot scan).
      const mode = req.body?.mode === 'window' ? 'window' : req.body?.mode === 'cookies' ? 'cookies' : 'qr';
      return await startLogin(mode, (m) => req.log.info({ what: 'tiktok-session' }, m), typeof req.body?.cookies === 'string' ? req.body.cookies : undefined);
    } catch (e) {
      const status = e instanceof YouTubeSessionError || e instanceof InstagramSessionError || e instanceof FacebookSessionError || e instanceof TikTokAccountError ? e.status : 500;
      const base = platform === 'youtube' ? await youtubeSessionStatus() : platform === 'instagram' ? await instagramSessionStatus() : platform === 'facebook' ? await facebookSessionStatus() : sessionStatus();
      return reply.code(status).send({ ...base, error: (e as Error).message });
    }
  });
  app.post<{ Body: SessionActionRequest }>('/api/session/logout', async (req) => {
    if (platformOf(req.body?.platform) === 'youtube') {
      youtubeForYou = undefined;
      return youtubeLogout();
    }
    if (platformOf(req.body?.platform) === 'instagram') {
      instagramForYou = undefined;
      return instagramLogout();
    }
    if (platformOf(req.body?.platform) === 'facebook') {
      facebookForYou = undefined;
      return facebookLogout();
    }
    return logout();
  });
  // Cancels a pending sign-in and forgets its token/ticket/dialog (the next sign-in starts from zero).
  app.post<{ Body: SessionActionRequest }>('/api/session/cancel', async (req) => {
    const platform = platformOf(req.body?.platform);
    return platform === 'youtube' ? youtubeCancelLogin() : platform === 'instagram' ? instagramCancelLogin() : platform === 'facebook' ? facebookCancelLogin() : cancelLogin();
  });
  // Clicks / typing for TikTok's verification modal on the headless sign-in page, and for Instagram's own
  // sign-in page shown in the app (see SessionInputRequest). The body is never logged: it may be a password.
  app.post<{ Body: SessionInputRequest }>('/api/session/input', async (req, reply) => {
    const instagram = platformOf(req.body?.platform) === 'instagram';
    try {
      return instagram ? await instagramLoginInput(req.body) : await sessionInput(req.body || { type: 'shot' });
    } catch (e) {
      return reply.code(409).send({ ...(instagram ? await instagramSessionStatus(false, true) : sessionStatus()), error: (e as Error).message });
    }
  });

  registerProxyRoutes(app);
  // ---- Live TV (livetv.html): providers, channels, the guide, tuning and the stream relay
  registerLiveTv(app);
  // ---- Kids mode (kids.html) and Parental controls (parent.html): rules, screening, the kids' rows
  registerKids(app, resolveLimit);

  // ---- Video Downloader (download.html): look a link up, start a download, poll it, fetch the file
  const downloadError = (reply: { code(n: number): { send(b: unknown): unknown } }, e: unknown): unknown => {
    const err = e as DownloadError;
    return reply.code(err instanceof DownloadError ? err.status : 502).send({ error: err.message || String(e) });
  };
  app.get('/api/download/sources', async () => ({ sources: DOWNLOAD_SOURCES, maxBytes: MAX_BYTES, ffmpeg: (await detectFfmpeg()).available, ytdlp: (await detectYtDlp()).available }));
  app.post<{ Body: DownloadProbeRequest }>('/api/download/probe', resolveLimit, async (req, reply) => {
    const url = String(req.body?.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return reply.code(400).send({ error: 'Paste a link that starts with https://' });
    try {
      return await probeDownload(url);
    } catch (e) {
      req.log.warn({ url: url.slice(0, 120), err: (e as Error).message }, 'download probe failed');
      return downloadError(reply, e);
    }
  });
  app.post<{ Body: DownloadStartRequest }>('/api/download/start', resolveLimit, async (req, reply) => {
    try {
      return await startDownload(String(req.body?.probeId || ''), String(req.body?.optionId || ''));
    } catch (e) {
      req.log.warn({ err: (e as Error).message }, 'download start failed');
      return downloadError(reply, e);
    }
  });
  app.get<{ Params: { id: string } }>('/api/download/jobs/:id', async (req, reply) => {
    const job = getJob(req.params.id);
    return job || reply.code(404).send({ error: 'No such download (the server may have restarted)' });
  });
  app.post<{ Params: { id: string } }>('/api/download/jobs/:id/cancel', async (req, reply) => {
    const job = cancelJob(req.params.id);
    return job || reply.code(404).send({ error: 'No such download' });
  });
  app.get<{ Params: { id: string } }>('/api/download/jobs/:id/file', async (req, reply) => {
    const f = jobFile(req.params.id);
    if (!f) return reply.code(404).send({ error: 'That file is not here any more: download it again' });
    const ascii = f.fileName.replace(/[^ -~]/g, '_').replace(/"/g, "'");
    const stream = fs.createReadStream(f.path);
    stream.on('end', () => jobServed(req.params.id));
    return reply
      .code(200)
      .headers({
        'content-type': f.mime,
        'content-length': String(f.sizeBytes),
        'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.fileName)}`,
        'cache-control': 'no-store',
      })
      .send(stream);
  });

  // ---- Video Library (library.html): the shared list of saved links, categories, qualities on offer
  const libraryError = (reply: { code(n: number): { send(b: unknown): unknown } }, e: unknown): unknown => {
    const err = e as { message?: string; status?: number };
    const status = e instanceof LibraryError || e instanceof DownloadError || e instanceof YouTubeError || e instanceof InstagramError || e instanceof FacebookError || e instanceof InstagramSessionError || e instanceof FacebookSessionError ? err.status || 502 : 502;
    return reply.code(status).send({ error: err.message || String(e) });
  };
  app.get<{ Querystring: { rev?: string } }>('/api/library', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const s = libraryState();
    if (req.query.rev !== undefined && Number(req.query.rev) === s.rev) return { rev: s.rev, unchanged: true };
    return s;
  });
  app.post<{ Body: LibrarySaveRequest }>('/api/library', resolveLimit, async (req, reply) => {
    try {
      const r = saveLink(String(req.body?.url || ''), Array.isArray(req.body?.categoryIds) ? req.body!.categoryIds!.map(String) : [], { hint: cleanHint(req.body?.hint) });
      return { ...r, state: libraryState() };
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  app.post<{ Params: { id: string }; Body: LibraryEntryPatch }>('/api/library/entries/:id', async (req, reply) => {
    try {
      return { entry: patchEntry(req.params.id, req.body || {}), state: libraryState() };
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  app.post<{ Params: { id: string } }>('/api/library/entries/:id/delete', async (req, reply) => {
    try {
      deleteEntry(req.params.id);
      return libraryState();
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  app.post<{ Params: { id: string } }>('/api/library/entries/:id/refresh', resolveLimit, async (req, reply) => {
    try {
      return { entry: refreshEntry(req.params.id), state: libraryState() };
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  app.get<{ Params: { id: string } }>('/api/library/entries/:id/options', resolveLimit, async (req, reply) => {
    try {
      reply.header('cache-control', 'no-store');
      return await entryOptions(req.params.id);
    } catch (e) {
      req.log.warn({ id: req.params.id, err: (e as Error).message }, 'library options failed');
      return libraryError(reply, e);
    }
  });
  app.post<{ Body: LibraryCategoryRequest }>('/api/library/categories', async (req, reply) => {
    try {
      return { category: addCategory(req.body?.name), state: libraryState() };
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  app.post<{ Params: { id: string }; Body: LibraryCategoryRequest }>('/api/library/categories/:id', async (req, reply) => {
    try {
      return { category: renameCategory(req.params.id, req.body?.name), state: libraryState() };
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  app.post<{ Params: { id: string } }>('/api/library/categories/:id/delete', async (req, reply) => {
    try {
      deleteCategory(req.params.id);
      return libraryState();
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  // ---- "Download to library": the video fetched to the server once (converted to MP4 when needed), served to every browser
  app.post<{ Body: LibrarySaveRequest }>('/api/library/import', resolveLimit, async (req, reply) => {
    try {
      const r = importLink(String(req.body?.url || ''), Array.isArray(req.body?.categoryIds) ? req.body!.categoryIds!.map(String) : [], cleanHint(req.body?.hint));
      return { ...r, state: libraryState() };
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  app.post<{ Params: { id: string } }>('/api/library/entries/:id/import', resolveLimit, async (req, reply) => {
    try {
      const started = startImport(req.params.id);
      return { started, state: libraryState() };
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  // stops a running import, or forgets a failed one
  app.post<{ Params: { id: string } }>('/api/library/entries/:id/import/cancel', async (req, reply) => {
    try {
      cancelImport(req.params.id);
      dismissImport(req.params.id);
      return libraryState();
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  app.post<{ Params: { id: string } }>('/api/library/entries/:id/file/delete', async (req, reply) => {
    try {
      deleteFile(req.params.id);
      return libraryState();
    } catch (e) {
      return libraryError(reply, e);
    }
  });
  // The server copy: whole (the in-app download), by Range (the player), or as a file download (?dl=<name>).
  app.get<{ Params: { id: string }; Querystring: { dl?: string } }>('/api/library/file/:id', async (req, reply) => {
    const f = fileInfo(req.params.id);
    if (!f) return reply.code(404).send({ error: 'There is no copy of this video on the server' });
    const headers: Record<string, string> = { 'content-type': f.mime, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store' };
    if (req.query.dl !== undefined) {
      const name = String(req.query.dl || f.name) || f.name;
      const ascii = name.replace(/[^ -~]/g, '_').replace(/"/g, "'");
      headers['content-disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : Math.max(0, f.size - Number(range[2]));
      let end = range[1] && range[2] ? Math.min(Number(range[2]), f.size - 1) : f.size - 1;
      if (!range[1]) start = Math.max(0, f.size - Number(range[2]));
      if (start >= f.size || start > end) return reply.code(416).headers({ 'content-range': `bytes */${f.size}` }).send();
      end = Math.min(end, f.size - 1);
      return reply
        .code(206)
        .headers({ ...headers, 'content-range': `bytes ${start}-${end}/${f.size}`, 'content-length': String(end - start + 1) })
        .send(fs.createReadStream(f.path, { start, end }));
    }
    return reply.code(200).headers({ ...headers, 'content-length': String(f.size) }).send(fs.createReadStream(f.path));
  });
  // Thumbnails are copied once when the link is saved (the platforms' cover URLs expire); the ?v= changes with the file.
  app.get<{ Params: { id: string } }>('/api/library/thumb/:id', async (req, reply) => {
    const f = thumbFile(req.params.id);
    if (!f) return reply.code(404).send({ error: 'No thumbnail' });
    return reply.code(200).headers({ 'content-type': f.mime, 'cache-control': 'public, max-age=31536000, immutable' }).send(fs.createReadStream(f.path));
  });

  app.get('/api/stats', async () => ({ downloads: downloaderStats(), library: libraryStats(), imports: importStats(), livetv: liveTvStats(), mediaRecords: mediaCount(), exploreStock: exploreStock(), youtubeStock: youtubeStock(), youtubeForYouStock: youtubeForYou?.stats, instagramStock: instagramStock(), instagramForYouStock: instagramForYou?.stats, instagram: instagramStats(), facebookStock: facebookStock(), facebookForYouStock: facebookForYou?.stats, facebook: facebookStats(), forYouStock: forYouStock(), mirror: mirrorStats(), jobs: jobStats(), workPage: workState(), homeTopUps: homeTopUps.stats(), uptimeSec: Math.round(process.uptime()) }));

  if (config.serveClient) {
    const dist = findUp(path.join('client', 'dist')) || findUp(path.join('client', 'dist'), process.cwd()) || path.resolve('client', 'dist');
    if (fs.existsSync(dist)) {
      const fastifyStatic = (await import('@fastify/static')).default;
      // The launcher (home.html) is the landing page; the lab player stays at /index.html.
      // Built assets carry a content hash in their name: cache them for good, so opening an app does not
      // revalidate every script and stylesheet over the car's mobile link. Pages keep revalidating.
      const setHeaders = (res: { setHeader(name: string, value: string): void }, filePath: string): void => {
        if (/[\\/]assets[\\/]/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      };
      await app.register(fastifyStatic, { root: dist, prefix: '/', index: ['home.html'], setHeaders });
      app.log.info({ dist }, 'serving built client');
    } else {
      app.log.warn({ dist }, 'SERVE_CLIENT is set but client/dist does not exist (run npm run build)');
    }
  }
  return app;
}

if (require.main === module) {
  buildServer()
    .then(async (app) => {
      const addr = await app.listen({ port: config.port, host: config.host });
      // server copies: stray files of interrupted imports go; imports that were running start over
      sweepFiles();
      resumeImports();
      app.log.info(`StreamAnywhere resolver/proxy listening on ${addr}`);
      warmYtDlp();
      // The Explore categories served before: their stock comes back from disk and is kept fresh
      // from now on (reservoir keepStocked), so the first open after a restart is answered at once.
      for (const c of EXPLORE_CATEGORIES) {
        if (hasBatch(`tiktok-explore-${c.id}`)) exploreReservoir(c.id, (m) => app.log.info({ platform: 'tiktok', source: 'explore' }, m), (err, msg) => app.log.warn({ platform: 'tiktok', source: 'explore', err }, msg));
      }
      // systemd stop/restart: close the headless browsers first, otherwise the stop waits for the
      // 90 s SIGTERM timeout and Chromium gets SIGKILLed (leaving stale profile locks behind).
      for (const sig of ['SIGTERM', 'SIGINT'] as const) {
        process.once(sig, () => {
          app.log.info({ sig }, 'shutting down');
          shutdownYtDlp();
          closeTlsBridge();
          shutdownDownloader();
          shutdownMirror();
          flushLibrary();
          flushLiveTv();
          flushKids();
          saveAvatarStore();
          void Promise.race([Promise.all([shutdownBrowsers(), shutdownYouTubeSession(), shutdownInstagram(), shutdownInstagramSession(), shutdownFacebookSession()]), new Promise((r) => setTimeout(r, 8000))]).finally(() => process.exit(0));
        });
      }
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
