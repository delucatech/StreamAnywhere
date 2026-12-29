/**
 * Offline checks of the setup-report inbox (setupReports.ts; run.ts calls setupReportsChecks()):
 * the codes, the cut of an oversized report, what is kept, and the HTTP side behind the real site
 * password hook (what is public and what is not).
 *
 * Alone: `npx tsx src/tests/setupReports.ts` from server/.
 */
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { registerAuth } from '../auth';
import { KEEP, MAX_BYTES, clip, findSetupReportByCode, listSetupReports, newCode, normalizeCode, readSetupReport, registerSetupReports, saveSetupReport, showCode } from '../setupReports';

type Check = (name: string, cond: boolean, detail?: unknown) => void;

export async function setupReportsChecks(check: Check): Promise<void> {
  console.log('\n== 5j. Setup reports (the installer writes back)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-setup-reports-'));
  try {
    // ---- codes
    const code = newCode();
    check('a code is ten characters without I, O, 0 or 1', /^[A-HJ-NP-Z2-9]{10}$/.test(code), code);
    check('a typed code is read whatever its case, dash or spaces', normalizeCode(' ' + showCode(code).toLowerCase() + ' ') === code, normalizeCode(showCode(code).toLowerCase()));
    check('what cannot be a code is no code', normalizeCode('ABCDE-FGHJ') === '' && normalizeCode('ABCDE-FGHJ0') === '' && normalizeCode(undefined) === '');

    // ---- the cut
    const big = 'START' + 'x'.repeat(MAX_BYTES + 50_000) + 'THE-END';
    const cut = clip(big);
    check('an oversized report keeps its start and its end and fits', Buffer.byteLength(cut) <= MAX_BYTES && cut.startsWith('START') && cut.endsWith('THE-END') && cut.includes('left out here by the server'), Buffer.byteLength(cut));
    check('a report that fits is left alone', clip('short') === 'short');

    // ---- the store
    const t0 = Date.UTC(2026, 11, 29, 10, 0, 0);
    const first = saveSetupReport({ machine: 'HOME-PC\r\n<b>', stage: 'services', ok: false, summary: 'the service did not start', report: 'line 1\nline 2' }, '203.0.113.9', dir, new Date(t0));
    check('a report is stored with its facts', first.machine === 'HOME-PC <b>' && first.stage === 'services' && first.ok === false && first.bytes === 13 && first.ip === '203.0.113.9', first);
    check('its text is read back by id and by code', readSetupReport(first.id, dir) === 'line 1\nline 2' && findSetupReportByCode(showCode(first.code), dir)?.id === first.id);
    check('another code finds nothing', findSetupReportByCode(first.code.slice(0, 9) + (first.code.endsWith('A') ? 'B' : 'A'), dir) === undefined);
    check('an id that is not an id reads nothing', readSetupReport('../' + first.id, dir) === undefined && readSetupReport('x', dir) === undefined);
    let threw = '';
    try {
      saveSetupReport({ report: '   ' }, undefined, dir);
    } catch (e) {
      threw = (e as Error).message;
    }
    check('an empty report is refused', threw === 'The report is empty', threw);
    for (let i = 1; i <= KEEP + 2; i++) saveSetupReport({ machine: 'pc' + i, ok: true, report: 'r' + i }, undefined, dir, new Date(t0 + i * 1000));
    const kept = listSetupReports(dir);
    check(`only the newest ${KEEP} are kept, newest first`, kept.length === KEEP && kept[0].machine === 'pc' + (KEEP + 2) && !kept.some((m) => m.id === first.id), { kept: kept.length, newest: kept[0]?.machine });
    check('a dropped report has no files left', readSetupReport(first.id, dir) === undefined && fs.readdirSync(dir).length === KEEP * 2, fs.readdirSync(dir).length);

    // ---- over HTTP, behind the site password
    const saved = { hash: process.env.APP_PASSWORD_HASH, secret: process.env.APP_COOKIE_SECRET, off: process.env.SETUP_REPORTS };
    const salt = crypto.randomBytes(16);
    process.env.APP_PASSWORD_HASH = `scrypt:${salt.toString('hex')}:${crypto.scryptSync('report-test', salt, 32).toString('hex')}`;
    process.env.APP_COOKIE_SECRET = 'setup-reports-check';
    delete process.env.SETUP_REPORTS;
    const http = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-setup-reports-http-'));
    const app = Fastify({ bodyLimit: 64 * 1024 });
    try {
      await app.register(rateLimit, { global: false, timeWindow: '1 minute', max: 1000 });
      registerAuth(app);
      registerSetupReports(app, http);
      await app.ready();

      const sent = await app.inject({ method: 'POST', url: '/api/setup-report', payload: { machine: 'TESLA-SERVER', stage: 'step 4 of 6', ok: false, summary: 'Caddy did not start', report: 'C:\\StreamAnywhere\\logs\n<script>alert(1)</script>\nlast line' } });
      const sj = sent.json() as { id: string; code: string };
      check('sending a report needs no sign-in and answers with an id and a code', sent.statusCode === 200 && /^\d{8}-\d{6}-[0-9a-f]{6}$/.test(sj.id) && /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(sj.code), sent.body.slice(0, 200));

      const byCode = await app.inject({ method: 'GET', url: '/api/setup-report?code=' + sj.code.toLowerCase() });
      check('the code reads the report back without a sign-in, as plain text', byCode.statusCode === 200 && byCode.body.endsWith('last line') && String(byCode.headers['content-type']).startsWith('text/plain') && byCode.headers['x-content-type-options'] === 'nosniff', { status: byCode.statusCode, type: byCode.headers['content-type'] });
      const wrong = await app.inject({ method: 'GET', url: '/api/setup-report?code=AAAAA-AAAAA' });
      const none = await app.inject({ method: 'GET', url: '/api/setup-report' });
      check('a wrong code, or none, reads nothing', wrong.statusCode === 404 && none.statusCode === 404, { wrong: wrong.statusCode, none: none.statusCode });

      const listAnon = await app.inject({ method: 'GET', url: '/api/setup-reports' });
      const oneAnon = await app.inject({ method: 'GET', url: '/api/setup-reports/' + sj.id });
      check('the list and a report by id need the site password', listAnon.statusCode === 401 && oneAnon.statusCode === 401, { list: listAnon.statusCode, one: oneAnon.statusCode });

      const login = await app.inject({ method: 'POST', url: '/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'password=report-test&next=%2F' });
      const cookie = String(login.headers['set-cookie'] || '').split(';')[0];
      const list = await app.inject({ method: 'GET', url: '/api/setup-reports', headers: { cookie } });
      const lj = list.json() as { reports: Array<{ id: string; machine: string; ok: boolean; summary: string; code: string }> };
      check('signed in, the list shows it with its code', list.statusCode === 200 && lj.reports.length === 1 && lj.reports[0].id === sj.id && lj.reports[0].machine === 'TESLA-SERVER' && lj.reports[0].ok === false && lj.reports[0].summary === 'Caddy did not start' && lj.reports[0].code === sj.code, list.body.slice(0, 300));
      const one = await app.inject({ method: 'GET', url: '/api/setup-reports/' + sj.id, headers: { cookie } });
      check('signed in, a report reads by id', one.statusCode === 200 && one.body.includes('<script>alert(1)</script>') && String(one.headers['content-type']).startsWith('text/plain'), one.statusCode);

      const empty = await app.inject({ method: 'POST', url: '/api/setup-report', payload: { machine: 'x' } });
      check('a report without text is refused', empty.statusCode === 400, empty.statusCode);
      const large = await app.inject({ method: 'POST', url: '/api/setup-report', payload: { report: 'y'.repeat(200 * 1024) } });
      check('a report larger than the server\'s usual request limit is taken', large.statusCode === 200, large.statusCode);

      let last = 0;
      for (let i = 0; i < 6; i++) last = (await app.inject({ method: 'POST', url: '/api/setup-report', payload: { report: 'again ' + i } })).statusCode;
      check('the seventh report in a minute from one address is turned away', last === 429, last);

      process.env.SETUP_REPORTS = '0';
      const closedPost = await app.inject({ method: 'POST', url: '/api/setup-report', remoteAddress: '198.51.100.7', payload: { report: 'x' } });
      const closedList = await app.inject({ method: 'GET', url: '/api/setup-reports', headers: { cookie } });
      check('SETUP_REPORTS=0 closes the inbox', closedPost.statusCode === 404 && closedList.statusCode === 404, { post: closedPost.statusCode, list: closedList.statusCode });
    } finally {
      await app.close();
      fs.rmSync(http, { recursive: true, force: true });
      for (const [k, v] of [['APP_PASSWORD_HASH', saved.hash], ['APP_COOKIE_SECRET', saved.secret], ['SETUP_REPORTS', saved.off]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  let failed = 0;
  const check: Check = (name, cond, detail) => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
    if (!cond) {
      failed++;
      if (detail !== undefined) console.log('      ', detail);
    }
  };
  setupReportsChecks(check).then(
    () => process.exit(failed ? 1 : 0),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
