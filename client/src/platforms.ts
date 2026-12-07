/**
 * The platforms the launcher (home.html) offers and the feed page (feed.html?platform=…) plays.
 * Adding a platform = one entry here (plus its server adapter).
 *
 * The icons are original drawings that evoke each service; they are not the official logos.
 */
import { EXPLORE_CATEGORIES, FACEBOOK_CATEGORIES, INSTAGRAM_CATEGORIES, YOUTUBE_CATEGORIES, platformOf, type Platform } from '../../shared/types';

export interface PlatformCategory {
  id: number;
  label: string;
}

export interface PlatformDef {
  id: Platform;
  name: string;
  /** Label under the launcher icon */
  short: string;
  /** Feed page for this platform */
  url: string;
  /** Brand-ish colours for the icon tile and the feed's accent */
  accent: string;
  accent2: string;
  tile: string;
  /** Inline SVG (24x24 viewBox) drawn in white on the tile */
  icon: string;
  /** Explore categories (chips above the feed) and the id that means "All" */
  categories: PlatformCategory[];
  defaultCategory: number;
  tabs: { explore: string; foryou: string };
  /** Whether accounts can be messaged and comments read (TikTok only) */
  social: boolean;
  /** Whether the signed-in account can follow accounts: the "+" on a video's avatar, the Follow button of the account panel (TikTok, Instagram) */
  follow: boolean;
  /** How the sign-in panel's main button works: TikTok's QR code, or pasted/uploaded cookies (YouTube, Instagram) */
  signIn: 'qr' | 'cookies';
  /** The platform also signs in with a code approved on a phone or computer (YouTube: Google's sign-in for TVs);
   *  it is then the panel's main button and the cookie form moves behind "Use browser cookies instead" */
  codeSignIn?: boolean;
  /** The platform signs in on its own sign-in page, open in the server's browser and shown live in the app
   *  (Instagram, which has no QR code or approval code); it is then the panel's main button and the cookie
   *  form moves behind "Use browser cookies instead" */
  pageSignIn?: boolean;
  /** A QR platform that also takes the cookies of a signed-in browser, behind "Use browser cookies instead" (TikTok: for an account that cannot scan) */
  cookieAlso?: boolean;
  /** The server keeps several sign-ins for this platform and switches between them (TikTok) */
  accounts?: boolean;
  /** What the sign-in panel says before a sign-in */
  signInHint: string;
  /** The platform serves nobody who is signed out (Instagram): the feed waits for a sign-in */
  loginRequired: boolean;
  /** Cookie sign-in: the site whose cookies are exported, whose sign-in page the server window opens, and the placeholder of the search box */
  cookieSite: string;
  signInWindowOwner: string;
  searchPlaceholder: string;
}

export const PLATFORMS: PlatformDef[] = [
  {
    id: 'tiktok',
    name: 'TikTok',
    short: 'TikTok',
    url: 'feed.html?platform=tiktok',
    accent: '#fe2c55',
    accent2: '#25f4ee',
    tile: 'linear-gradient(145deg, #1b1b22 0%, #000 100%)',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#25f4ee" d="M12.9 3h2.6c.2 1.8 1.4 3.3 3.1 3.8v2.6c-1.2 0-2.3-.4-3.2-1v6.4a5 5 0 1 1-5-5v2.7a2.3 2.3 0 1 0 2.5 2.3V3z" transform="translate(-0.9 0.9)"/><path fill="#fe2c55" d="M12.9 3h2.6c.2 1.8 1.4 3.3 3.1 3.8v2.6c-1.2 0-2.3-.4-3.2-1v6.4a5 5 0 1 1-5-5v2.7a2.3 2.3 0 1 0 2.5 2.3V3z" transform="translate(0.9 -0.9)"/><path fill="#fff" d="M12.9 3h2.6c.2 1.8 1.4 3.3 3.1 3.8v2.6c-1.2 0-2.3-.4-3.2-1v6.4a5 5 0 1 1-5-5v2.7a2.3 2.3 0 1 0 2.5 2.3V3z"/></svg>',
    categories: EXPLORE_CATEGORIES,
    defaultCategory: 120,
    tabs: { explore: 'Explore', foryou: 'For You' },
    social: true,
    follow: true,
    signIn: 'qr',
    cookieAlso: true,
    accounts: true,
    signInHint: '"Sign in with QR code" shows TikTok\'s login QR here; scan it with the TikTok app on your phone. An account that lives in a desktop browser only can be signed in with that browser\'s cookies instead.',
    loginRequired: false,
    cookieSite: 'tiktok.com',
    signInWindowOwner: 'TikTok',
    searchPlaceholder: 'Search videos and accounts',
  },
  {
    id: 'youtube',
    name: 'YouTube',
    short: 'YouTube',
    url: 'feed.html?platform=youtube',
    accent: '#ff0033',
    accent2: '#ffffff',
    tile: 'linear-gradient(145deg, #ff3b3b 0%, #c4001d 100%)',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5.5" width="19" height="13" rx="4.2" fill="#fff"/><path d="M10 9v6l5.2-3z" fill="#c4001d"/></svg>',
    categories: YOUTUBE_CATEGORIES,
    defaultCategory: 0,
    tabs: { explore: 'Shorts', foryou: 'For You' },
    social: false,
    follow: false,
    signIn: 'cookies',
    codeSignIn: true,
    signInHint: '"Sign in with a code" shows a code and a QR code here: scan it with your phone (or open google.com/device on any device), choose your YouTube account and press Allow.',
    loginRequired: false,
    cookieSite: 'youtube.com',
    signInWindowOwner: 'Google',
    searchPlaceholder: 'Search YouTube',
  },
  {
    id: 'instagram',
    name: 'Instagram',
    short: 'Instagram',
    url: 'feed.html?platform=instagram',
    accent: '#e1306c',
    accent2: '#fcaf45',
    tile: 'linear-gradient(45deg, #fdc468 0%, #fa7e1e 22%, #d62976 50%, #962fbf 78%, #4f5bd5 100%)',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.6" y="3.6" width="16.8" height="16.8" rx="5.2" fill="none" stroke="#fff" stroke-width="1.9"/><circle cx="12" cy="12" r="3.9" fill="none" stroke="#fff" stroke-width="1.9"/><circle cx="17.1" cy="6.9" r="1.15" fill="#fff"/></svg>',
    categories: INSTAGRAM_CATEGORIES,
    defaultCategory: 0,
    tabs: { explore: 'Reels', foryou: 'For You' },
    social: false,
    follow: true,
    signIn: 'cookies',
    pageSignIn: true,
    signInHint:
      'Instagram shows nothing to visitors who are signed out, so it needs a sign-in. "Sign in here" opens Instagram\'s own sign-in page in a browser on the server and shows it on this screen: you type your username and password into that page (Instagram has no QR code to scan). What you type is passed on to that page and is not kept or logged. The cookies of a browser that is already signed in work too.',
    loginRequired: true,
    cookieSite: 'instagram.com',
    signInWindowOwner: 'Instagram',
    searchPlaceholder: 'Search an @account or paste a link',
  },
  {
    id: 'facebook',
    name: 'Facebook',
    short: 'Facebook',
    url: 'feed.html?platform=facebook',
    accent: '#1877f2',
    accent2: '#9cc2ff',
    tile: 'linear-gradient(145deg, #4b8df8 0%, #0b57c9 100%)',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#fff" d="M13.6 21.5v-7.4h2.6l.4-3.1h-3V9.1c0-.9.3-1.6 1.6-1.6h1.6V4.7c-.3 0-1.3-.1-2.4-.1-2.4 0-3.9 1.4-3.9 4v2.4H7.8v3.1h2.7v7.4h3.1z"/></svg>',
    categories: FACEBOOK_CATEGORIES,
    defaultCategory: 0,
    tabs: { explore: 'Reels', foryou: 'For You' },
    social: false,
    follow: false,
    signIn: 'cookies',
    signInHint: 'Facebook shows the Reels of public Pages to everyone (the Reels tab); your own Reels feed needs your account: use the cookies of a browser that is signed in to Facebook (paste a cookies.txt export below, or choose the file). The server checks them with Facebook and keeps only the facebook.com ones.',
    loginRequired: false,
    cookieSite: 'facebook.com',
    signInWindowOwner: 'Facebook',
    searchPlaceholder: 'Enter a Page name (@page) or paste a reel link',
  },
];

export const platformById = (id: Platform): PlatformDef => PLATFORMS.find((p) => p.id === id) || PLATFORMS[0];

/** The platform the page was opened for: ?platform=… (the launcher sets it), default TikTok. */
export function currentPlatform(): PlatformDef {
  let v: string | null = null;
  try {
    v = new URLSearchParams(location.search).get('platform');
  } catch {
    /* ignore */
  }
  return platformById(platformOf(v));
}

const LAST_KEY = 'streamanywhere.lastApp';
/** The launcher's apps that are not platforms (home.ts) */
export type ToolApp = 'lab' | 'library' | 'mirror' | 'livetv' | 'kids';
export function rememberApp(id: Platform | ToolApp): void {
  try {
    localStorage.setItem(LAST_KEY, id);
  } catch {
    /* ignore */
  }
}
export function lastApp(): string | undefined {
  try {
    return localStorage.getItem(LAST_KEY) || undefined;
  } catch {
    return undefined;
  }
}
