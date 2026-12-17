/**
 * Types shared between the Fastify server and the Vite client.
 * The client imports this file directly (Vite fs.allow covers ../shared).
 */

export type SourceKind = 'tiktok' | 'youtube' | 'instagram' | 'facebook' | 'mp4';
export type ResolverKind = 'native' | 'ytdlp' | 'passthrough';

/**
 * A platform is one "app" on the launcher (home.html): its own feed, search and sign-in. The feed
 * page is shared; `platform` in a request tells the server which one it is asking about.
 */
export type Platform = 'tiktok' | 'youtube' | 'instagram' | 'facebook';
export const PLATFORM_IDS: Platform[] = ['tiktok', 'youtube', 'instagram', 'facebook'];
export const platformOf = (v: unknown): Platform => (v === 'youtube' ? 'youtube' : v === 'instagram' ? 'instagram' : v === 'facebook' ? 'facebook' : 'tiktok');
export type CodecFamily = 'h264' | 'h265' | 'av1' | 'vp9' | 'unknown';

/** Result of a server-side HTTP probe of a media URL (what the *server* observed, not the browser). */
export interface ServerProbe {
  url: string;
  status: number;
  ok: boolean;
  error?: string;
  finalUrl?: string;
  redirects: number;
  headers: {
    accessControlAllowOrigin?: string;
    accessControlAllowCredentials?: string;
    accessControlExposeHeaders?: string;
    acceptRanges?: string;
    contentType?: string;
    contentLength?: string;
    contentRange?: string;
    server?: string;
  };
  /** Requested with Origin: <client origin> and Range: bytes=0-1 */
  requestedOrigin: string;
  elapsedMs: number;
}

export interface MediaFormat {
  id: string;
  label: string;
  codec: CodecFamily;
  codecDetail?: string;
  width?: number;
  height?: number;
  bitrate?: number;
  /**
   * A URL the browser may try to fetch itself (no cookies, expected to carry CORS headers).
   * Absent when no cookie-free URL is known for this format.
   */
  directUrl?: string;
  /** 'redirect' = www.tiktok.com/aweme/v1/play (302 to CDN); 'cdn' = resolved final CDN URL; 'origin' = plain MP4 URL as given */
  directKind?: 'redirect' | 'cdn' | 'origin';
  /** The redirecting URL when directKind is 'cdn' (lets the browser retry the redirect itself) */
  redirectUrl?: string;
  /**
   * The session-cookie-bound upstream URL (e.g. v16-webapp-prime.*.tiktok.com). Exposed only so the
   * diagnostics panel can demonstrate that it is NOT fetchable from the browser; the proxy uses it.
   */
  cookieBoundUrl?: string;
  /** Server-side observation for directUrl, if the server probed it */
  serverProbe?: ServerProbe;
  /** Proxy relay endpoint (/api/media/:id). Absent when upstream host is not allowlisted for relaying. */
  proxyUrl?: string;
  mediaId?: string;
  /**
   * YouTube hands out picture and sound as two files (no muxed format without a PO token); the
   * player then fetches this second file (proxy relay, AAC in fragmented MP4) and plays both in sync.
   */
  audioProxyUrl?: string;
  audioMediaId?: string;
  /** Upstream playback URL needs the session cookies the server captured (only the proxy can supply them). */
  requiresCookies: boolean;
  /** Epoch seconds at which the upstream URL stops working, if derivable from the URL */
  expiresAt?: number;
  /** Host of the URL the proxy would relay */
  upstreamHost?: string;
}

export interface ResolveResponse {
  source: SourceKind;
  resolver: ResolverKind;
  id: string;
  inputUrl: string;
  canonicalUrl?: string;
  title?: string;
  author?: string;
  duration?: number;
  width?: number;
  height?: number;
  /** The profile picture of the video's channel, when the server knows it already (YouTube; else POST /api/avatar) */
  authorAvatar?: string;
  cover?: string;
  formats: MediaFormat[];
  warnings: string[];
  /** Milliseconds the resolver took */
  elapsedMs: number;
  /** Which strategies were attempted and how they ended */
  attempts: { resolver: ResolverKind; ok: boolean; error?: string; elapsedMs: number }[];
}

export interface ResolveRequest {
  url: string;
  /** Ask the server to probe direct URLs with an Origin header (default true) */
  probe?: boolean;
  /** Browser origin to use for the server-side probe (defaults to request Origin header) */
  origin?: string;
  /**
   * The video is not the one in view yet (the feed gets the next ones ready): a slow lookup for it
   * waits behind the lookups a viewer is looking at. Asked again without it, the lookup moves up.
   */
  ahead?: boolean;
}

/** POST /api/avatar: the profile picture of a video's channel (YouTube's listings do not carry it). Any one of the three is enough. */
export interface AvatarRequest {
  platform?: Platform;
  videoId?: string;
  channelId?: string;
  handle?: string;
}
export interface AvatarResponse {
  /** An image address; absent when the platform gave none */
  avatar?: string;
  /**
   * The picture is one the server kept (up to 30 days) and it is checking for a newer one right
   * now: asking again a few seconds later gives the channel's current picture.
   */
  refreshing?: boolean;
}

export interface ReportRequest {
  mediaId?: string;
  url?: string;
  connection: 'direct' | 'proxy' | 'test' | 'local' | 'embed';
  renderer: string;
  ok: boolean;
  detail?: string;
  /** Feed-page problem reports: what went wrong ('feed batch', 'resolve', 'player', 'page error'), where, on what */
  kind?: string;
  platform?: Platform;
  page?: string;
  ua?: string;
}

export interface HealthResponse {
  ok: true;
  node: string;
  ytdlp: { available: boolean; version?: string; command?: string; error?: string };
  /** The warm yt-dlp Python processes (see server/scripts/ytdlp-daemon.py) */
  /** `jsRuntime`: the Deno the yt-dlp helper found (yt-dlp runs YouTube's player script with it); missing without one */
  ytdlpDaemon?: { enabled: boolean; python?: string; running: number; busy: number; version?: string; jsRuntime?: string };
  /** Merges YouTube's separate video and audio files (the Video Downloader) */
  ffmpeg?: { available: boolean; path?: string; version?: string; error?: string };
  /**
   * YouTube search (server/src/youtubeSearch.ts): `direct` = YouTube's web API, `ytdlp` = forced
   * off (YOUTUBE_SEARCH=ytdlp). `fallback` counts searches the direct path could not answer since
   * the start (yt-dlp answered them); `lastFallback` says why. Missing on an older build.
   */
  youtubeSearch?: { mode: 'direct' | 'ytdlp'; clientVersion: string; direct: number; fallback: number; lastFallback?: { at: string; reason: string } };
  /**
   * YouTube video lookups (server/src/youtubePlayer.ts): `direct` = YouTube's player API asked as
   * `client`, `ytdlp` = forced off (YOUTUBE_PLAYER=ytdlp). `fallback` counts videos the direct
   * path could not answer since the start (yt-dlp was asked); `lastFallback` says why. Missing on
   * an older build.
   */
  youtubePlayer?: { mode: 'direct' | 'ytdlp'; client: string; direct: number; fallback: number; lastFallback?: { at: string; reason: string } };
  /** YouTube channel pictures (youtubeAvatar.ts): how many are kept and how the lookups went */
  youtubeAvatar?: { kept: number; running: number; waiting: number; lookups: number; requests: number; found: number; failed: number; refreshed: number; changed: number; lastFailure?: { at: string; reason: string } };
  /** YouTube's slow lookups (yt-dlp, one at a time): running and waiting in line, and how many were answered as the signed-in account / as a guest */
  youtubeSlow?: { running: number; queued: number; asAccount?: number; asGuest?: number; lastAccountFailure?: { at: string; reason: string } };
  /**
   * TikTok asked as a signed-out visitor without a browser (server/src/tiktokGuest.ts; a video's
   * comments). `state`: unused = not asked yet, ok = the last request was answered, failing = it
   * was not, paused = skipped for a while after failures in a row (the signed-in browser is used
   * meanwhile), unavailable = switched off or no connection helper. `signerBuild` is the build of
   * TikTok's page script the signer imitates, `scriptSeen` the one TikTok's page loaded last.
   * Missing on an older build.
   */
  tiktokGuest?: {
    mode: 'on' | 'off';
    state: 'unused' | 'ok' | 'failing' | 'paused' | 'unavailable';
    signerBuild: string;
    signingAs: string;
    scriptSeen?: string;
    calls: number;
    ok: number;
    failed: number;
    visits: number;
    visit?: { ageSec: number; calls: number };
    lastOk?: { at: string; ms: number };
    lastFailure?: { at: string; reason: string };
    pausedUntil?: string;
    /** Per kind of read asked so far (comments, replies, explore, search, accounts, profile, posts): each has its own failure count and pause */
    paths?: Record<string, { state: 'ok' | 'failing' | 'paused'; calls: number; ok: number; failed: number; lastFailure?: { at: string; reason: string }; pausedUntil?: string }>;
    /** The Python helper that opens connections the way Chrome does (server/scripts/tls-bridge.py, curl_cffi) */
    helper: { available?: boolean; running: boolean; python?: string; version?: string; requests: number; failed: number; starts: number; reason?: string; lastError?: { at: string; reason: string } };
  };
  resolver: string;
  proxyAllowedHosts: string[];
  uptimeSec: number;
  /**
   * How the machine is doing and what the server is busy with (the home screen and the Live TV
   * page show it while they wait). Missing on an older build.
   */
  server?: ServerStatus;
}

export interface ServerStatus {
  /** Memory available on the machine, and its total (MB) */
  memoryMb: number;
  memoryTotalMb: number;
  /** Swap in use, and the swap size (MB; 0 when there is none) */
  swapMb: number;
  swapTotalMb: number;
  /** The server process's resident memory (MB) */
  rssMb: number;
  /** One-minute load per CPU (above ~1.5 the machine is busy) */
  load: number;
  /** How late the server's timers ran at worst in the last ~30 s (ms): seconds mean a starved machine */
  lagMs: number;
  /** The machine is starved (little memory, deep in swap, timers late): everything takes longer */
  pressure: boolean;
  /** Why, in words, when `pressure` is set */
  reason?: string;
  /** What the server is doing right now, in words ("refreshing the channel list of IPTV-org – Kids") */
  busy: string[];
  /** The headless TikTok browser is running (it is the big memory user on the small VM) */
  browser: boolean;
}

export interface ProbeRequest {
  url: string;
  origin?: string;
}

// ---------------------------------------------------------------- feed (TikTok-style stream)

/**
 * 'explore'  – TikTok's public Explore feed (no login, works on every server incl. IIS).
 * 'foryou'   – the personalised For You feed of a signed-in TikTok account. Needs the Node server
 *              with a real Chrome/Edge session (see server/src/session.ts); the signed-in browser
 *              profile does the request signing TikTok requires (msToken / X-Bogus / X-Gnarly).
 */
export type FeedSource = 'explore' | 'foryou';

export interface FeedAuthor {
  id?: string;
  uniqueId?: string;
  nickname?: string;
  avatar?: string;
  /** Whether the signed-in account follows this one, when the source says (TikTok items carry `relation`) */
  followState?: FollowState;
}

export interface FeedStats {
  plays?: number;
  likes?: number;
  comments?: number;
  shares?: number;
}

export interface FeedItem {
  id: string;
  canonicalUrl: string;
  author: FeedAuthor;
  desc?: string;
  createTime?: number;
  duration?: number;
  width?: number;
  height?: number;
  cover?: string;
  music?: string;
  stats: FeedStats;
  /** Same shape as the resolver output: direct (cookie-free) URL + proxy relay per quality. H.264 first. */
  formats: MediaFormat[];
}

export interface FeedRequest {
  /** Which platform's feed (default tiktok) */
  platform?: Platform;
  source: FeedSource;
  /** Explore category id (see EXPLORE_CATEGORIES / YOUTUBE_CATEGORIES); default = All */
  category?: number;
  /** Items wanted (server clamps) */
  count?: number;
  /** Opaque continuation from the previous response */
  cursor?: string;
  /**
   * The viewer has nothing on screen: a server with nothing ready answers with videos it served
   * earlier (FeedResponse.stale) instead of making them wait. Not sent while videos are on screen
   * (a saved feed, an earlier batch): those were the server's last videos anyway, and the viewer
   * wants fresh ones, prefetched ahead, so the wait for the source costs them nothing.
   */
  quick?: boolean;
  /**
   * The home screen filling a device's saved feeds ahead of time: answer only with what is ready
   * (the stock, or earlier videos), start nothing (no fill, no browser, no sign-in check), and
   * answer empty rather than wait.
   */
  prefetch?: boolean;
  /**
   * The home screen, for an app this device already holds a feed of: hand out nothing, but top the
   * feed's stock up in the background when it is low and the server has served that feed before,
   * so the app finds fresh videos ready when it is opened. Answers empty at once.
   */
  warm?: boolean;
}

export interface FeedResponse {
  source: FeedSource;
  items: FeedItem[];
  hasMore: boolean;
  cursor?: string;
  warnings: string[];
  elapsedMs: number;
  /**
   * The server had nothing ready and answered with videos it served earlier (its last good batch,
   * kept on disk) instead of making the viewer wait; fresh ones are being fetched. Their play URLs
   * may have expired: the client gets new ones from the video's page when one fails.
   */
  stale?: boolean;
  /** A line for the viewer about a stale answer: what was served instead of the feed asked for (e.g. Explore videos while For You loads) */
  note?: string;
  /**
   * TikTok For You: how these videos were read - `direct`: TikTok was asked without a browser (an
   * account in the test), `browser`: by the signed-in browser on the server. Absent for stock answers.
   */
  via?: ReadVia;
  /** TikTok For You: the server's account these are for ("main" or an id); a page holding another account's videos drops them */
  account?: string;
}

/** How the server read something from TikTok: asked directly (no browser), or through its signed-in browser */
export type ReadVia = 'direct' | 'browser';

/** GET /api/feed/progress?platform=: the step a slow fill is on (no text when nothing is running). */
export interface FeedProgress {
  platform: Platform;
  /** e.g. "Starting Instagram's browser on the server…" */
  text?: string;
  /** How long the job has been on this step */
  forMs?: number;
}

/**
 * One piece of work on the server (GET /api/activity): a request being answered or a job of the
 * server's own, with the step it is on. See server/src/activity.ts.
 */
export interface ActivityEntry {
  id: number;
  /** What it is, e.g. "Getting a YouTube video ready" */
  what: string;
  /** The step it is on, e.g. "yt-dlp: reading the video's page on YouTube" */
  step?: string;
  /** The step in a few words for the one-line status ("reading the video's page"), where the work names one */
  brief?: string;
  /** An API request's activity: its method and path ("POST /api/resolve"), so the page that waits for it finds it */
  route?: string;
  /** ...and what it is about where that tells requests of one route apart (a video lookup: the video's address) */
  ref?: string;
  /** How long it has been running (or ran, when ended) */
  forMs: number;
  /** How long it has been on this step */
  stepForMs?: number;
  platform?: Platform;
  /** A job nobody is waiting for (a top-up, a refresh on a timer) */
  background?: boolean;
  /** Set once it is over (kept in the list for a few seconds): how it ended */
  ended?: { agoMs: number; failed?: boolean; result?: string };
}

/** A recent line of the server's log, for the "what just happened" part of a waiting screen. */
export interface ActivityLogLine {
  agoMs: number;
  /** 'warn' and 'error' lines are problems */
  level: 'info' | 'warn' | 'error';
  text: string;
}

/**
 * GET /api/activity: what the server is doing right now, what it just logged, and how the machine
 * is doing. Every page asks it while it waits for the server, so a wait says what it is waiting for.
 */
export interface ActivityResponse {
  activities: ActivityEntry[];
  recent: ActivityLogLine[];
  server: ServerStatus;
}

// ---------------------------------------------------------------- search / profiles / follow / messages
// All served by the headless browser on the server (server/src/social.ts). Search and profiles work
// without a sign-in (TikTok's guest view); follow and messages need the signed-in session.

export interface UserSummary {
  id?: string;
  secUid?: string;
  uniqueId: string;
  nickname?: string;
  avatar?: string;
  signature?: string;
  verified?: boolean;
  followers?: number;
  following?: number;
  likes?: number;
  videos?: number;
  /** As TikTok reports it for the signed-in account (unknown when signed out) */
  followState?: FollowState;
}

export type FollowState = 'none' | 'following' | 'friends' | 'requested' | 'unknown';

export interface SearchRequest {
  platform?: Platform;
  q: string;
  /** Continuation from the previous response (0 for a new search) */
  offset?: number;
}

export interface SearchResponse {
  q: string;
  items: FeedItem[];
  users: UserSummary[];
  hasMore: boolean;
  offset: number;
  warnings: string[];
  elapsedMs: number;
  /** Set when this is an earlier answer (this many seconds old) and the server is fetching a fresh one: ask again in a little while */
  cachedAgeSec?: number;
  /** TikTok: how the search was made (see FeedResponse.via) */
  via?: ReadVia;
}

export interface ProfileRequest {
  platform?: Platform;
  /** @handle without the @ */
  user: string;
  /** Videos already received (the server scrolls the profile page until it has more) */
  offset?: number;
  count?: number;
}

export interface ProfileResponse {
  user: UserSummary;
  items: FeedItem[];
  offset: number;
  hasMore: boolean;
  warnings: string[];
  elapsedMs: number;
  /** As on SearchResponse: an earlier answer, a fresh one is being fetched */
  cachedAgeSec?: number;
}

export interface FollowRequest {
  /** Which platform's account (default tiktok); TikTok and Instagram have follows */
  platform?: Platform;
  user: string;
  /** The account's id when the viewer's item carries it (Instagram's follow call takes the id) */
  id?: string;
  follow: boolean;
}

export interface FollowResponse {
  user: string;
  followState: FollowState;
  warnings: string[];
  /** TikTok: how the follow was made (see FeedResponse.via) */
  via?: ReadVia;
}

export interface Conversation {
  /** Opaque id the server uses to find the thread again (its place in TikTok's list + title) */
  id: string;
  title: string;
  avatar?: string;
  preview?: string;
  time?: string;
  unread?: boolean;
}

export interface ChatMessage {
  id: string;
  from: 'me' | 'them' | 'unknown';
  text: string;
  time?: string;
  /** A shared video / image / other non-text message (text then describes it) */
  kind: 'text' | 'media' | 'other';
  link?: string;
}

export interface InboxResponse {
  conversations: Conversation[];
  warnings: string[];
  elapsedMs: number;
}

/** POST /api/inbox/cancel, /api/comments/cancel: how many reads the server stopped */
export interface InboxCancelResponse {
  cancelled: number;
}

// ---------------------------------------------------------------- comments (the bubble beside a video)

export interface CommentsRequest {
  /** Which platform's video (TikTok only for now) */
  platform?: Platform;
  /** The video's id (FeedItem.id) and the handle of its author (the video page is /@author/video/id) */
  id: string;
  author: string;
  /** Where the previous answer stopped (CommentsResponse.cursor); 0 or absent = from the top */
  cursor?: number;
}

export interface VideoComment {
  id: string;
  text: string;
  user: { id?: string; uniqueId?: string; nickname?: string; avatar?: string };
  /** Unix seconds, when the source gives it; `when` is the page's own wording ("4d ago") otherwise */
  time?: number;
  when?: string;
  likes?: number;
  /** Replies under this comment: the count; POST /api/comments/replies fetches them */
  replies?: number;
  /** The video's author wrote it */
  byAuthor?: boolean;
}

export interface CommentsResponse {
  id: string;
  comments: VideoComment[];
  /** Pass back as CommentsRequest.cursor for the next ones */
  cursor: number;
  hasMore: boolean;
  /** The video's comment count as the source says */
  total?: number;
  /**
   * Where the comments came from: `guest` = asked without a browser as a signed-out visitor (the
   * usual way, about a second); the others are the signed-in browser's video page - its own
   * request, a request made from inside it, or its DOM.
   */
  how: 'guest' | 'page' | 'fetch' | 'dom';
  warnings: string[];
  elapsedMs: number;
}

/** POST /api/comments/replies: the replies under one comment (TikTok only) */
export interface CommentRepliesRequest {
  platform?: Platform;
  /** The video's id and the comment's (VideoComment.id) */
  id: string;
  commentId: string;
  /** Where the previous answer stopped (CommentRepliesResponse.cursor); 0 or absent = from the first reply */
  cursor?: number;
}

export interface CommentRepliesResponse {
  id: string;
  commentId: string;
  comments: VideoComment[];
  cursor: number;
  hasMore: boolean;
  /** How many replies the comment has, as the source says */
  total?: number;
  warnings: string[];
  elapsedMs: number;
}

export interface ConversationRequest {
  /** A conversation id from the inbox, or "@handle" to open (or start) the thread with that user */
  id: string;
}

export interface ConversationResponse {
  conversation: Conversation;
  messages: ChatMessage[];
  /** Whether the page offers a message box (false = TikTok does not allow messaging this user) */
  canSend: boolean;
  warnings: string[];
  elapsedMs: number;
}

export interface SendMessageRequest {
  id: string;
  text: string;
}

export interface SendMessageResponse extends ConversationResponse {
  /** Whether the sent text appeared in the thread */
  sent: boolean;
}

export interface ExploreCategory {
  id: number;
  label: string;
}

/** Category ids captured from TikTok's own Explore page requests on 2026-10-08. */
export const EXPLORE_CATEGORIES: ExploreCategory[] = [
  { id: 120, label: 'All' },
  { id: 118, label: 'Singing & Dancing' },
  { id: 119, label: 'Comedy' },
  { id: 104, label: 'Sports' },
  { id: 112, label: 'Anime & Comics' },
  { id: 100, label: 'Relationship' },
  { id: 107, label: 'Shows' },
  { id: 101, label: 'Lipsync' },
  { id: 110, label: 'Daily Life' },
  { id: 105, label: 'Beauty Care' },
  { id: 102, label: 'Games' },
  { id: 103, label: 'Society' },
  { id: 114, label: 'Outfit' },
  { id: 109, label: 'Cars' },
  { id: 115, label: 'Food' },
  { id: 111, label: 'Animals' },
  { id: 113, label: 'Family' },
  { id: 106, label: 'Drama' },
  { id: 108, label: 'Fitness & Health' },
  { id: 117, label: 'Education' },
  { id: 116, label: 'Technology' },
];

/**
 * YouTube guest "Explore" categories: each is a hashtag whose Shorts tab (youtube.com/hashtag/<tag>/shorts)
 * the server lists with yt-dlp - vertical videos, no sign-in, about 30 per page (measured 2026-10-12).
 * id 0 = All rotates through the others.
 */
export interface YouTubeCategory {
  id: number;
  label: string;
  /** Hashtag without the # */
  tag: string;
}
export const YOUTUBE_CATEGORIES: YouTubeCategory[] = [
  { id: 0, label: 'All', tag: 'shorts' },
  { id: 1, label: 'Funny', tag: 'funny' },
  { id: 2, label: 'Music', tag: 'music' },
  { id: 3, label: 'Dance', tag: 'dance' },
  { id: 4, label: 'Gaming', tag: 'gaming' },
  { id: 5, label: 'Sports', tag: 'sports' },
  { id: 6, label: 'Cats', tag: 'cats' },
  { id: 7, label: 'Dogs', tag: 'dogs' },
  { id: 8, label: 'Food', tag: 'food' },
  { id: 9, label: 'Cars', tag: 'cars' },
  { id: 10, label: 'Travel', tag: 'travel' },
  { id: 11, label: 'Fitness', tag: 'fitness' },
  { id: 12, label: 'Science', tag: 'science' },
  { id: 13, label: 'DIY', tag: 'diy' },
  { id: 14, label: 'Nature', tag: 'nature' },
  { id: 15, label: 'Anime', tag: 'anime' },
  { id: 16, label: 'Football', tag: 'football' },
  { id: 17, label: 'Basketball', tag: 'basketball' },
  { id: 18, label: 'Cooking', tag: 'cooking' },
  { id: 19, label: 'Tech', tag: 'tech' },
];

/**
 * Instagram "Reels" tab (the platform needs a sign-in): Instagram has no global feed to list, so each
 * category is a list of big public accounts whose latest Reels the server rotates through (accounts
 * verified 2026-10-13 to list 8+ Reels). id 0 = All rotates through every category.
 */
export interface InstagramCategory {
  id: number;
  label: string;
  /** @handles without the @ */
  accounts: string[];
}
export const INSTAGRAM_CATEGORIES: InstagramCategory[] = [
  { id: 0, label: 'All', accounts: [] },
  { id: 1, label: 'Funny', accounts: ['9gag', 'ladbible', 'unilad', 'memezar', 'funnyordie', 'barstoolsports', 'comedycentral', 'jimmyfallon'] },
  { id: 2, label: 'Animals', accounts: ['thedodo', 'animalplanet', 'dogsofinstagram', 'catsofinstagram', 'sandiegozoo', 'montereybayaquarium', 'itsdougthepug'] },
  { id: 3, label: 'Sports', accounts: ['espn', 'nba', 'bleacherreport', '433', 'sportscenter', 'nfl', 'championsleague', 'fifaworldcup', 'ufc', 'wwe'] },
  { id: 4, label: 'Music', accounts: ['spotify', 'billboard', 'applemusic', 'mtv', 'rollingstone', 'genius', 'vevo', 'taylorswift', 'arianagrande', 'billieeilish'] },
  { id: 5, label: 'Food', accounts: ['buzzfeedtasty', 'foodnetwork', 'gordongram', 'bonappetitmag', 'delish', 'nytcooking', 'jamieoliver', 'thefeedfeed'] },
  { id: 6, label: 'Travel', accounts: ['beautifuldestinations', 'lonelyplanet', 'natgeotravel', 'travelandleisure', 'airbnb', 'cntraveler', 'earthpix', 'roamtheplanet', 'passionpassport'] },
  { id: 7, label: 'Science', accounts: ['nasa', 'sciencechannel', 'iflscience', 'nasahubble', 'spacex', 'natgeo', 'discovery', 'smithsonian'] },
  { id: 8, label: 'Tech', accounts: ['verge', 'mkbhd', 'wired', 'techcrunch', 'apple', 'samsung', 'google', 'microsoft', 'engadget'] },
  { id: 9, label: 'Gaming', accounts: ['playstation', 'xbox', 'gamespot', 'fortnite', 'minecraft', 'leagueoflegends', 'pokemon', 'twitch'] },
  { id: 10, label: 'Cars', accounts: ['topgear', 'ferrari', 'porsche', 'lamborghini'] },
];

/**
 * Facebook "Reels" tab: like Instagram's, a rotation over big public Pages - but Facebook shows a
 * signed-out visitor a Page's Reels tab (`facebook.com/<page>/reels/`, its latest 10 reels with
 * their MP4 URLs in the page's own JSON), so no sign-in is needed for it. Pages verified 2026-10-15
 * to list 10 reels to a guest. id 0 = All rotates through every category.
 */
export interface FacebookCategory {
  id: number;
  label: string;
  /** Page slugs (facebook.com/<slug>) */
  pages: string[];
}
export const FACEBOOK_CATEGORIES: FacebookCategory[] = [
  { id: 0, label: 'All', pages: [] },
  { id: 1, label: 'Funny', pages: ['9gag', 'LADbible', 'uniladmag', 'barstoolsports', 'ComedyCentral', 'JimmyFallon', 'FallonTonight', 'teamcoco', 'thelatelateshow', 'colbertlateshow', 'BuzzFeed', 'viralhog', 'DudePerfect', 'mrbeast', 'insider'] },
  { id: 2, label: 'Animals', pages: ['AnimalPlanet', 'thedodosite', 'bbcearth', 'sharkweek', 'natgeo', 'NatGeoTV'] },
  { id: 3, label: 'Sports', pages: ['ESPN', 'nba', 'bleacherreport', 'NFL', 'nflnetwork', 'ChampionsLeague', 'fifaworldcup', 'premierleague', 'foxsports', 'CBSSports', 'SkySports', 'mlb', 'NHL', 'PGATour', 'NASCAR', 'wwe', 'olympics', 'MotoGP'] },
  { id: 4, label: 'Music', pages: ['Spotify', 'Billboard', 'MTV', 'RollingStone', 'TaylorSwift', 'arianagrande', 'billieeilish', 'shakira', 'eminem', 'rihanna', 'theweeknd', 'JustinBieber', 'katyperry', 'ladygaga'] },
  { id: 5, label: 'Food', pages: ['buzzfeedtasty', 'FoodNetwork', 'gordonramsay', 'delish', 'nytcooking', 'jamieoliver', 'FirstWeFeast', 'Starbucks', 'OREO'] },
  { id: 6, label: 'Travel', pages: ['BeautifulDestinations', 'lonelyplanet', 'natgeotravel', 'airbnb', 'earthpix', 'PassionPassport', 'RedBull', 'gopro'] },
  { id: 7, label: 'Science', pages: ['NASAHubble', 'ScienceChannel', 'IFLScience', 'Discovery', 'Smithsonian'] },
  { id: 8, label: 'Tech', pages: ['verge', 'MKBHD', 'wired', 'techcrunch', 'Google', 'Microsoft', 'cnet'] },
  { id: 9, label: 'Gaming', pages: ['playstation', 'xbox', 'GameSpot', 'FortniteGame', 'minecraft', 'Pokemon', 'NintendoAmerica', 'ign', 'kotaku', 'polygon', 'Steam', 'epicgames', 'RiotGames', 'Blizzard', 'ubisoft'] },
  { id: 10, label: 'Cars', pages: ['topgear', 'Ferrari', 'porsche', 'Lamborghini', 'BMW', 'MercedesBenz', 'toyota', 'RedBullMotorsports', 'redbullracing', 'MercedesAMGF1', 'ScuderiaFerrari'] },
  { id: 11, label: 'Entertainment', pages: ['nickelodeon', 'Disney', 'DisneyPlus', 'Pixar', 'hbomax', 'PrimeVideo', 'Marvel', 'StarWars', 'GQ', 'Vogue', 'BBCOne', 'LEGO', 'adidas', 'PUMA'] },
];

export type SessionState = 'unsupported' | 'none' | 'login_pending' | 'logged_in' | 'error';

/** 'qr' = TikTok's QR login rendered by a headless page and shown in the feed page (works on servers
 *  without a display); 'window' = a visible browser window on the server machine (every platform);
 *  'cookies' = YouTube / Instagram / Facebook: the cookies of a browser that is signed in, pasted or uploaded (works everywhere);
 *  'code' = YouTube: Google's sign-in for TVs - the server shows a code (and the page a QR code of it) that the
 *  viewer approves on a phone or computer with the Google account (works everywhere, nothing to export). */
/** 'page' (Instagram): the site's own sign-in page, open in the server's browser and shown live in the app,
 *  which passes taps and typing on to it (SessionStatus.pageShot, POST /api/session/input). */
export type LoginMode = 'qr' | 'window' | 'cookies' | 'code' | 'page';

export interface SessionLoginRequest {
  /** Which platform to sign in to (default tiktok) */
  platform?: Platform;
  mode?: LoginMode;
  /** mode 'cookies': the text of a cookies.txt export (Netscape format), a cookie extension's JSON export, or a Cookie: header */
  cookies?: string;
}

/** Body of /api/session/logout and /api/session/cancel */
export interface SessionActionRequest {
  platform?: Platform;
}

/** Input forwarded to the server's sign-in page: while TikTok asks for an extra verification there, or
 *  (platform 'instagram') while Instagram's own sign-in page is shown in the app (LoginMode 'page').
 *  Coordinates are pixels of the `pageShot` image (see SessionStatus.pageShotSize). */
export type SessionInputRequest = SessionInputAction & {
  /** Whose sign-in page (default tiktok) */
  platform?: Platform;
};
export type SessionInputAction =
  | { type: 'click'; x: number; y: number }
  | { type: 'drag'; x: number; y: number; x2: number; y2: number }
  | { type: 'type'; text: string }
  | { type: 'key'; key: 'Enter' | 'Backspace' | 'Tab' | 'Escape' }
  /** Instagram's page: empties the field that has the focus */
  | { type: 'clear' }
  /** Instagram's page: scrolls it by `dy` pixels (down when positive) */
  | { type: 'scroll'; dy: number }
  /** Enter a verification code: the server puts it into TikTok's code field and submits */
  | { type: 'code'; code: string }
  /** Ask TikTok to e-mail the verification code again (the server presses "Resend"; once a minute) */
  | { type: 'resend' }
  | { type: 'shot' };

/** State of the server-side TikTok browser session (Node server only). */
/** One of the TikTok sign-ins kept on the server (several can be kept; one is active at a time). */
export interface TikTokAccount {
  /** "main" (the first one, in TIKTOK_PROFILE_DIR) or a generated id */
  id: string;
  main: boolean;
  active: boolean;
  /** What to call it: the user's label, else "Main account" / "Another account" */
  label: string;
  /** Who it was the last time it was seen signed in */
  username?: string;
  nickname?: string;
  avatar?: string;
  /** The active account only: whether it is signed in right now */
  signedIn?: boolean;
  /** A browser profile exists for it on the server (a sign-in that was saved; checked when it becomes active) */
  saved: boolean;
  via?: 'browser' | 'cookies';
  /**
   * "For You without the browser" (a test): whether this account may be switched to it (never the
   * main account - the server refuses), whether it is, and how its requests went since it was
   * first switched on (ms epochs).
   */
  directAllowed: boolean;
  direct: boolean;
  directStats?: { since: number; calls: number; ok: number; lastOk?: number; lastFailure?: { at: number; reason: string } };
}

/** GET /api/session/accounts, and the answer of POST /api/session/accounts */
export interface TikTokAccountsResponse {
  accounts: TikTokAccount[];
  active: string;
  session: SessionStatus;
  error?: string;
}

/** POST /api/session/accounts: add an empty account and make it active, switch to one, or remove one that is not active (never the main one) */
export interface TikTokAccountRequest {
  /** `direct`: switch the test "For You without the browser" on or off for `id` (`on`); refused for the main account */
  action: 'add' | 'switch' | 'remove' | 'direct';
  id?: string;
  label?: string;
  on?: boolean;
}

export interface SessionStatus {
  /** Which platform's sign-in this describes (absent = tiktok) */
  platform?: Platform;
  /** TikTok: which of the server's accounts this is ("main" or an id), and how many there are (GET /api/session/accounts lists them) */
  account?: string;
  accounts?: number;
  /** false on servers that cannot run a browser (IIS handler, hosted containers without Chrome) */
  supported: boolean;
  state: SessionState;
  username?: string;
  nickname?: string;
  avatar?: string;
  /** Executable the server uses (for display) */
  browser?: string;
  error?: string;
  /** Human-readable hint for the UI */
  message?: string;
  /** true while the server is still checking a saved browser profile (poll again in a moment) */
  probing?: boolean;
  /** TikTok: the saved sign-in could not be checked (no answer from TikTok or the browser). Unknown, NOT signed out:
   *  the server checks again by itself, and the device keeps what it knew about the account. */
  checkFailed?: boolean;
  /** While login_pending: which flow is running */
  loginMode?: LoginMode;
  /** While a code sign-in (YouTube) is pending: the code to approve, where (https://www.google.com/device;
   *  `codeUrl?user_code=<code>` opens it with the code filled in - that is what the QR code carries), and
   *  the ms epoch when the code runs out */
  code?: string;
  codeUrl?: string;
  codeExpiresAt?: number;
  /** YouTube, signed in: what the sign-in is - a code approved at Google, or browser cookies */
  via?: 'code' | 'cookies';
  /** While a QR login is pending: the current QR code as a data: URL (PNG), refreshed as TikTok rotates it */
  qr?: string;
  /** 'verify' = the phone confirmed but TikTok wants an extra identity verification inside the server's
   *  browser page (error 2135); `pageShot` then shows that page live and POST /api/session/input drives it. */
  qrState?: 'new' | 'scanned' | 'expired' | 'verify';
  /** ms epoch when TikTok retires the current QR (the server fetches a new one just before) */
  qrExpiresAt?: number;
  /** While a QR login shows no QR (or a verification is pending), and all through a 'page' sign-in:
   *  a screenshot (data: URL, JPEG) of the server's page */
  pageShot?: string;
  /** Pixel size of `pageShot` (= the page viewport), for mapping clicks */
  pageShotSize?: { w: number; h: number };
  /** LoginMode 'page': the field of the sign-in page that has the focus (typing goes there), with the
   *  name the page gives it ("Password"); absent while no field has it */
  pageFocus?: { kind: 'text' | 'password' | 'number'; label?: string; filled?: boolean };
  /** While qrState is 'verify': where TikTok's verification dialog stands.
   *  'choose' = it lists methods (the server picks Email by itself), 'sending' = method chosen, waiting for
   *  the code field, 'code' = a code field is shown: send it with {type:'code'}. */
  verifyStep?: 'choose' | 'sending' | 'code';
  /** Text of TikTok's verification dialog (what it asks for, masked address the code went to) */
  verifyText?: string;
  /** ms epoch when the server pressed "Send code" (the e-mailed code stays valid for hours; the attempt is
   *  held for 48 h, so the user can come back later - even after a page refresh - and enter it) */
  codeSentAt?: number;
  /** ms epoch until which the server keeps this verification (and TikTok's dialog) alive */
  verifyUntil?: number;
  /** Outcome of the last code the user entered ('checking' until TikTok answers) */
  verifyResult?: { state: 'checking' | 'accepted' | 'rejected' | 'unknown'; text?: string; at: number };
  /** Something the user should know about the current attempt (e.g. "started over: TikTok's QR session
   *  expired while waiting for the e-mail code; the verification is re-used") */
  notice?: string;
}

// ---------------------------------------------------------------- Video Downloader (download.html)

/** Where a pasted link points; only YouTube is served so far (the server says which are on). */
export type DownloadSource = 'youtube' | 'tiktok' | 'instagram' | 'facebook' | 'other';

export interface DownloadProbeRequest {
  url: string;
}

/** One thing the user can save: a video at a given quality (merged with the best audio), or the audio alone. */
export interface DownloadOption {
  id: string;
  kind: 'video' | 'audio';
  /** "1080p", "720p60", "Audio only" */
  label: string;
  /** "MP4 · H.264 + AAC", "M4A · AAC 128 kbps" */
  detail: string;
  width?: number;
  height?: number;
  fps?: number;
  vcodec?: string;
  acodec?: string;
  /** Container of the saved file */
  ext: string;
  /** Sum of the parts' sizes when yt-dlp knows them (an estimate when `sizeIsEstimate`) */
  sizeBytes?: number;
  sizeIsEstimate?: boolean;
  /** The option the page selects first */
  recommended?: boolean;
}

export interface DownloadProbeResponse {
  /** Handle for /api/download/start (the server keeps the lookup for a while) */
  probeId: string;
  source: DownloadSource;
  id: string;
  url: string;
  title?: string;
  author?: string;
  duration?: number;
  cover?: string;
  options: DownloadOption[];
  warnings: string[];
  elapsedMs: number;
}

export interface DownloadStartRequest {
  probeId: string;
  optionId: string;
}

export type DownloadJobState = 'queued' | 'downloading' | 'merging' | 'done' | 'error' | 'cancelled';

export interface DownloadProgress {
  /** 0-100 of the whole job when the total is known */
  percent?: number;
  downloadedBytes: number;
  totalBytes?: number;
  speedBps?: number;
  etaSec?: number;
  /** "video", "audio", "video + audio" — what is being fetched right now */
  part?: string;
}

export interface DownloadJob {
  jobId: string;
  state: DownloadJobState;
  source: DownloadSource;
  title?: string;
  option: DownloadOption;
  progress: DownloadProgress;
  /** Set when done: the name the browser saves the file as, its size, and where to fetch it */
  fileName?: string;
  sizeBytes?: number;
  fileUrl?: string;
  error?: string;
  /** How many jobs are ahead of this one while queued */
  queuePosition?: number;
  startedAt: number;
  elapsedMs: number;
}

// ---------------------------------------------------------------- Video Library (library.html)
// Links saved to one library that every browser of the site shares (the server keeps it); videos
// downloaded for in-app playback stay in the browser that downloaded them (IndexedDB).

export type LibrarySource = DownloadSource;

export interface LibraryCategory {
  id: string;
  name: string;
  createdAt: number;
}

export interface LibraryEntry {
  id: string;
  /** The link as it was pasted (scheme added) */
  url: string;
  /** One form per video (watch?v=ID, @user/video/ID, reel/CODE): duplicates are found by it */
  canonicalUrl: string;
  source: LibrarySource;
  /** The platform's own id of the video */
  sourceId?: string;
  title: string;
  /** The title was typed by the user: a later lookup must not replace it */
  titleEdited?: boolean;
  author?: string;
  duration?: number;
  width?: number;
  height?: number;
  /** Thumbnail cached on the server (/api/library/thumb/:id?v=…); absent = placeholder */
  thumb?: string;
  categoryIds: string[];
  addedAt: number;
  updatedAt: number;
  /** The metadata lookup: running, done, or failed (the entry stays, with an editable title) */
  meta: 'pending' | 'ok' | 'failed';
  metaError?: string;
  /** The source said the video is gone (private, removed): it cannot be downloaded again */
  unavailable?: { at: number; reason: string };
  /** A plain file link: the Content-Type the link answered with at the lookup (video/x-matroska, video/mp4...) */
  mediaType?: string;
  /** The video downloaded to the library on the server ("Download to library"): every device fetches it from there */
  file?: LibraryFile;
}

/**
 * A copy of the video stored on the server (LIBRARY_DIR/files/<id>.mp4). The server fetches the
 * link once (a direct file, or the best quality that plays everywhere for a platform video) and
 * turns anything that is not an MP4 the browsers decode (MKV, WebM, 10-bit H.264, AC-3 sound...)
 * into one with ffmpeg; browsers then download their in-app copy from /api/library/file/:id.
 */
export interface LibraryFile {
  state: 'queued' | 'downloading' | 'converting' | 'ready' | 'error';
  /** 0-100 while downloading / converting, when the total is known */
  percent?: number;
  /** What is happening right now, for the page ("Fetching 120 MB of 700 MB · 3.1 MB/s") */
  text?: string;
  error?: string;
  /** Set once ready */
  sizeBytes?: number;
  ext?: string;
  mime?: string;
  /** Codec families as the page's playability check names them: h264 / h265 / vp9 / av1, aac */
  vcodec?: string;
  acodec?: string;
  /** What the server did to the file: "kept as it was", "remuxed from MKV, sound re-encoded to AAC (was AC-3)" */
  note?: string;
  /** The original file's name (the link's last segment, or the server's Content-Disposition) */
  originalName?: string;
  /** Platform videos: the quality that was fetched ("1080p") */
  label?: string;
  startedAt: number;
  finishedAt?: number;
  /** Imports restarted after a server restart (given up after a couple) */
  attempts: number;
}

export interface LibraryState {
  /** Grows with every change; GET /api/library?rev=N answers { rev, unchanged: true } when nothing changed */
  rev: number;
  entries: LibraryEntry[];
  categories: LibraryCategory[];
}

export interface LibrarySaveRequest {
  url: string;
  categoryIds?: string[];
  /**
   * What the sender already knows about the video (the feed saving the video in view): shown at
   * once and kept when the server's own lookup fails; the lookup's answer wins otherwise.
   */
  hint?: LibrarySaveHint;
}

export interface LibrarySaveHint {
  title?: string;
  author?: string;
  duration?: number;
  width?: number;
  height?: number;
  /** A cover URL the server copies to its thumbnails (platform cover URLs expire within days) */
  cover?: string;
}

export interface LibrarySaveResponse {
  entry: LibraryEntry;
  /** The link was already in the library: `entry` is the existing one */
  duplicate: boolean;
  /** POST /api/library/import: the server started fetching the video (false = a copy is already there) */
  importStarted?: boolean;
  state: LibraryState;
}

export interface LibraryEntryPatch {
  title?: string;
  categoryIds?: string[];
}

export interface LibraryCategoryRequest {
  name: string;
}

/**
 * One quality a browser can get right now. 'job' = a server-side download (YouTube: picture and
 * sound are separate files, merged with ffmpeg) fetched from /api/download/jobs/:id/file when done;
 * 'stream' = a ready MP4 the browser fetches itself (cookie-free CDN URL and/or the same-origin proxy).
 */
export interface LibraryOption extends DownloadOption {
  via: 'job' | 'stream';
  directUrl?: string;
  proxyUrl?: string;
}

export interface LibraryOptionsResponse {
  entryId: string;
  /** For 'job' options: the lookup handle for /api/download/start (valid for a while) */
  probeId?: string;
  options: LibraryOption[];
  warnings: string[];
  elapsedMs: number;
}

// ---------------------------------------------------------------- Live TV (livetv.html)
// Providers (M3U playlists, Xtream Codes accounts) are kept on the server for every browser of
// the site, their credentials encrypted at rest; channels are listed from the server's cached
// copy of each playlist; streams reach the browser through the server, never with the provider's
// credentials in them.

export type LiveTvProviderKind = 'm3u' | 'xtream';

export interface LiveTvProvider {
  id: string;
  kind: LiveTvProviderKind;
  name: string;
  enabled: boolean;
  /** The built-in preset this provider was added from, if any */
  preset?: string;
  /** M3U: the playlist URL (the owner's own setting, shown in the edit form) */
  url?: string;
  /** Xtream: the panel's address and the account name; the password never leaves the server */
  server?: string;
  username?: string;
  hasPassword?: boolean;
  /** An XMLTV guide URL given explicitly (optional) */
  epgUrl?: string;
  /** Where the guide comes from: the explicit URL, the playlist's own header, the panel's xmltv.php, or nowhere */
  epgSource: 'url' | 'playlist' | 'panel' | 'none';
  createdAt: number;
  updatedAt: number;
  /** The last channel list refresh */
  refresh: { state: 'never' | 'running' | 'ok' | 'error'; at?: number; error?: string; channels: number; groups: number; ms?: number };
  /** The guide: when it was last loaded, how many of this provider's channels have programmes */
  epg: { state: 'none' | 'running' | 'ok' | 'error'; at?: number; error?: string; channels: number; programmes: number };
  /** Xtream: what the panel said about the account at the last refresh / test */
  account?: LiveTvAccount;
}

export interface LiveTvAccount {
  status?: string;
  expiresAt?: number;
  maxConnections?: number;
  activeConnections?: number;
}

/** POST /api/livetv/providers (add) and POST /api/livetv/providers/:id (edit: only the fields sent change; an empty password keeps the saved one) */
export interface LiveTvProviderInput {
  kind?: LiveTvProviderKind;
  name?: string;
  url?: string;
  server?: string;
  username?: string;
  password?: string;
  epgUrl?: string;
  enabled?: boolean;
  preset?: string;
}

/** One stream of a channel: the same channel comes from several lists, or at several qualities */
export interface LiveTvSource {
  /** "<providerId>:<channelId>": what tuning refers to */
  key: string;
  providerId: string;
  /** The list's own name for it ("CNN HD") */
  name: string;
  /** "1080p" / "720p" when the list says */
  quality?: string;
  drm?: boolean;
}

export interface LiveTvChannel {
  /** "<providerId>:<channelId>" of the first source: what favorites, the guide and tuning refer to */
  key: string;
  providerId: string;
  name: string;
  /**
   * Every stream this tile stands for, the first one first: the same channel listed by several
   * providers (the iptv-org country and category lists overlap) or at several qualities ("CNN",
   * "CNN HD"). The player tries the next when one fails. One entry when nothing merged.
   */
  sources: LiveTvSource[];
  /**
   * Every key that refers to this channel: the sources' keys and the same stream listed again by
   * another provider. Favorites, hidden and "did not play" match any of them.
   */
  keys: string[];
  /** The first group / category the provider names ("News", "Sports", a country...) */
  group: string;
  /**
   * Every group the channel is in: iptv-org lists write a channel's categories as one
   * semicolon-joined group-title ("Animation;Kids"); the browser filters by any of them.
   */
  groups: string[];
  logo?: string;
  /** Guide id (tvg-id / epg_channel_id) */
  epgId?: string;
  /** Channel number (tvg-chno / the panel's num) */
  number?: number;
  /** The playlist names DRM license keys for this channel: it cannot play here */
  drm?: boolean;
}

export interface LiveTvState {
  /** Grows with every change to the providers or preferences; GET /api/livetv?rev=N answers { rev, unchanged: true } */
  rev: number;
  /** Grows when any provider's channel list changes (GET /api/livetv/channels?rev=N) */
  channelsRev: number;
  providers: LiveTvProvider[];
  prefs: LiveTvPrefs;
  /** ffmpeg is there: raw MPEG-TS streams are remuxed into HLS for the browser */
  remux: boolean;
}

export interface LiveTvChannelsResponse {
  channelsRev: number;
  channels: LiveTvChannel[];
}

/** A change to the preferences (POST /api/livetv/prefs); the whole preferences come back */
export interface LiveTvPrefsPatch {
  favorite?: { key: string; on: boolean };
  hidden?: { key: string; on: boolean };
  /** Every hidden channel shown again */
  unhideAll?: boolean;
  lastKey?: string | null;
}

/** One try of a stream: when, did it open, and (when it did) the milliseconds from the tap to the first picture */
export interface LiveTvTry {
  at: number;
  ok: boolean;
  ms?: number;
}

/**
 * The video codec of a stream, once known: from the HLS variant's CODECS, the recording's init
 * segment, or the page's decoder. Not every browser decodes every one (H.265 needs hardware
 * support in Chrome; the car's browser has none): the tile says, the player skips what it cannot.
 */
export type LiveTvCodec = 'h264' | 'hevc' | 'av1' | 'vp9' | 'mpeg2' | 'mpeg4' | 'other';
export const LIVETV_CODECS: LiveTvCodec[] = ['h264', 'hevc', 'av1', 'vp9', 'mpeg2', 'mpeg4', 'other'];
export const LIVETV_CODEC_LABEL: Record<LiveTvCodec, string> = { h264: 'H.264', hevc: 'H.265 (HEVC)', av1: 'AV1', vp9: 'VP9', mpeg2: 'MPEG-2', mpeg4: 'MPEG-4', other: 'unknown codec' };

/** What the tries say about a stream (shared/livetvHealth.ts): the dot on the tile */
export type LiveTvRating = 'good' | 'weak' | 'bad' | 'none';

/** The page saying how a stream went: the first picture (with the time it took) or a stream that failed after it opened */
export interface LiveTvHealthReport {
  key: string;
  ok: boolean;
  ms?: number;
  /** The stream's video codec as the page's demuxer saw it (kept on the server for every device's tiles) */
  codec?: LiveTvCodec;
}

export interface LiveTvPrefs {
  favorites: string[];
  /** Channels hidden from the browser (dead, unwanted): shared by every device, undone in Settings */
  hidden: string[];
  /** Channel key -> when its last tune failed (cleared by a tune that works): ranked last in the All view */
  broken: Record<string, number>;
  /** Stream key -> its last tries, oldest first (shared/livetvHealth.ts rates them) */
  health: Record<string, LiveTvTry[]>;
  /** Stream key -> its video codec, once any tune or device found out (the tile's badge; missing on an older server) */
  codecs?: Record<string, LiveTvCodec>;
  lastKey?: string;
  lastAt?: number;
}

/** A community playlist offered in Settings; added like any M3U provider */
export interface LiveTvPreset {
  id: string;
  /** "IPTV-org", "Free-TV": the picker groups presets by their source */
  source: string;
  name: string;
  description: string;
  url: string;
  epgUrl?: string;
  /** Roughly how many channels the list had when it was last checked */
  approxChannels?: number;
}

export interface LiveTvTestRequest extends LiveTvProviderInput {
  /** Test a saved provider (its saved password is used when none is typed) */
  id?: string;
}

export interface LiveTvTestResponse {
  ok: boolean;
  message: string;
  channels?: number;
  groups?: number;
  account?: LiveTvAccount;
  /** The guide source the provider names (none for a plain playlist without one) */
  epgSource?: LiveTvProvider['epgSource'];
  elapsedMs: number;
}

export interface LiveTvTuneRequest {
  key: string;
  /** This player's id (random per page load): its recorder stops when it leaves (POST /api/livetv/leave) */
  viewer?: string;
  /** The tallest picture this device wants (720 on the car: less decoding, less data); the HLS variant is picked under it */
  maxHeight?: number;
  /**
   * The video codecs this browser decodes (VideoDecoder.isConfigSupported). The server picks an
   * HLS variant among them when it can, and answers "unsupported" at once for a stream it knows
   * to be in another codec, so the player moves on to the channel's next stream without a try.
   */
  codecs?: LiveTvCodec[];
}
export interface LiveTvLeaveRequest {
  key: string;
  viewer: string;
}
/** What a channel's recording reaches back to (GET /api/livetv/live/:key/window): seconds of the recording */
export interface LiveTvWindow {
  start: number;
  end: number;
  /** where a fresh viewer starts (a few segments before the end): what "live" means for the badge */
  edge: number;
  segments: number;
}

/**
 * Where opening a channel stands (GET /api/livetv/tune/status?key=): the player polls it while
 * its tune request runs, so the overlay says what the server is doing instead of just spinning.
 */
export interface LiveTvTuneStatus {
  /**
   * idle: no tune of this channel runs on the server; probing: the provider's URL is being opened;
   * checking: the picked quality is being opened; starting: the recorder is being launched;
   * recording: ffmpeg runs, the first segments are awaited
   */
  phase: 'idle' | 'probing' | 'checking' | 'starting' | 'recording';
  /** ms since the tune started */
  sinceMs?: number;
  /** segments the recorder has written so far (two are needed before playback starts) */
  segments?: number;
  /** ffmpeg's last line, when it said something (a warning explains a slow start) */
  note?: string;
  /** the server's one-minute load per CPU: above ~1.5 it is busy and everything takes longer */
  load: number;
}

export type LiveTvStreamKind = 'hls' | 'remux' | 'progressive';

/**
 * What the server found when it opened the channel's stream: a playable same-origin URL (HLS, a
 * remuxed HLS copy of a raw MPEG-TS stream, or a progressive file), an unavailable stream (the
 * provider answered with an error, nothing, or too slowly), or a format the browser cannot play here.
 */
export interface LiveTvTuneResponse {
  key: string;
  state: 'ok' | 'unavailable' | 'unsupported';
  kind?: LiveTvStreamKind;
  playUrl?: string;
  /** Technical detail (status, content type), for the player's message and the log */
  detail?: string;
  message?: string;
  /**
   * The stream is recorded on the server and `playUrl` is the recording as one live MP4
   * (`?from=live` or `?from=<seconds of the recording>`; `…/window` says what it reaches back to):
   * pause and rewind within `windowSec`
   */
  dvr?: boolean;
  windowSec?: number;
  /** The stream's video codec when the server knows it (the variant's CODECS, the recording's init segment, an earlier play) */
  codec?: LiveTvCodec;
  elapsedMs: number;
}

export interface LiveTvProgramme {
  /** ms since the epoch */
  start: number;
  stop: number;
  title: string;
  desc?: string;
  category?: string;
}

/** GET /api/livetv/guide?keys=a,b,c: what is on now and next on those channels */
export interface LiveTvGuideNowResponse {
  now: Record<string, { now?: LiveTvProgramme; next?: LiveTvProgramme }>;
  /** A guide is still being loaded for one of the providers asked about: ask again in a moment */
  loading: boolean;
}

/** GET /api/livetv/guide/:key: the channel's programmes around now */
export interface LiveTvChannelGuideResponse {
  key: string;
  programmes: LiveTvProgramme[];
  loading: boolean;
  /** Why there is nothing: the provider has no guide, the channel is not in it... */
  note?: string;
}
