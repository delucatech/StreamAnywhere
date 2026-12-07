/**
 * Kids mode (kids.html, parent.html): what the parent's rules, a video's verdict and the kids pages'
 * API look like. YouTube only. The server decides what a child may see (server/src/kids.ts); a
 * device signed in with the kids password can reach nothing but the /api/kids/ routes.
 */
import type { ResolveResponse } from './types';

/**
 * approved: only videos of the approved channels (and single videos the parent approved).
 * screened: those, plus videos found by the parent's search words, once the AI has screened them.
 */
export type KidsMode = 'approved' | 'screened';

/** A YouTube channel on a list. `id` (UC…) or `handle` identifies it; the name is for people only. */
export interface KidsChannel {
  id?: string;
  /** Without the "@" */
  handle?: string;
  name: string;
  avatar?: string;
  addedAt: number;
  /** 'kids': blocked with the kids screen's own "Block channel" (the Parental controls say so) */
  from?: 'kids';
}

export interface KidsRules {
  mode: KidsMode;
  /** Videos of these channels are shown without an AI check ("we know these are fine") */
  approvedChannels: KidsChannel[];
  /** Videos of these channels are never shown */
  blockedChannels: KidsChannel[];
  /** A video whose title, description, tags or channel name contains one of these is never shown (whole words, any case) */
  blockedWords: string[];
  /** What the child should not see, in the parent's own sentences: the AI screens against these */
  topics: string[];
  /** Search words whose results are screened and offered (mode "screened") */
  searches: string[];
  /** Also block what is plainly not for children (sexual content, graphic violence, drugs, heavy swearing), whatever the topics say */
  baseline: boolean;
  /** The child's age, for the AI's judgment; undefined = not given */
  childAge?: number;
  /** Longest video offered, in minutes; undefined = any length */
  maxMinutes?: number;
  /** The child may search; only screened, allowed results are shown */
  allowSearch: boolean;
  /**
   * Everything that is in YouTube Kids is allowed without a check: its home screen becomes rows on
   * the kids screen and the child's search asks YouTube Kids (blocked channels and words still apply)
   */
  youtubeKids: boolean;
  /**
   * A channel whose last TRUST_AFTER screened videos were all clean is trusted: from then on only one
   * in TRUST_SAMPLE of its new videos is screened. One flagged video ends the trust.
   */
  earnTrust: boolean;
}

/** A part of a video the player jumps over, in seconds from the start. */
export interface KidsSkip {
  start: number;
  end: number;
  reason: string;
}

/**
 * Who decided: the parent (a single video), the channel whitelist, a blocked channel or word (rule),
 * the AI, a channel's earned trust, or YouTube Kids' own catalog (the "everything in YouTube Kids" switch).
 */
export type KidsDecider = 'parent' | 'whitelist' | 'rule' | 'ai' | 'trust' | 'youtubekids';

export interface KidsVerdict {
  /** The YouTube video id */
  id: string;
  verdict: 'allow' | 'block';
  /** Parts to jump over (verdict allow) */
  skips?: KidsSkip[];
  /** Why, in a sentence the parent reads in the review list */
  reason: string;
  by: KidsDecider;
  /** Epoch ms */
  at: number;
  /** What the AI looked at: the captions, or the video itself (picture and sound) */
  method?: 'captions' | 'video';
  model?: string;
}

/** A video as the kids pages and the parent's lists show it. */
export interface KidsVideo {
  id: string;
  title: string;
  channel?: string;
  channelId?: string;
  handle?: string;
  cover?: string;
  /** Seconds */
  duration?: number;
}

export interface KidsRow {
  title: string;
  items: KidsVideo[];
}

/** GET /api/kids/home */
export interface KidsHomeResponse {
  rows: KidsRow[];
  /** Videos found but not shown yet: waiting for the AI */
  waiting: number;
  /** Lists still being read (a channel's videos, a search) */
  loading: number;
  /** Shown instead of the rows when there is nothing to show, e.g. "No channels approved yet" */
  notice?: string;
  allowSearch: boolean;
}

/** POST /api/kids/play {id}: the files of an allowed video, and the parts to jump over. */
export interface KidsPlayResponse extends ResolveResponse {
  skips: KidsSkip[];
}

/** POST /api/kids/watched */
/** POST /api/kids/block-channel {id}: the channel of that video is never shown again (a parent can undo it). */
export interface KidsBlockChannelRequest {
  /** A video of the channel, as the kids screen shows it */
  id: string;
}
export interface KidsBlockChannelResponse {
  ok: true;
  /** The channel's name, for the line that confirms it */
  channel: string;
}

export interface KidsWatchedRequest {
  id: string;
  /** Seconds watched so far */
  seconds: number;
}

/** GET /api/kids/me: who this device is signed in as. */
export interface KidsMeResponse {
  role: 'kid' | 'parent';
}

// ---------------------------------------------------------------- the parent's side

/** A verdict with its video, for the parent's lists. */
export interface KidsReviewEntry extends KidsVerdict {
  video: KidsVideo;
}

export interface KidsHistoryEntry {
  video: KidsVideo;
  /** Epoch ms of the last time it was played */
  at: number;
  /** Seconds watched, the longest of its plays */
  seconds: number;
  plays: number;
}

/** A channel's screening record (earned trust). */
export interface KidsChannelRecord {
  key: string;
  name: string;
  id?: string;
  handle?: string;
  /** Clean AI verdicts in a row */
  clean: number;
  flagged: number;
  trusted: boolean;
}

export interface KidsAiStatus {
  /** GEMINI_API_KEY is set on the server */
  configured: boolean;
  /** The models tried, in order */
  models: string[];
  /** The model that answered last */
  model?: string;
  /** Since midnight Pacific (when Google's daily limits start over) */
  requestsToday: number;
  /** Minutes of video the AI watched today (the free tier allows 8 hours a day) */
  videoMinutesToday: number;
  videoMinutesLimit: number;
  /** Videos waiting to be screened */
  waiting: number;
  /** A screening request is running now */
  running: boolean;
  /** Set while Google's limit has been reached: epoch ms at which screening goes on */
  pausedUntil?: number;
  pauseReason?: string;
  lastError?: string;
}

/** GET /api/parent/kids */
export interface KidsParentState {
  rules: KidsRules;
  /** A kids password has been set (the kids sign-in works) */
  passwordSet: boolean;
  /** The site has a password at all; without one there is no kids sign-in */
  sitePassword: boolean;
  ai: KidsAiStatus;
  /** Lists still being read (a channel's videos, a search): their videos are not in the lists below yet */
  loading: number;
  /** Blocked videos and videos with skipped parts, newest first */
  review: KidsReviewEntry[];
  /** Found but not screened yet (in line for the AI) */
  waiting: KidsVideo[];
  /** Videos the AI could not screen: hidden until a parent approves them or asks the AI again */
  failed: { video: KidsVideo; error: string; at: number }[];
  history: KidsHistoryEntry[];
  channels: KidsChannelRecord[];
  /** How many verdicts are kept, by who decided */
  counts: Record<string, number>;
}

/** POST /api/parent/kids/rules: the fields to change. */
export type KidsRulesPatch = Partial<Pick<KidsRules, 'mode' | 'blockedWords' | 'topics' | 'searches' | 'baseline' | 'childAge' | 'maxMinutes' | 'allowSearch' | 'earnTrust' | 'youtubeKids'>>;

/** POST /api/parent/kids/channel */
export interface KidsChannelRequest {
  action: 'approve' | 'block' | 'remove';
  /** "@handle", a channel address, or a video address / id (its channel is meant) */
  ref?: string;
  /** Or the channel itself, as a list or a video names it */
  channel?: { id?: string; handle?: string; name?: string };
}

/** POST /api/parent/kids/video */
export interface KidsVideoRequest {
  /** approve / block: the parent's own decision; clear: forget the decision; screen: ask the AI now */
  action: 'approve' | 'block' | 'clear' | 'screen';
  /** A video address or id */
  ref: string;
}

export interface KidsVideoResponse {
  video: KidsVideo;
  verdict?: KidsVerdict;
  /** Why there is no verdict (the AI is not configured, Google's limit, …) */
  note?: string;
}

/** A channel counts as trusted after this many clean AI verdicts in a row */
export const TRUST_AFTER = 10;
/** …and then one in this many of its new videos is still screened */
export const TRUST_SAMPLE = 5;

export const DEFAULT_KIDS_RULES: KidsRules = {
  mode: 'approved',
  approvedChannels: [],
  blockedChannels: [],
  blockedWords: [],
  topics: [],
  searches: [],
  baseline: true,
  allowSearch: false,
  earnTrust: true,
  youtubeKids: false,
};
