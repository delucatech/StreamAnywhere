/**
 * Setup reports: a server being installed somewhere else tells this one how it went.
 *
 * The Windows installer (deploy/windows/install.ps1) ends every run, good or bad, by sending a
 * text report here: the computer, each step's result, the services, the network, the logs. A
 * failed install on a computer nobody can reach from outside is then readable from any browser,
 * instead of someone copying a log file by hand.
 *
 *  - POST /api/setup-report (public: the computer being set up has no sign-in to this site)
 *      body { machine?, stage?, ok?, summary?, report } -> { id, code }
 *  - GET  /api/setup-report?code=XXXXX-XXXXX (public): that one report as text. The code is the
 *      secret: ten random characters, given to the sender only, who shows it on its screen.
 *  - GET  /api/setup-reports (site password): the list, newest first
 *  - GET  /api/setup-reports/<id> (site password): one report as text
 *
 * What a public inbox must not become:
 *  - a place to fill the disk: a report is cut to MAX_BYTES (head and tail kept), only the newest
 *    KEEP are kept, and one address may send six a minute;
 *  - a page: reports are stored and served as plain text (nosniff), never as HTML, and nothing in
 *    them is run or followed. Whoever reads one treats it as what a stranger may have typed.
 *
 * SETUP_REPORTS=0 closes the inbox (404 for all four).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';

export const SETUP_REPORT_PATH = '/api/setup-report';
/** One report at most (the installer sends far less: its own cap is lower) */
export const MAX_BYTES = 900 * 1024;
/** How many reports are kept; the oldest go first */
export const KEEP = 30;
/** No I, O, 0 or 1: the code is read off a screen and typed or said */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 10;

export interface SetupReportMeta {
  id: string;
  /** ISO time the report arrived */
  at: string;
  machine: string;
  stage: string;
  ok: boolean;
  summary: string;
  bytes: number;
  /** The read code, without the dash */
  code: string;
  ip?: string;
}

export interface SetupReportInput {
  machine?: unknown;
  stage?: unknown;
  ok?: unknown;
  summary?: unknown;
  report?: unknown;
}

export function setupReportsDir(): string {
  if (process.env.SETUP_REPORTS_DIR) return process.env.SETUP_REPORTS_DIR;
  const base = process.env.TIKTOK_PROFILE_DIR ? path.dirname(process.env.TIKTOK_PROFILE_DIR) : path.join(os.homedir(), '.streamanywhere');
  return path.join(base, 'setup-reports');
}

/** One line of plain text: no control characters, trimmed, cut to `max` */
function oneLine(v: unknown, max: number): string {
  return String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

/** A text too long for the inbox keeps its start (the summary) and its end (where a failure is) */
export function clip(text: string, max = MAX_BYTES): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  const head = Math.floor(max * 0.25);
  const tail = max - head - 200;
  return buf.subarray(0, head).toString('utf8') + `\n\n[... ${buf.length - head - tail} bytes left out here by the server: the report was ${buf.length} bytes ...]\n\n` + buf.subarray(buf.length - tail).toString('utf8');
}

export function newCode(): string {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

/** What a person typed or pasted, as the stored form ('abcde-fghjk ' -> 'ABCDEFGHJK'); '' when it cannot be a code */
export function normalizeCode(v: unknown): string {
  const s = String(v ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return s.length === CODE_LENGTH && [...s].every((c) => CODE_ALPHABET.includes(c)) ? s : '';
}

/** The code as it is shown: two groups of five */
export function showCode(code: string): string {
  return code.slice(0, 5) + '-' + code.slice(5);
}

function newId(now: Date): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  const stamp = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

/** Every kept report, newest first (ids sort by time) */
export function listSetupReports(dir = setupReportsDir()): SetupReportMeta[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: SetupReportMeta[] = [];
  for (const n of names) {
    if (!n.endsWith('.json') || !ID_RE.test(n.slice(0, -5))) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as SetupReportMeta;
      if (m && m.id === n.slice(0, -5)) out.push(m);
    } catch {
      /* a half-written or damaged entry: not listed */
    }
  }
  return out.sort((a, b) => (a.id < b.id ? 1 : -1));
}

export function readSetupReport(id: string, dir = setupReportsDir()): string | undefined {
  if (!ID_RE.test(id)) return undefined;
  try {
    return fs.readFileSync(path.join(dir, id + '.txt'), 'utf8');
  } catch {
    return undefined;
  }
}

export function findSetupReportByCode(code: string, dir = setupReportsDir()): SetupReportMeta | undefined {
  const want = Buffer.from(normalizeCode(code));
  if (!want.length) return undefined;
  // every entry is compared, in constant time each: how long the answer takes says nothing about a near miss
  let hit: SetupReportMeta | undefined;
  for (const m of listSetupReports(dir)) {
    const have = Buffer.from(String(m.code || ''));
    if (have.length === want.length && crypto.timingSafeEqual(have, want)) hit = hit || m;
  }
  return hit;
}

/** Stores one report and drops the oldest beyond KEEP. Throws when there is no report text. */
export function saveSetupReport(input: SetupReportInput, ip?: string, dir = setupReportsDir(), now = new Date()): SetupReportMeta {
  const raw = typeof input.report === 'string' ? input.report : '';
  if (!raw.trim()) throw new Error('The report is empty');
  const text = clip(raw.replace(/\u0000/g, ''));
  const meta: SetupReportMeta = {
    id: newId(now),
    at: now.toISOString(),
    machine: oneLine(input.machine, 60) || 'unnamed',
    stage: oneLine(input.stage, 80),
    ok: input.ok === true,
    summary: oneLine(input.summary, 300),
    bytes: Buffer.byteLength(text, 'utf8'),
    code: newCode(),
    ...(ip ? { ip } : {}),
  };
  fs.mkdirSync(dir, { recursive: true });
  // the text first: a listed report always has its text
  fs.writeFileSync(path.join(dir, meta.id + '.txt'), text);
  fs.writeFileSync(path.join(dir, meta.id + '.json'), JSON.stringify(meta));
  for (const old of listSetupReports(dir).slice(KEEP)) {
    for (const ext of ['.json', '.txt']) {
      try {
        fs.unlinkSync(path.join(dir, old.id + ext));
      } catch {
        /* gone already */
      }
    }
  }
  return meta;
}

export function setupReportsEnabled(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.SETUP_REPORTS || '');
}

export function registerSetupReports(app: FastifyInstance, dir?: string): void {
  const where = (): string => dir || setupReportsDir();
  const closed = { error: 'Setup reports are switched off on this server' };
  const asText = (reply: { type: (t: string) => unknown; header: (k: string, v: string) => unknown }): void => {
    reply.type('text/plain; charset=utf-8');
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
  };

  // A report's text arrives JSON-escaped (every backslash of a Windows path doubled, every line end
  // two characters), so the request may be far larger than the text it carries.
  app.post<{ Body: SetupReportInput | null }>(SETUP_REPORT_PATH, { config: { rateLimit: { max: 6, timeWindow: '1 minute' } }, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    if (!setupReportsEnabled()) return reply.code(404).send(closed);
    let meta: SetupReportMeta;
    try {
      meta = saveSetupReport(req.body || {}, req.ip, where());
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    req.log[meta.ok ? 'info' : 'warn']({ id: meta.id, machine: meta.machine, stage: meta.stage, ok: meta.ok, bytes: meta.bytes, ip: req.ip }, `setup report received: ${meta.summary || (meta.ok ? 'ok' : 'failed')}`);
    return { id: meta.id, code: showCode(meta.code) };
  });

  app.get<{ Querystring: { code?: string } }>(SETUP_REPORT_PATH, { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!setupReportsEnabled()) return reply.code(404).send(closed);
    const meta = findSetupReportByCode(String(req.query.code || ''), where());
    const text = meta ? readSetupReport(meta.id, where()) : undefined;
    if (!meta || text === undefined) return reply.code(404).send({ error: 'No report has that code (only the newest ' + KEEP + ' are kept)' });
    asText(reply);
    return text;
  });

  // Behind the site password (auth.ts lets only the exact SETUP_REPORT_PATH through)
  app.get(SETUP_REPORT_PATH + 's', async (_req, reply) => {
    if (!setupReportsEnabled()) return reply.code(404).send(closed);
    reply.header('cache-control', 'no-store');
    return { reports: listSetupReports(where()).map((m) => ({ ...m, code: showCode(m.code) })) };
  });

  app.get<{ Params: { id: string } }>(SETUP_REPORT_PATH + 's/:id', async (req, reply) => {
    if (!setupReportsEnabled()) return reply.code(404).send(closed);
    const text = readSetupReport(req.params.id, where());
    if (text === undefined) return reply.code(404).send({ error: 'No such report' });
    asText(reply);
    return text;
  });
}
