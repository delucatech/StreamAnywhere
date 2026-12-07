/**
 * Google Gemini for the kids screening (kidsScreen.ts): one JSON-answer request, tried on a short
 * list of models, with the day's use counted.
 *
 * The same setup as the FitnessPro app, whose key this is (GEMINI_API_KEY, the free tier): the
 * generateContent endpoint, the key in the x-goog-api-key header, a JSON schema for the answer, and
 * the models tried in turn - a model that is overloaded (503), over its limit (429) or unknown
 * (404) passes the request to the next one. GEMINI_MODELS replaces the list.
 *
 * Measured from the dev PC, 2026-12-07: gemini-3.5-flash answers a short text request in 14-25 s
 * with its default thinking (0.9 s without), gemini-3.1-flash-lite in 4-5 s, gemini-3.8-flash was
 * "experiencing high demand" (503). A YouTube address as the input works on the free tier: a
 * 3.5 minute video was watched in 7 s and counted 19,400 tokens (about 90 a second).
 *
 * Google does not publish the free tier's daily request limit any more (reports range from 20 to
 * 1,500 a day per model), so nothing here assumes a number: a 429 names its own wait, and a limit
 * "per day" rests that model until midnight Pacific, when Google's day starts over. Only the video
 * allowance is a documented figure (8 hours of YouTube video a day); KIDS_VIDEO_MINUTES sets how
 * much of it the screening may use (default 420).
 */
import { openUpstream, readBody } from './http';

const HOST = 'generativelanguage.googleapis.com';
const ENDPOINT = (model: string): string => `https://${HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
const DEFAULT_MODELS = ['gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];

export const geminiKey = (): string => (process.env.GEMINI_API_KEY || '').trim();
export const geminiConfigured = (): boolean => Boolean(geminiKey());
export const geminiModels = (): string[] => {
  const list = (process.env.GEMINI_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_MODELS;
};
export const videoMinutesLimit = (): number => {
  const n = Number(process.env.KIDS_VIDEO_MINUTES);
  return Number.isFinite(n) && n >= 0 ? n : 420;
};

export type GeminiPart = { text: string } | { file_data: { file_uri: string } };

export class GeminiError extends Error {
  constructor(
    message: string,
    /**
     * key: the key is missing or refused (nothing will work until it is fixed); limit: every model
     * is over its limit (`retryAt` says when to try again); busy: no model answered (overloaded,
     * timeout, network); input: Google refused this request itself (a video it cannot open, …);
     * answer: an answer that is not the JSON asked for.
     */
    public readonly kind: 'key' | 'limit' | 'busy' | 'input' | 'answer',
    public readonly retryAt?: number,
  ) {
    super(message);
  }
}

export interface GeminiAnswer {
  json: any;
  model: string;
  ms: number;
  promptTokens?: number;
  totalTokens?: number;
}

/** One HTTP exchange; tests replace it. */
export type GeminiTransport = (model: string, body: string, timeoutMs: number) => Promise<{ status: number; text: string }>;

const httpTransport: GeminiTransport = async (model, body, timeoutMs) => {
  const { res, status } = await openUpstream(ENDPOINT(model), { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey() }, allowlist: [HOST], timeoutMs });
  return { status, text: (await readBody(res, 4 * 1024 * 1024)).toString('utf8') };
};
let transport: GeminiTransport = httpTransport;

// ---------------------------------------------------------------- the day's use

/** Today's date in California (Google's daily limits start over at midnight Pacific). */
export function pacificDay(now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}

/** Epoch ms of the next midnight in California. */
export function nextPacificMidnight(now = Date.now()): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(now));
  const n = (t: string): number => Number(parts.find((p) => p.type === t)?.value) || 0;
  const sinceMidnight = (n('hour') % 24) * 3600 + n('minute') * 60 + n('second');
  return now + (86_400 - sinceMidnight) * 1000 + 1000;
}

const use = { day: pacificDay(), requests: 0, videoSeconds: 0 };
/** Models resting after a 429: model -> epoch ms */
const resting = new Map<string, number>();
let lastModel: string | undefined;
let lastError: string | undefined;

function today(): typeof use {
  const d = pacificDay();
  if (use.day !== d) {
    use.day = d;
    use.requests = 0;
    use.videoSeconds = 0;
  }
  return use;
}

export const geminiUse = (): { requestsToday: number; videoMinutesToday: number; model?: string; lastError?: string; resting: Record<string, number> } => {
  const u = today();
  const now = Date.now();
  for (const [m, until] of resting) if (until <= now) resting.delete(m);
  return { requestsToday: u.requests, videoMinutesToday: Math.round(u.videoSeconds / 6) / 10, model: lastModel, lastError, resting: Object.fromEntries(resting) };
};

/** Seconds of video the screening may still hand to the AI today. */
export const videoSecondsLeft = (): number => Math.max(0, videoMinutesLimit() * 60 - today().videoSeconds);

// ---------------------------------------------------------------- one request

/** "37s" / "1.5s" / "2m" in a RetryInfo, as milliseconds. */
function retryDelayMs(details: any[]): number | undefined {
  for (const d of details) {
    const m = /^(\d+(?:\.\d+)?)(s|m)?$/.exec(String(d?.retryDelay || ''));
    if (m) return Math.ceil(Number(m[1]) * (m[2] === 'm' ? 60_000 : 1000));
  }
  return undefined;
}

/** Whether a 429 is about a daily limit (rests the model until Google's day starts over). */
function perDay(error: any): boolean {
  const details: any[] = Array.isArray(error?.details) ? error.details : [];
  const ids = details.flatMap((d) => (Array.isArray(d?.violations) ? d.violations : [])).map((v: any) => `${v?.quotaId || ''} ${v?.quotaMetric || ''}`);
  return /per ?day|daily/i.test(`${ids.join(' ')} ${error?.message || ''}`);
}

/**
 * Asks for an answer that matches `schema`. `videoSeconds` is the length of the YouTube video among
 * the parts, when there is one: it counts against the day's video allowance once Google accepted it.
 */
export async function geminiJson(parts: GeminiPart[], schema: Record<string, unknown>, opts: { system?: string; timeoutMs?: number; videoSeconds?: number } = {}): Promise<GeminiAnswer> {
  if (!geminiConfigured()) throw new GeminiError('GEMINI_API_KEY is not set on the server', 'key');
  const body = JSON.stringify({
    ...(opts.system ? { systemInstruction: { parts: [{ text: opts.system }] } } : {}),
    contents: [{ parts }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: schema },
  });
  const all = geminiModels();
  // the model that answered last goes first; a resting one is skipped
  const order = lastModel && all.includes(lastModel) ? [lastModel, ...all.filter((m) => m !== lastModel)] : all;
  const now = Date.now();
  const awake = order.filter((m) => (resting.get(m) || 0) <= now);
  if (!awake.length) {
    const retryAt = Math.min(...order.map((m) => resting.get(m) || now));
    throw new GeminiError(`every Gemini model is over its limit until ${new Date(retryAt).toISOString()}`, 'limit', retryAt);
  }
  const failures: string[] = [];
  let inputError: string | undefined;
  for (const model of awake) {
    const t0 = Date.now();
    let status = 0;
    let text = '';
    try {
      today().requests++;
      ({ status, text } = await transport(model, body, opts.timeoutMs ?? 120_000));
    } catch (e) {
      failures.push(`${model}: ${(e as Error).message || 'no answer'}`);
      continue;
    }
    let j: any;
    try {
      j = JSON.parse(text);
    } catch {
      failures.push(`${model}: HTTP ${status}, not JSON`);
      continue;
    }
    if (status === 200) {
      const out = (j?.candidates?.[0]?.content?.parts || []).map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('');
      const blocked = j?.promptFeedback?.blockReason || (j?.candidates?.[0]?.finishReason && !/^(STOP|MAX_TOKENS)$/.test(j.candidates[0].finishReason) ? j.candidates[0].finishReason : undefined);
      if (!out) {
        // Google's own filter refused the input or the answer: for a screening that is a finding, not a failure
        if (blocked) throw new GeminiError(`Google's filter stopped this request (${blocked})`, 'input');
        failures.push(`${model}: an empty answer`);
        continue;
      }
      let json: any;
      try {
        json = JSON.parse(out);
      } catch {
        failures.push(`${model}: the answer is not JSON (${out.slice(0, 60)})`);
        continue;
      }
      if (opts.videoSeconds) today().videoSeconds += opts.videoSeconds;
      lastModel = model;
      lastError = undefined;
      return { json, model, ms: Date.now() - t0, promptTokens: j?.usageMetadata?.promptTokenCount, totalTokens: j?.usageMetadata?.totalTokenCount };
    }
    const err = j?.error || {};
    const msg = `${err.status || status}: ${String(err.message || '').replace(/\s+/g, ' ').slice(0, 200)}`;
    if (status === 401 || status === 403 || (status === 400 && /API key/i.test(String(err.message)))) {
      lastError = `the Gemini key was refused (${msg})`;
      throw new GeminiError(lastError, 'key');
    }
    if (status === 429) {
      const wait = perDay(err) ? nextPacificMidnight() - Date.now() : (retryDelayMs(Array.isArray(err.details) ? err.details : []) ?? 60_000);
      resting.set(model, Date.now() + Math.max(5000, wait));
      failures.push(`${model}: over its limit (${msg})`);
      continue;
    }
    if (status === 400) {
      // this request, not the model's state: another model may still take it (an input kind it does not know)
      inputError = `${model}: ${msg}`;
      failures.push(inputError);
      continue;
    }
    failures.push(`${model}: ${msg}`);
  }
  lastError = failures.join(' | ').slice(0, 500);
  const stillAwake = order.filter((m) => (resting.get(m) || 0) <= Date.now());
  if (!stillAwake.length) throw new GeminiError(lastError, 'limit', Math.min(...order.map((m) => resting.get(m) || Date.now())));
  if (inputError && failures.every((f) => /: (INVALID_ARGUMENT|400)/.test(f))) throw new GeminiError(lastError, 'input');
  throw new GeminiError(lastError, 'busy');
}

/** Tests: replace the network (undefined restores it) and forget the day's use, rests and errors. */
export function setGeminiTransport(t: GeminiTransport | undefined): void {
  transport = t || httpTransport;
  use.day = pacificDay();
  use.requests = 0;
  use.videoSeconds = 0;
  resting.clear();
  lastModel = undefined;
  lastError = undefined;
}
