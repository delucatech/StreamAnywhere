/**
 * Instagram sign-in: the cookies of a browser that is signed in to instagram.com, kept in a file and
 * loaded into the server's headless browser (instagram.ts) whenever it starts.
 *
 * Same shape as the YouTube sign-in (youtubeSession.ts): Instagram has no QR/TV-code login on the web
 * (checked again 2026-12-06: its web sign-in is the username and password form, nothing a phone can
 * scan or approve), so the sign-in is a browser's cookies in a file. Three ways to get them
 * (POST /api/session/login {platform:'instagram'}):
 *  - mode 'page': Instagram's own sign-in page in a headless browser on the server, shown live in the
 *    app (a picture of the page, refreshed with every status request). The app passes taps and typed
 *    text on to the page (POST /api/session/input {platform:'instagram'}), so the person signs in
 *    there themself - username, password, and whatever Instagram asks next (a security code, "was
 *    this you"). Nothing is scripted: the server never fills a field or presses a button by itself,
 *    and what is typed is passed to the page and neither kept nor logged. Once instagram.com holds a
 *    `sessionid` the page's cookies go to the file and that browser closes. Needs no computer and no
 *    cookie export, and the session is made by the browser identity and address that will use it.
 *  - mode 'cookies': the text of a cookies.txt (Netscape format; a cookie extension's JSON export and
 *    a raw `Cookie:` header are accepted too). Only instagram.com cookies are kept and `sessionid` must
 *    be among them. They are loaded into the headless browser and checked with Instagram at once
 *    (`/api/v1/accounts/edit/web_form_data/`), which also names the account.
 *  - mode 'window': a visible Chrome/Edge window on the server machine (a desktop, not a VM) on
 *    Instagram's login page with its own profile; once instagram.com holds a `sessionid` the window's
 *    cookies are exported to the same file and the window closes.
 *
 * The file (~/.streamanywhere/instagram-cookies.txt, INSTAGRAM_COOKIES_FILE) is the sign-in; sign out
 * deletes it and the headless browser's profile. Treat it like a password. Next to it, a small
 * `.meta.json` keeps the identity (User-Agent) of the browser the cookies came from: Instagram ties a
 * web session to the browser that made it ("useragent mismatch" otherwise), so the headless browser
 * presents that identity. The paste request's own User-Agent is taken for it (the person pastes from
 * the browser that exported), the sign-in window's own for the window mode.
 *
 * The check: the account API (the settings form's data) names the account outright, but Instagram may
 * refuse that call from a datacenter address (429, seen from the GCP VM), so the settings page is tried
 * next (only a signed-in account stays on it). When neither can say - the address is rate-limited -
 * cookies with the shape of a session (`sessionid` = `<account id>:<token>...`) are kept as a
 * provisional sign-in (`verified: false`) and the first Reels page settles it: it confirms the sign-in
 * (instagram.ts calls `confirmed`) or goes to the login page, after which a conclusive "signed out"
 * deletes the cookies. The same goes for a server restart whose check gets no answer (the 1 GB VM can
 * time out on the settings page): the account Instagram last confirmed for these cookies, kept in the
 * `.meta.json`, is used until the Reels page or a later check says otherwise.
 * GET /api/session/log?platform=instagram shows each step.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LoginMode, SessionInputRequest, SessionStatus } from '../../shared/types';
import { adoptInstagramSignIn, applyUserAgent, checkInstagramAccount, instagramLog, resetInstagramBrowser, sentAway, setSessionHooks, viewerName, type InstagramAccount } from './instagram';
import { findBrowserExecutable, launchHeadless, parkHeadlessBrowser, sessionSupported } from './session';
import { fromHeader, fromJson, fromNetscape, toNetscape, type ParsedCookie } from './youtubeSession';

type Browser = import('puppeteer-core').Browser;
type Page = import('puppeteer-core').Page;

const COOKIE_FILE = process.env.INSTAGRAM_COOKIES_FILE || path.join(os.homedir(), '.streamanywhere', 'instagram-cookies.txt');
/** The identity of the browser the cookies came from (JSON {userAgent}), next to the cookies file. */
const META_FILE = COOKIE_FILE.replace(/\.txt$/i, '') + '.meta.json';
/** The sign-in window's own profile (the headless browser has another one: two Chromes cannot share a profile). */
const LOGIN_PROFILE_DIR = process.env.INSTAGRAM_LOGIN_PROFILE_DIR || path.join(os.homedir(), '.streamanywhere', 'instagram-login-profile');
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
/** Mode 'page': the sign-in page's viewport = the size the app's picture stands for (taps map onto it). A narrow
 *  window, so the form fills the picture on a phone. */
const PAGE_VIEWPORT = { width: 480, height: 780 };
const SIGNIN_URL = 'https://www.instagram.com/accounts/login/';
const RECHECK_MS = 30 * 60 * 1000;
/** A saved file Instagram would not check is tried again this often, this many times. */
const PROBE_RETRY_MS = 10 * 60 * 1000;
const PROBE_MAX_TRIES = 6;

export class InstagramSessionError extends Error {
  constructor(message: string, public readonly status = 500) {
    super(message);
  }
}

// ---------------------------------------------------------------- cookie text

const isInstagram = (d: string): boolean => /(^|\.)instagram\.com$/i.test(d.replace(/^\./, ''));

/** Cookies out of whatever the user pasted, restricted to instagram.com; throws when no `sessionid` is among them. */
export function parseInstagramCookies(text: string): { cookies: ParsedCookie[]; warnings: string[] } {
  const t = (text || '').trim();
  if (!t) throw new InstagramSessionError('Paste the cookies first', 400);
  if (t.length > 2_000_000) throw new InstagramSessionError('That is too much text for a cookies file', 413);
  let all = fromJson(t, '.instagram.com') || fromNetscape(t);
  if (!all.length && /=/.test(t) && !/\t/.test(t)) all = fromHeader(t, '.instagram.com');
  if (!all.length) throw new InstagramSessionError('No cookies found in that text. Expected a cookies.txt export (Netscape format, one cookie per line), a JSON export of a cookie extension, or a Cookie: header.', 400);
  const kept = all.filter((c) => isInstagram(c.domain));
  const warnings: string[] = [];
  if (all.length > kept.length) warnings.push(`${all.length - kept.length} cookie${all.length - kept.length === 1 ? '' : 's'} of other sites ignored`);
  if (!kept.some((c) => c.name === 'sessionid' && c.value)) throw new InstagramSessionError('These cookies carry no Instagram sign-in (no "sessionid" for instagram.com). Export them from a browser where instagram.com shows your account, while on instagram.com.', 400);
  const map = new Map<string, ParsedCookie>();
  for (const c of kept) map.set(`${c.domain}|${c.path}|${c.name}`, c);
  const names = new Set([...map.values()].map((c) => c.name));
  const missing = ['ds_user_id', 'csrftoken', 'mid', 'ig_did', 'datr'].filter((n) => !names.has(n));
  if (missing.length) warnings.push(`only ${map.size} instagram.com cookie${map.size === 1 ? '' : 's'} (no ${missing.join(', ')}); a complete cookies.txt export is trusted more by Instagram`);
  return { cookies: [...map.values()], warnings };
}

/**
 * What the cookies say about themselves, for when Instagram will not say (a rate-limited server
 * address): a web session's `sessionid` has the form `<account id>:<token>:...` (URL-encoded in
 * exports) and `ds_user_id` names the same account. No proof the session is alive - the Reels page
 * gives that later.
 */
export function cookiesLookSignedIn(cookies: ParsedCookie[]): { ok: boolean; userId?: string; reason?: string } {
  const sessionid = cookies.find((c) => c.name === 'sessionid')?.value || '';
  const dsUserId = cookies.find((c) => c.name === 'ds_user_id')?.value || '';
  if (!sessionid) return { ok: false, reason: 'no sessionid cookie' };
  let decoded = sessionid;
  try {
    decoded = decodeURIComponent(sessionid);
  } catch {
    /* keep as pasted */
  }
  const fromSession = /^(\d{3,25}):/.exec(decoded)?.[1];
  if (fromSession && dsUserId && fromSession !== dsUserId) return { ok: false, reason: 'the sessionid and ds_user_id cookies belong to different accounts (a mixed export)' };
  if (!fromSession && !/^\d{3,25}$/.test(dsUserId)) return { ok: false, reason: 'the sessionid has an unexpected form and there is no ds_user_id' };
  return { ok: true, userId: fromSession || dsUserId };
}

/** A usable User-Agent header value, or undefined. */
export function cleanUserAgent(ua: unknown): string | undefined {
  const t = typeof ua === 'string' ? ua.trim() : '';
  return /^[\x20-\x7e]{16,512}$/.test(t) ? t : undefined;
}

// ---------------------------------------------------------------- state

interface State {
  state: SessionStatus['state'];
  username?: string;
  nickname?: string;
  avatar?: string;
  error?: string;
  loginMode?: LoginMode;
  loginBrowser?: Browser;
  loginStartedAt?: number;
  /** Mode 'page': the sign-in page the app shows, its last picture and the field that has the focus */
  loginPage?: Page;
  pageShot?: string;
  pageShotAt?: number;
  pageFocus?: SessionStatus['pageFocus'];
  /** Mode 'page': Instagram signed the account in; the cookies are being saved */
  finishing?: boolean;
  /** The sign-in browser is starting (a second request must not start another on the same profile) */
  launching?: boolean;
  checkedAt?: number;
  savedAt?: number;
  /** Instagram itself confirmed the cookies (the API or a signed-in-only page); false = provisional */
  verified?: boolean;
  /** Something a signed-in page ran into that the person must act on (a checkpoint) */
  trouble?: string;
}
const s: State = { state: 'none' };
let probe: Promise<void> | undefined;
let probed = false;
let probeRetryAt = 0;
let probeTries = 0;
/** When Instagram last gave no verdict on the saved cookies: the feed does not ask again before PROBE_RETRY_MS. */
let lastInconclusiveAt = 0;
/** The next automatic try of a saved file Instagram could not check (nobody polls between tries). */
let retryTimer: NodeJS.Timeout | undefined;
/** Records an answer without verdict: the pacing of the next tries starts now. */
function noteInconclusive(): void {
  lastInconclusiveAt = Date.now();
  probeTries++;
  probeRetryAt = Date.now() + PROBE_RETRY_MS;
}
function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = undefined;
}
const recent: string[] = [];
let feedLog: ((m: string) => void) | undefined;
const log = (m: string): void => {
  recent.push(`${new Date().toISOString()} ${m}`);
  if (recent.length > 200) recent.splice(0, recent.length - 200);
  feedLog?.(m);
};
export const setInstagramSessionLogger = (l: (m: string) => void): void => {
  feedLog = l;
};
/** The sign-in notes and the browser notes, oldest first (GET /api/session/log?platform=instagram). */
export const instagramSessionLog = (): { lines: string[] } => ({ lines: [...recent, ...instagramLog().lines].sort() });

const fileExists = (): boolean => fs.existsSync(COOKIE_FILE);

export function savedInstagramCookies(): ParsedCookie[] | undefined {
  try {
    return fileExists() ? fromNetscape(fs.readFileSync(COOKIE_FILE, 'utf8')) : undefined;
  } catch {
    return undefined;
  }
}

interface Meta {
  userAgent?: string;
  savedAt?: string;
  /** The account Instagram last confirmed for the saved cookies, and its id (to match the cookies). */
  verifiedAs?: string;
  verifiedId?: string;
  verifiedAt?: string;
}
function readMeta(): Meta {
  try {
    const m = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    return m && typeof m === 'object' ? m : {};
  } catch {
    return {};
  }
}

/** The User-Agent of the browser the saved cookies came from (undefined for a file saved without one). */
export function savedUserAgent(): string | undefined {
  return cleanUserAgent(readMeta().userAgent);
}

/** Notes in the meta file that Instagram confirmed the saved cookies as `username` (survives a restart). */
function rememberVerified(username: string | undefined): void {
  if (!username || !fileExists()) return;
  const id = cookiesLookSignedIn(savedInstagramCookies() || []).userId;
  try {
    fs.writeFileSync(META_FILE, JSON.stringify({ ...readMeta(), verifiedAs: username, verifiedId: id, verifiedAt: new Date().toISOString() }), { mode: 0o600 });
  } catch {
    /* only a convenience for the next restart */
  }
}

/** The account Instagram confirmed earlier for the cookies of account `userId`, if any. */
function earlierVerified(userId: string | undefined): string | undefined {
  const m = readMeta();
  return m.verifiedAs && /^[\w.]{1,40}$/.test(m.verifiedAs) && (!m.verifiedId || m.verifiedId === userId) ? m.verifiedAs : undefined;
}

export const instagramSignedIn = (): boolean => s.state === 'logged_in';
/** Signed in, or a saved sign-in not checked yet (a restart): worth showing earlier videos while the check runs. */
export const instagramMaySignIn = (): boolean => s.state === 'logged_in' || (s.state === 'none' && !probed && fileExists());

/** The Reels page came back for the saved cookies: Instagram accepts them (and may have named the account). */
function confirmSignedIn(username?: string): void {
  if (s.state !== 'logged_in') return;
  const placeholder = !s.username || s.username === 'instagram' || /^user\d+$/.test(s.username);
  if (username && (placeholder || !s.verified)) s.username = username;
  if (!s.verified) log(`Instagram served the Reels page for the saved cookies: signed in as @${s.username} (confirmed)`);
  s.verified = true;
  if (!/^user\d+$/.test(s.username || '')) rememberVerified(s.username);
  s.trouble = undefined;
  s.checkedAt = Date.now();
}

setSessionHooks({
  cookies: savedInstagramCookies,
  signedIn: instagramSignedIn,
  confirmed: confirmSignedIn,
  userAgent: savedUserAgent,
  trouble: (message) => {
    s.trouble = message;
    log(message);
  },
});

function saveCookies(cookies: ParsedCookie[], userAgent?: string): void {
  fs.mkdirSync(path.dirname(COOKIE_FILE), { recursive: true });
  fs.writeFileSync(COOKIE_FILE, toNetscape(cookies, 'Instagram'), { mode: 0o600 });
  if (userAgent) fs.writeFileSync(META_FILE, JSON.stringify({ userAgent, savedAt: new Date().toISOString() }), { mode: 0o600 });
  else fs.rmSync(META_FILE, { force: true });
  s.savedAt = Date.now();
}

/** The account's placeholder name while Instagram has not named it: the id the cookies carry. */
const placeholderName = (userId: string | undefined): string => (userId ? `user${userId}` : 'instagram');

function markLoggedIn(acc: InstagramAccount, how: string, verified = true): void {
  s.state = 'logged_in';
  s.username = acc.username || 'instagram';
  s.nickname = acc.name;
  s.avatar = acc.avatar;
  s.verified = verified;
  s.trouble = undefined;
  s.error = undefined;
  s.loginMode = undefined;
  s.checkedAt = Date.now();
  probed = true;
  clearRetry();
  if (verified && acc.username && !/^user\d+$/.test(acc.username)) rememberVerified(acc.username);
  log(`signed in as @${s.username} (${how})`);
}

/**
 * A "signed in" answer that did not name the account (the settings form's data comes without the
 * username at times): named from what Instagram confirmed for these cookies before, else by the id
 * they carry - the Reels page names it properly later (confirmSignedIn).
 */
function named(acc: InstagramAccount, cookies: ParsedCookie[]): InstagramAccount {
  if (acc.username) return acc;
  const id = cookiesLookSignedIn(cookies).userId;
  return { ...acc, username: earlierVerified(id) || placeholderName(id) };
}

function forget(reason: string | undefined, deleteFile: boolean): void {
  if (deleteFile) {
    fs.rmSync(COOKIE_FILE, { force: true });
    fs.rmSync(META_FILE, { force: true });
  }
  s.state = 'none';
  s.username = s.nickname = s.avatar = undefined;
  s.verified = false;
  s.trouble = undefined;
  s.loginMode = undefined;
  s.error = reason;
  s.checkedAt = undefined;
  probed = true;
  clearRetry();
}

/**
 * Verifies the saved file against Instagram; only a conclusive answer ends the probing.
 * `routine`: the check nobody asked for by name (the first Instagram request after a server start):
 * the account API only, never the account settings page. What the API leaves open, the cookies' own
 * shape and the Reels page settle (a provisional sign-in), as they do when Instagram limits the address.
 */
export async function verifySavedInstagram(force = false, routine = false): Promise<InstagramAccount | undefined> {
  const cookies = savedInstagramCookies();
  if (!cookies) {
    if (s.state === 'logged_in') forget('The saved Instagram cookies are gone from the server.', false);
    probed = true;
    return undefined;
  }
  if (!force && s.state === 'logged_in' && Date.now() - (s.checkedAt || 0) < RECHECK_MS) return { ok: true, loggedIn: true, username: s.username, name: s.nickname, avatar: s.avatar };
  const wasIn = s.state === 'logged_in';
  const ua = savedUserAgent();
  let acc = await checkInstagramAccount(cookies, ua, !routine);
  // A good sign-in is only dropped on a second "signed out" answer: the first may be a passing refusal.
  if (wasIn && acc.ok && !acc.loggedIn) {
    await new Promise((r) => setTimeout(r, 3000));
    acc = await checkInstagramAccount(cookies, ua, !routine);
  }
  if (!acc.ok) {
    // Quick retries make Instagram's throttle worse: one more try every 10 minutes, a handful at most.
    // (A routine check asked the API only: when the Reels page then goes to the login page, the full
    // check may follow at once - instagramSessionLost - instead of being held off by this one.)
    if (!routine) noteInconclusive();
    if (wasIn) {
      log(`account check gave no verdict (${acc.error}); the saved sign-in is kept`);
      return acc;
    }
    const look = cookiesLookSignedIn(cookies);
    const earlier = look.ok ? earlierVerified(look.userId) : undefined;
    if (look.ok && !acc.checkpoint && !acc.uaMismatch) {
      // Instagram would not say (it limits this server's address, or the check timed out on the busy VM):
      // use the cookies - under the name Instagram confirmed for them before, if it did - and let the Reels page decide.
      markLoggedIn({ ok: true, loggedIn: true, username: earlier || placeholderName(look.userId) }, `saved cookies, not confirmed now${earlier ? ' (confirmed earlier)' : ''}: ${acc.error}`, false);
      return acc;
    }
    // Not usable as they are: say why. What a retry cannot change (a checkpoint, the wrong browser
    // identity, cookies that are no session) ends the probing; a failure to reach Instagram is retried.
    const final = Boolean(acc.checkpoint || acc.uaMismatch || !look.ok) || probeTries >= PROBE_MAX_TRIES;
    s.error = acc.checkpoint
      ? `Instagram wants a verification for this account (${acc.error}): open instagram.com in your own browser, confirm it was you, then sign in here again.`
      : acc.uaMismatch
        ? `Instagram says the saved cookies were made by another browser than the one this server presents (${acc.error}); sign in again, pasting from the browser you exported with.`
        : !look.ok
          ? `Instagram could not check the saved cookies (${acc.error}) and they do not look like a sign-in (${look.reason}); sign in again.`
          : `Instagram could not check the saved cookies (${acc.error})${final ? '; "Check again" tries once more, or sign in again' : `; next try in ${Math.round(PROBE_RETRY_MS / 60000)} min`}.`;
    if (final) probed = true;
    else {
      // Nobody polls between tries: the next one is scheduled here.
      clearRetry();
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        startProbe();
      }, PROBE_RETRY_MS);
      retryTimer.unref?.();
    }
    log(`account check gave no verdict (${acc.error}); the saved cookies are kept${final ? ' but not used' : ' and checked again later'}`);
    return acc;
  }
  if (acc.loggedIn) markLoggedIn(named(acc, cookies), 'saved cookies');
  else {
    log(`Instagram says the saved cookies are signed out (${acc.error || ''}); deleting them`);
    forget('Instagram no longer accepts the saved sign-in (signed out or expired). Sign in again.', true);
    await resetInstagramBrowser(true);
  }
  return acc;
}

/** Checks the saved file in the background; `deliberate` (the panel's "Check again") goes past the pacing and the tries cap. */
function startProbe(deliberate = false): void {
  if (deliberate && s.state === 'none' && fileExists()) {
    probed = false;
    probeTries = 0;
    probeRetryAt = 0;
    clearRetry();
  }
  if (probe || probed || !fileExists() || Date.now() < probeRetryAt || probeTries >= PROBE_MAX_TRIES) return;
  probe = verifySavedInstagram(true, !deliberate)
    .then(() => undefined, (e) => log('probe error: ' + (e as Error).message))
    .finally(() => (probe = undefined));
}

/** True when the server holds a working Instagram sign-in; waits for the check of a saved file after a start. */
export async function ensureInstagramSession(): Promise<boolean> {
  if (s.state === 'none' && fileExists() && !probed) {
    if (!probe) startProbe();
    await probe?.catch(() => undefined);
  }
  return s.state === 'logged_in';
}

/**
 * The saved cookies as a sign-in nobody has checked since the server started: the account Instagram
 * last confirmed for them (else the id they carry), read from the files. Instagram is not asked.
 */
function savedUnchecked(): string | undefined {
  if (s.state !== 'none' || probed || !fileExists()) return undefined;
  const look = cookiesLookSignedIn(savedInstagramCookies() || []);
  return look.ok ? earlierVerified(look.userId) || placeholderName(look.userId) : undefined;
}

/**
 * `passive` (the home screen's badge): only what is known. The check of saved cookies is NOT started
 * here and nobody starts it for the home screen: it runs when Instagram is opened (its feed, its
 * Profile panel). Until then a saved sign-in shows as what it is - saved, not checked yet.
 */
export async function instagramSessionStatus(recheck = false, passive = false): Promise<SessionStatus> {
  const sup = sessionSupported();
  if (!sup.ok) return { platform: 'instagram', supported: false, state: 'unsupported', error: sup.reason, message: 'Instagram runs in a browser on the server: it needs Chrome or Edge there (set BROWSER_PATH).' };
  if (s.state === 'none' && !passive) startProbe(recheck);
  const saved = passive ? savedUnchecked() : undefined;
  if (saved) return { platform: 'instagram', supported: true, state: 'logged_in', username: saved, message: `Saved sign-in as @${saved}; Instagram is asked about it when you open Instagram.`, browser: path.basename(sup.executable || 'browser') };
  const base: SessionStatus = { platform: 'instagram', supported: true, state: s.state, username: s.username, nickname: s.nickname, avatar: s.avatar, error: s.error, browser: path.basename(sup.executable || 'browser') };
  if (s.state === 'none') {
    // "Checking" only while a check runs; between tries the reason (s.error) is shown and the cookies form is usable.
    base.probing = Boolean(probe);
    base.message = base.probing ? 'Saved Instagram cookies exist; checking them with Instagram…' : fileExists() ? s.error || 'Saved Instagram cookies exist, but Instagram could not be reached to check them ("Check again").' : 'Not signed in.';
  } else if (s.state === 'login_pending') {
    base.loginMode = s.loginMode;
    if (s.loginMode === 'page') {
      base.message = s.finishing ? 'Instagram signed you in; saving the sign-in on the server…' : "Instagram's own sign-in page is open in the server's browser and shown here: sign in on it.";
      if (!passive && !s.finishing) {
        // The picture is taken when somebody looks (the panel asks every 2 s), not all the time.
        await freshShot(1500);
        base.pageShot = s.pageShot;
        base.pageShotSize = { w: PAGE_VIEWPORT.width, h: PAGE_VIEWPORT.height };
        base.pageFocus = s.pageFocus;
      }
    } else base.message = 'Finish signing in to Instagram inside the window that opened on the server machine. The window closes by itself once Instagram reports the account.';
  } else if (s.state === 'logged_in') {
    base.message = s.verified ? `Signed in as @${s.username}` : `Signed in as @${s.username} (not yet confirmed by Instagram)`;
    const notes: string[] = [];
    if (s.savedAt) notes.push(`Cookies saved ${new Date(s.savedAt).toLocaleString()}`);
    if (!s.verified) notes.push("Instagram has not confirmed these cookies yet (it is limiting this server's address), so they are used as they are; your feed will show whether they work. If it does not, sign out and paste a fresh export.");
    if (s.trouble) notes.push(s.trouble);
    if (notes.length) base.notice = notes.join('. ');
  }
  return base;
}

// ---------------------------------------------------------------- sign-in

export async function instagramStartLogin(mode: LoginMode, cookiesText: string | undefined, rawLog: (m: string) => void, pasteUserAgent?: unknown): Promise<SessionStatus> {
  feedLog = rawLog;
  const sup = sessionSupported();
  if (!sup.ok) throw new InstagramSessionError(`Instagram needs a Chrome/Edge on the server (${sup.reason})`, 503);
  if (s.state === 'login_pending' && (s.loginBrowser?.isConnected() || s.finishing || s.launching)) return instagramSessionStatus();
  if (probe) await probe.catch(() => undefined);
  if (mode === 'window' || mode === 'page') return startBrowserLogin(mode === 'page');
  if (mode !== 'cookies') throw new InstagramSessionError("Instagram has no QR sign-in: sign in on its own page shown here, or paste the cookies of a signed-in browser.", 400);
  const { cookies, warnings } = parseInstagramCookies(cookiesText || '');
  const ua = cleanUserAgent(pasteUserAgent);
  log(`cookies received: ${cookies.length} kept (${cookies.map((c) => c.name).join(', ')})${warnings.length ? ' - ' + warnings.join('; ') : ''}${ua ? '; browser identity of the paste: ' + ua.slice(0, 80) : ''}`);
  const acc = await checkInstagramAccount(cookies, ua);
  if (acc.checkpoint) throw new InstagramSessionError(`Instagram wants a verification for this account before it serves this server (${acc.error}). Open instagram.com in your own browser, confirm it was you, then export the cookies again.`, 403);
  if (acc.uaMismatch) throw new InstagramSessionError(`Instagram says these cookies were made by another browser than the one you are pasting from (${acc.error}). Paste them from the browser you exported them with, or export them again from this one.`, 400);
  // Only Instagram's own throttle leaves the cookies unjudged; anything else (the browser did not start, a
  // timeout, an odd page) is a server problem to retry.
  if (!acc.ok && !acc.limited) throw new InstagramSessionError(`Instagram could not be reached to check the cookies (${acc.error}); try again in a moment`, 502);
  if (!acc.ok) {
    const look = cookiesLookSignedIn(cookies);
    if (!look.ok) throw new InstagramSessionError(`Instagram could not check the cookies (${acc.error}) and they do not look like a sign-in (${look.reason}). Export them again while instagram.com shows your account.`, 400);
    // Instagram would not say (it limits this server's address): keep the cookies and let the Reels page decide.
    noteInconclusive();
    await closeLoginBrowser();
    saveCookies(cookies, ua);
    markLoggedIn({ ok: true, loggedIn: true, username: placeholderName(look.userId) }, `pasted cookies, not confirmed: ${acc.error}`, false);
    const st = await instagramSessionStatus();
    st.notice = [...warnings, `Instagram would not confirm the cookies (${acc.error}), so they are saved and used as they are; your feed will show whether they work.`].join('; ');
    return st;
  }
  if (!acc.loggedIn) {
    log(`Instagram says these cookies are signed out (${acc.error || ''})`);
    throw new InstagramSessionError('Instagram does not recognise these cookies as a signed-in account. Export them again while instagram.com shows your account - best from a private window you close right after exporting, so the cookies are not rotated behind our back.', 400);
  }
  await closeLoginBrowser();
  saveCookies(cookies, ua);
  markLoggedIn(named(acc, cookies), 'pasted cookies');
  const st = await instagramSessionStatus();
  if (warnings.length) st.notice = warnings.join('; ');
  return st;
}

async function closeLoginBrowser(): Promise<void> {
  const b = s.loginBrowser;
  s.loginBrowser = undefined;
  s.loginPage = undefined;
  s.pageShot = undefined;
  s.pageShotAt = undefined;
  s.pageFocus = undefined;
  if (b) await b.close().catch(() => undefined);
}

const isSessionCookie = (c: ParsedCookie): boolean => c.name === 'sessionid' && Boolean(c.value);

/** Every instagram.com cookie the sign-in browser holds; undefined when it could not be asked. */
async function browserCookies(p: Page): Promise<ParsedCookie[] | undefined> {
  try {
    const cdp = await p.createCDPSession();
    const all = ((await cdp.send('Network.getAllCookies')) as { cookies: any[] }).cookies || [];
    await cdp.detach().catch(() => undefined);
    return all
      .filter((c) => isInstagram(String(c.domain || '')))
      .map((c) => ({ domain: String(c.domain), path: String(c.path || '/'), secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly), expires: typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : 0, name: String(c.name), value: String(c.value) }));
  } catch {
    return undefined;
  }
}

/** Takes the session out of the sign-in browser's own profile (its device cookies stay): the file is the sign-in, with no second copy. */
async function dropSessionCookies(p: Page): Promise<void> {
  try {
    const cdp = await p.createCDPSession();
    for (const name of ['sessionid', 'ds_user_id', 'rur']) for (const domain of ['.instagram.com', 'www.instagram.com']) await cdp.send('Network.deleteCookies', { name, domain }).catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  } catch {
    /* the profile is deleted at sign-out anyway */
  }
}

/**
 * Instagram's sign-in page in a browser of the server: a visible window on the server machine
 * (`remote` false), or a headless one whose page the app shows and drives (`remote`, mode 'page').
 */
async function startBrowserLogin(remote: boolean): Promise<SessionStatus> {
  const exe = findBrowserExecutable();
  if (!exe) throw new InstagramSessionError('No Chrome/Edge/Chromium found on the server machine (set BROWSER_PATH); paste cookies instead.', 503);
  await closeLoginBrowser();
  s.state = 'login_pending';
  s.loginMode = remote ? 'page' : 'window';
  s.error = undefined;
  s.finishing = false;
  s.loginStartedAt = Date.now();
  s.launching = true;
  let browser: Browser;
  try {
    if (remote) {
      // Two Chromiums do not fit the 1 GB VM side by side: Instagram's work browser (it has nothing to do
      // while signed out) and TikTok's idle one go first.
      await resetInstagramBrowser().catch(() => undefined);
      if (await parkHeadlessBrowser().catch(() => false)) log("TikTok's idle browser was closed to free memory");
    }
    const p = await import('puppeteer-core');
    fs.mkdirSync(LOGIN_PROFILE_DIR, { recursive: true });
    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) fs.rmSync(path.join(LOGIN_PROFILE_DIR, f), { force: true });
    const args = ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', '--mute-audio', remote ? `--window-size=${PAGE_VIEWPORT.width},${PAGE_VIEWPORT.height}` : '--window-size=1100,860'];
    if (remote) args.push('--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--renderer-process-limit=2');
    if (process.platform === 'linux') args.push('--disable-dev-shm-usage');
    if (process.platform === 'linux' && (process.getuid?.() === 0 || /^(1|true|yes)$/i.test(process.env.BROWSER_NO_SANDBOX || ''))) args.push('--no-sandbox');
    const start = (executablePath: string) => p.launch({ executablePath, headless: remote ? 'new' : false, userDataDir: LOGIN_PROFILE_DIR, defaultViewport: remote ? PAGE_VIEWPORT : null, args, ignoreDefaultArgs: ['--enable-automation'], timeout: 90_000, protocolTimeout: 45_000 });
    // (headless: at low CPU priority, so the server keeps answering while the browser starts - session.ts launchHeadless)
    browser = remote ? await launchHeadless(exe, start, log) : await start(exe);
  } catch (e) {
    const msg = (e as Error).message.split('\n')[0];
    log(`sign-in ${remote ? 'page' : 'window'} could not be opened: ${msg}`);
    s.state = 'none';
    s.loginMode = undefined;
    s.error = `The sign-in ${remote ? 'page' : 'window'} could not be opened on the server (${msg}).`;
    throw new InstagramSessionError(s.error, 500);
  } finally {
    s.launching = false;
  }
  if (s.state !== 'login_pending') {
    // cancelled while the browser was starting
    await browser.close().catch(() => undefined);
    return instagramSessionStatus();
  }
  s.loginBrowser = browser;
  browser.on('disconnected', () => {
    if (s.loginBrowser === browser) {
      s.loginBrowser = undefined;
      s.loginPage = undefined;
      if (s.state === 'login_pending') {
        s.state = 'none';
        s.loginMode = undefined;
        s.error = remote ? "The server's sign-in page closed before Instagram reported an account." : 'The sign-in window was closed before Instagram reported an account.';
      }
    }
  });
  const page = (await browser.pages())[0] || (await browser.newPage());
  const windowUa = cleanUserAgent((await browser.userAgent().catch(() => '')).replace('HeadlessChrome', 'Chrome'));
  if (remote) {
    // The headless browser's own name and client hints say "HeadlessChrome": it presents the plain browser's, on
    // every page it opens - the same identity the work browser presents later (kept next to the cookies).
    const dress = async (pg: Page): Promise<void> => {
      if (windowUa) await applyUserAgent(pg, windowUa).catch(() => undefined);
      await pg.setViewport(PAGE_VIEWPORT).catch(() => undefined);
    };
    await dress(page);
    browser.on('targetcreated', (t) => {
      if (t.type() !== 'page') return;
      void t
        .page()
        .then(async (pg) => {
          if (!pg || s.loginBrowser !== browser) return;
          await dress(pg);
          s.loginPage = pg; // a page Instagram opened itself (a pop-up) is the one to show
          pg.once('close', () => {
            if (s.loginPage === pg) s.loginPage = page;
          });
        })
        .catch(() => undefined);
    });
    s.loginPage = page;
    // A sign-in kept by this profile from an earlier time is not offered again: the page starts signed out
    // (the profile's device cookies stay, so Instagram sees a browser it knows).
    await dropSessionCookies(page);
  } else if (windowUa) await page.setUserAgent(windowUa).catch(() => undefined);
  await page.goto(SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch((e) => log(`sign-in page: ${(e as Error).message.split('\n')[0]}`));
  log(`sign-in ${remote ? 'page (shown in the app)' : 'window'} opened on ${path.basename(exe)}`);
  void (async () => {
    try {
      /** Mode 'page': how many looks in a row found the session cookie */
      let seen = 0;
      while (s.loginBrowser === browser && Date.now() - (s.loginStartedAt || 0) < LOGIN_TIMEOUT_MS) {
        await new Promise((r) => setTimeout(r, remote ? 1500 : 3000));
        if (!browser.isConnected()) return;
        const p = remote ? s.loginPage : (await browser.pages())[0];
        if (!p || p.isClosed()) continue;
        const cookies = await browserCookies(p);
        if (!cookies?.some(isSessionCookie)) {
          seen = 0;
          continue;
        }
        if (!remote) {
          const acc = await checkInstagramAccount(cookies, windowUa);
          if (!acc.ok || !acc.loggedIn) continue;
          if (s.loginBrowser !== browser) return;
          saveCookies(cookies, windowUa);
          markLoggedIn(named(acc, cookies), 'window');
          s.loginBrowser = undefined;
          await browser.close().catch(() => undefined);
          return;
        }
        // Instagram's own page signed the account in: no second browser asks it again (the Reels page
        // settles everything else). A checkpoint page stays open for the person to answer; the page that
        // follows the sign-in gets a few seconds to load, because it names the account.
        seen++;
        const away = sentAway(p.url());
        if (away?.kind === 'checkpoint') continue;
        const viewer = away ? '' : await viewerName(p);
        if (!viewer && seen < 5) continue;
        if (s.loginBrowser !== browser) return;
        s.finishing = true;
        s.loginBrowser = undefined;
        s.loginPage = undefined;
        s.pageShot = undefined;
        s.pageFocus = undefined;
        try {
          const final = (await browserCookies(p)) || cookies;
          const kept = final.some(isSessionCookie) ? final : cookies;
          await dropSessionCookies(p);
          await browser.close().catch(() => undefined);
          const owner = cookiesLookSignedIn(kept).userId;
          await adoptInstagramSignIn(owner);
          saveCookies(kept, windowUa);
          lastInconclusiveAt = 0;
          probeTries = 0;
          markLoggedIn(named({ ok: true, loggedIn: true, username: viewer || undefined }, kept), "Instagram's sign-in page");
        } finally {
          s.finishing = false;
          if (s.state === 'login_pending') {
            s.state = 'none';
            s.loginMode = undefined;
            s.error = 'Instagram signed you in, but the sign-in could not be saved on the server; try again.';
          }
        }
        return;
      }
      if (s.loginBrowser === browser && s.state === 'login_pending') {
        s.state = 'none';
        s.loginMode = undefined;
        s.error = remote ? 'The sign-in page was closed after 10 minutes without input.' : 'Sign-in timed out after 10 minutes.';
        log(s.error);
        await closeLoginBrowser();
      }
    } catch (e) {
      log(`${remote ? 'page' : 'window'} sign-in failed: ${(e as Error).message}`);
      if (s.state === 'login_pending') {
        s.state = 'none';
        s.loginMode = undefined;
        s.error = (e as Error).message;
      }
      if (s.loginBrowser === browser) await closeLoginBrowser();
    }
  })();
  return instagramSessionStatus();
}

// ---------------------------------------------------------------- the sign-in page shown in the app (mode 'page')

/** Runs in the sign-in page: the field that has the focus (what typing goes into), or null. */
const FOCUS_JS = String.raw`(() => {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (!a) return null;
  const type = (a.getAttribute('type') || 'text').toLowerCase();
  const field = (a.tagName === 'INPUT' && !/^(button|submit|checkbox|radio|file|hidden|image|range|reset|color)$/.test(type)) || a.tagName === 'TEXTAREA' || a.isContentEditable;
  if (!field) return null;
  const label = (a.getAttribute('aria-label') || a.getAttribute('placeholder') || (a.labels && a.labels[0] && a.labels[0].textContent) || a.getAttribute('name') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const kind = type === 'password' ? 'password' : /^(tel|number)$/.test(type) || /numeric|decimal|tel/.test(a.getAttribute('inputmode') || '') ? 'number' : 'text';
  return { kind, label, filled: Boolean(a.value) };
})()`;

let shooting: Promise<void> | undefined;
async function shoot(): Promise<void> {
  const page = s.loginPage;
  if (!page || page.isClosed()) return;
  try {
    const shot = await page.screenshot({ type: 'jpeg', quality: 60, encoding: 'base64', captureBeyondViewport: false });
    const focus = (await page.evaluate(FOCUS_JS).catch(() => null)) as SessionStatus['pageFocus'] | null;
    if (s.loginPage !== page) return;
    s.pageShot = `data:image/jpeg;base64,${shot}`;
    s.pageShotAt = Date.now();
    s.pageFocus = focus && (focus.kind === 'password' || focus.kind === 'number' || focus.kind === 'text') ? { kind: focus.kind, label: typeof focus.label === 'string' ? focus.label : undefined, filled: Boolean(focus.filled) } : undefined;
  } catch {
    /* the page is busy (a navigation) or gone: the last picture stays */
  }
}
/** A picture of the sign-in page no older than `maxAgeMs`; never waits long (a page in the middle of a navigation). */
async function freshShot(maxAgeMs: number): Promise<void> {
  if (!s.loginPage || Date.now() - (s.pageShotAt || 0) < maxAgeMs) return;
  if (!shooting) shooting = shoot().finally(() => (shooting = undefined));
  await Promise.race([shooting, new Promise((r) => setTimeout(r, 5000))]);
}

let inputChain: Promise<void> = Promise.resolve();

/**
 * Passes one tap, drag, key or piece of text from the app on to the sign-in page and answers with a
 * fresh picture. Text is typed into whatever has the focus on the page and is not kept or logged
 * (it may be a password). One input at a time, in the order they came.
 */
export async function instagramLoginInput(req: SessionInputRequest): Promise<SessionStatus> {
  const page = s.loginPage;
  if (!page || page.isClosed() || s.state !== 'login_pending' || s.loginMode !== 'page' || s.finishing) throw new InstagramSessionError('No Instagram sign-in page is open on the server.', 409);
  const clamp = (v: unknown, max: number): number => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
  const run = async (): Promise<void> => {
    if (s.loginPage !== page || page.isClosed()) return;
    let settle = 350;
    switch (req.type) {
      case 'click':
        await page.mouse.click(clamp(req.x, PAGE_VIEWPORT.width), clamp(req.y, PAGE_VIEWPORT.height), { delay: 40 });
        break;
      case 'drag': {
        // (a slider puzzle wants a drag in several moves, not one jump)
        const x1 = clamp(req.x, PAGE_VIEWPORT.width);
        const y1 = clamp(req.y, PAGE_VIEWPORT.height);
        const x2 = clamp(req.x2, PAGE_VIEWPORT.width);
        const y2 = clamp(req.y2, PAGE_VIEWPORT.height);
        await page.mouse.move(x1, y1);
        await page.mouse.down();
        for (let i = 1; i <= 12; i++) {
          await page.mouse.move(x1 + ((x2 - x1) * i) / 12, y1 + ((y2 - y1) * i) / 12);
          await new Promise((r) => setTimeout(r, 25));
        }
        await page.mouse.up();
        break;
      }
      case 'type':
        await page.keyboard.type(String(req.text || '').slice(0, 200), { delay: 30 });
        settle = 150;
        break;
      case 'key':
        if (['Enter', 'Backspace', 'Tab', 'Escape'].includes(req.key)) await page.keyboard.press(req.key);
        if (req.key === 'Enter') settle = 1500; // the page answers a submitted form
        break;
      case 'clear': {
        const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.down(mod);
        await page.keyboard.press('KeyA');
        await page.keyboard.up(mod);
        await page.keyboard.press('Backspace');
        settle = 150;
        break;
      }
      case 'scroll':
        await page.mouse.move(PAGE_VIEWPORT.width / 2, PAGE_VIEWPORT.height / 2);
        await page.mouse.wheel({ deltaY: Math.max(-2000, Math.min(2000, Math.round(Number(req.dy) || 0))) });
        break;
      default:
        settle = 0; // 'shot': only a fresh picture
    }
    // Ten more minutes from every input: reading a security code from an e-mail takes a while.
    if (settle) s.loginStartedAt = Date.now();
    await new Promise((r) => setTimeout(r, settle));
    // The answer carries a picture taken after this input, not one that was under way before it.
    if (shooting) await shooting.catch(() => undefined);
    s.pageShotAt = 0;
  };
  const job = inputChain.then(run, run);
  inputChain = job.catch(() => undefined);
  await job.catch((e) => log(`sign-in page: an input failed (${(e as Error).message.split('\n')[0]})`));
  return instagramSessionStatus();
}

export async function instagramCancelLogin(): Promise<SessionStatus> {
  if (s.finishing) return instagramSessionStatus(); // Instagram signed the account in already: the save runs to its end
  const was = s.loginMode;
  await closeLoginBrowser();
  if (s.state === 'login_pending') {
    s.state = 'none';
    s.loginMode = undefined;
    s.error = undefined;
    if (was === 'page') log('sign-in page closed (cancelled)');
  }
  return instagramSessionStatus();
}

/** Deletes the cookie file and both browser profiles: the sign-in is gone from the server. */
export async function instagramLogout(): Promise<SessionStatus> {
  await closeLoginBrowser();
  forget(undefined, true);
  lastInconclusiveAt = 0;
  probeTries = 0;
  fs.rmSync(LOGIN_PROFILE_DIR, { recursive: true, force: true });
  await resetInstagramBrowser(true);
  s.savedAt = undefined;
  log('signed out (cookies deleted)');
  return instagramSessionStatus();
}

/**
 * The For You feed found nothing or was sent to the login page: returns the reason when the cookies
 * turn out to be dead. Instagram is not asked again within PROBE_RETRY_MS of an answer without verdict
 * (the feed's own retries would otherwise hammer a limited address).
 */
export async function instagramSessionLost(): Promise<string | undefined> {
  if (Date.now() - lastInconclusiveAt < PROBE_RETRY_MS) {
    log(`feed: the Reels page gave nothing, but Instagram gave no verdict on the cookies ${Math.round((Date.now() - lastInconclusiveAt) / 60000)} min ago; not asking again yet`);
    return undefined;
  }
  const acc = await verifySavedInstagram(true);
  if (acc && acc.ok && !acc.loggedIn) return s.error || 'Instagram signed this server out';
  return undefined;
}

export const shutdownInstagramSession = (): Promise<void> => closeLoginBrowser();
