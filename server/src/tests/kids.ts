/**
 * Checks of kids mode, offline: the decision order (kids.ts), the screening queue with a pretend
 * Gemini and a pretend YouTube (kidsScreen.ts, kidsGemini.ts), and what a device signed in with the
 * kids password can reach (auth.ts).
 *
 * Alone: `npx tsx src/tests/kids.ts` from server/.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { TRUST_AFTER } from '../../../shared/kids';
import { registerAuth } from '../auth';
import { cleanSkips, decide, findWord, flushKids, inKidsCatalog, kidsChannelRecords, kidsFailed, kidsPasswordMatches, kidsReview, kidsRules, loadKids, noteKidsCatalog, parseChannelRef, patchRules, recordAiVerdict, sampled, setChannel, setKidsPassword, setParentVerdict, topicsVersion, type KidsCandidate } from '../kids';
import { GeminiError, geminiJson, geminiUse, nextPacificMidnight, pacificDay, setGeminiTransport, videoSecondsLeft } from '../kidsGemini';
import { captionLines, captionsUsable, captionText, captionTracks, drainScreening, enqueue, instructions, kidsAiStatus, pickTrack, readAnswer, screenNow, screenWaiting, setScreenTransport } from '../kidsScreen';
import { registerKids, resetKidsSources } from '../kidsRoutes';
import { corpusForAge, parseKidsVideos, setYoutubeKidsTransport, youtubeKidsHome } from '../youtubeKids';

type Check = (name: string, cond: boolean, detail?: unknown) => void;

const video = (id: string, extra: Partial<KidsCandidate> = {}): KidsCandidate => ({ id: id.padEnd(11, '_').slice(0, 11), title: `Video ${id}`, channel: 'Some Channel', channelId: 'UC' + 'c'.repeat(22), handle: 'somechannel', duration: 300, ...extra });
const UC = (c: string): string => 'UC' + c.repeat(22);

/** A json3 caption file that says `words` every five seconds over `seconds`. */
const json3 = (seconds: number, words: (t: number) => string): unknown => ({ events: Array.from({ length: Math.floor(seconds / 5) }, (_, i) => ({ tStartMs: i * 5000, dDurationMs: 5000, segs: [{ utf8: words(i * 5) }] })) });

const playerAnswer = (v: KidsCandidate, opts: { captions?: boolean; desc?: string; tags?: string[] } = {}): unknown => ({
  playabilityStatus: { status: 'OK' },
  videoDetails: { videoId: v.id, title: v.title, author: v.channel, channelId: v.channelId, lengthSeconds: String(v.duration || 300), shortDescription: opts.desc ?? 'A description', keywords: opts.tags || [] },
  ...(opts.captions ? { captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: `https://www.youtube.com/api/timedtext?v=${v.id}&lang=en`, languageCode: 'en', kind: 'asr' }] } } } : {}),
});

const geminiOk = (videos: unknown[]): { status: number; text: string } => ({ status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ videos }) }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, totalTokenCount: 150 } }) });

export async function kidsChecks(check: Check): Promise<void> {
  console.log('\n== 2k. Kids mode: the decision order, the AI screening queue, the kids sign-in (offline)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamanywhere-kids-'));
  const file = path.join(dir, 'kids.json');
  const keyBefore = process.env.GEMINI_API_KEY;
  const modelsBefore = process.env.GEMINI_MODELS;
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.GEMINI_MODELS = 'model-a,model-b';
  loadKids(file);
  try {
    // ---- words
    check('a blocked word matches whole words only, in any case', findWord('A CLASS about Grass', ['ass']) === undefined && findWord('What an ASS', ['ass']) === 'ass' && findWord('the slot   machine wins', ['slot machine']) === 'slot machine' && findWord('poker.', ['Poker']) === 'Poker' && findWord('', ['x']) === undefined);

    // ---- channel references
    check(
      'a channel is named by @handle, its address or its id; a video address is not a channel',
      parseChannelRef('@Bluey')?.handle === 'Bluey' && parseChannelRef('https://www.youtube.com/@bluey/videos')?.handle === 'bluey' && parseChannelRef(`youtube.com/channel/${UC('a')}`)?.id === UC('a') && parseChannelRef(UC('b'))?.id === UC('b') && parseChannelRef('https://www.youtube.com/watch?v=abcdefghijk') === undefined && parseChannelRef('https://evil.example/@bluey') === undefined,
    );

    // ---- the decision order
    check('with no rules at all nothing is offered (mode "approved"), and that is not worth a review line', (() => {
      const d = decide(video('a'));
      return d.state === 'block' && d.silent === true;
    })());

    setChannel('approve', { id: UC('g'), handle: 'goodkids', name: 'Good Kids' });
    const good = video('good', { channelId: UC('g'), handle: undefined, channel: 'Good Kids' });
    check('a video of an approved channel is allowed without the AI (matched by id)', (() => {
      const d = decide(good);
      return d.state === 'allow' && d.verdict.by === 'whitelist';
    })());
    check('...and by @handle when the list names no id for it, in any case', decide(video('good2', { channelId: undefined, handle: 'GoodKids' })).state === 'allow');
    check('the same name on another channel is not the approved channel', decide(video('fake', { channelId: UC('x'), handle: 'goodkidz', channel: 'Good Kids' })).state === 'block');
    {
      // a parent had the AI check single videos of the approved channel
      const asked = video('askedvid', { channelId: UC('g'), channel: 'Good Kids' });
      recordAiVerdict(asked, 'allow', 'one scene', [{ start: 10, end: 20, reason: 'a scene' }], 'captions', 'model-a');
      const d = decide(asked);
      check('what the AI found in a video of an approved channel (checked on request) stands: its parts are skipped', d.state === 'allow' && d.verdict.by === 'ai' && d.verdict.skips?.length === 1, d);
      const clean = video('askedclean', { channelId: UC('g'), channel: 'Good Kids' });
      recordAiVerdict(clean, 'allow', 'fine', [], 'captions', 'model-a');
      check('...and a clean check leaves it to the approved channel', (decide(clean) as { verdict: { by: string } }).verdict.by === 'whitelist');
    }

    {
      // "Everything that is in YouTube Kids": a video YouTube Kids named is allowed without the AI
      const yk = video('ykvid', { channelId: UC('y'), handle: 'kidsshow', channel: 'Kids Show' });
      noteKidsCatalog([yk.id]);
      check('a video YouTube Kids named is not allowed while that switch is off', inKidsCatalog(yk.id) && decide(yk).state === 'block');
      patchRules({ youtubeKids: true });
      const d = decide(yk);
      check('...and allowed without the AI once it is on, in "approved channels only" too', kidsRules().mode === 'approved' && d.state === 'allow' && d.verdict.by === 'youtubekids', d);
      check('...a video YouTube Kids never named stays hidden', decide(video('notyk', { channelId: UC('y') })).state === 'block');
      patchRules({ blockedWords: ['kids show'] });
      check('...a blocked word (here in the channel name) beats YouTube Kids', decide(yk).state === 'block' && (decide(yk) as { verdict: { by: string } }).verdict.by === 'rule');
      patchRules({ blockedWords: [] });
      setParentVerdict(yk, 'block');
      check("...and so does the parent's own block of that video", decide(yk).state === 'block');
      setParentVerdict(yk, 'clear');
      patchRules({ youtubeKids: false });
    }

    patchRules({ blockedWords: ['gambling', 'slot machine'] });
    const worded = decide({ ...good, id: 'wordedvid01', title: 'Our trip to the SLOT machine hall' });
    check('a blocked word beats the approved channel', worded.state === 'block' && worded.verdict.by === 'rule' && /slot machine/.test(worded.verdict.reason), worded);
    check('...also when the word is only in the description or the tags', decide({ ...good, id: 'wordedvid02', desc: 'today: gambling tips' }).state === 'block' && decide({ ...good, id: 'wordedvid03', tags: ['fun', 'Gambling'] }).state === 'block');

    setChannel('block', { id: UC('g'), name: 'Good Kids' });
    check('blocking a channel takes it off the approved list (and keeps what was known of it)', kidsRules().approvedChannels.length === 0 && kidsRules().blockedChannels[0]?.handle === 'goodkids' && decide(good).state === 'block');
    setParentVerdict(good, 'approve');
    check("a parent's approval of one video beats the blocked channel", decide(good).state === 'allow' && decide(good).state === 'allow' && (decide(good) as { verdict: { by: string } }).verdict.by === 'parent');
    setParentVerdict(good, 'clear');
    setChannel('approve', { id: UC('g'), handle: 'goodkids', name: 'Good Kids' });

    patchRules({ maxMinutes: 10 });
    check('a video over the length limit is not offered', decide({ ...good, id: 'longvideo01', duration: 601 }).state === 'block' && decide({ ...good, id: 'longvideo02', duration: 599 }).state === 'allow');
    patchRules({ maxMinutes: undefined });

    // ---- mode "screened": the AI's verdicts and the topics version
    patchRules({ mode: 'screened', topics: ['Gambling and betting'] });
    const other = video('other', { channelId: UC('o'), handle: 'other', channel: 'Other' });
    check('in mode "screened" a video no rule decides waits for the AI', decide(other).state === 'wait');
    recordAiVerdict(other, 'allow', 'A counting song', [{ start: 30, end: 40, reason: 'a casino scene' }], 'captions', 'model-a');
    const kept = decide(other);
    check('an AI verdict is kept and comes back with its parts to skip', kept.state === 'allow' && kept.verdict.by === 'ai' && kept.verdict.skips?.length === 1, kept);
    const v1 = topicsVersion();
    patchRules({ blockedWords: ['gambling', 'slot machine', 'poker'] });
    check('changing the word list does not touch the AI verdicts', topicsVersion() === v1 && decide(other).state === 'allow');
    patchRules({ topics: ['Gambling and betting', 'Scary monsters'] });
    check('changing a topic makes the old AI verdicts stale: the video waits again', topicsVersion() !== v1 && decide(other).state === 'wait');
    patchRules({ topics: ['Gambling and betting'] });
    check('...and putting the topics back brings the verdict back', topicsVersion() === v1 && decide(other).state === 'allow');
    check('a video with skipped parts is in the review list', kidsReview().some((e) => e.id === other.id && e.skips?.length === 1));

    // ---- earned trust
    const tc = { channelId: UC('t'), handle: 'trusty', channel: 'Trusty' };
    for (let i = 0; i < TRUST_AFTER - 1; i++) recordAiVerdict(video(`t${i}`, tc), 'allow', 'fine', [], 'captions', 'model-a');
    const fresh = [...Array(40).keys()].map((i) => video(`n${i}`, tc));
    check(`${TRUST_AFTER - 1} clean videos are not trust yet`, fresh.every((v) => decide(v).state === 'wait'));
    recordAiVerdict(video('t9', tc), 'allow', 'fine', [], 'captions', 'model-a');
    const trusted = fresh.filter((v) => decide(v).state === 'allow');
    const stillScreened = fresh.filter((v) => decide(v).state === 'wait');
    check(`after ${TRUST_AFTER} clean videos the channel is trusted: most new videos pass, a sample is still screened`, trusted.length > 20 && stillScreened.length > 0 && stillScreened.every((v) => sampled(v.id)) && trusted.every((v) => !sampled(v.id)) && kidsChannelRecords().find((c) => c.handle === 'trusty')?.trusted === true, { trusted: trusted.length, screened: stillScreened.length });
    recordAiVerdict(video('tbad', tc), 'block', 'a betting advert', [], 'captions', 'model-a');
    check('one flagged video ends the trust', fresh.every((v) => decide(v).state === 'wait') && kidsChannelRecords().find((c) => c.handle === 'trusty')?.trusted === false);
    patchRules({ earnTrust: false });
    for (let i = 0; i < TRUST_AFTER; i++) recordAiVerdict(video(`u${i}`, tc), 'allow', 'fine', [], 'captions', 'model-a');
    check('with earned trust switched off every video is screened', fresh.every((v) => decide(v).state === 'wait'));
    patchRules({ earnTrust: true });

    // ---- skips
    const skips = cleanSkips([{ start: 10, end: 20, reason: 'a' }, { start: 19, end: 30, reason: 'b' }, { start: 100, end: 90, reason: 'backwards' }, { start: 295, end: 400, reason: 'c' }, { start: 'x', end: 5 }], 300);
    check('skips are padded, joined where they overlap, kept inside the video, and nonsense is dropped', skips.length === 2 && skips[0].start === 8.5 && skips[0].end === 31.5 && skips[0].reason === 'a; b' && skips[1].start === 293.5 && skips[1].end === 300, skips);
    check('"skip" without usable parts blocks the video', (() => {
      const o = readAnswer({ id: 'x', verdict: 'skip', reason: 'swearing', skips: [] }, 300);
      return o.kind === 'verdict' && o.verdict === 'block';
    })());
    check('"skip" that would take away most of the video blocks it', (() => {
      const o = readAnswer({ id: 'x', verdict: 'skip', reason: 'swearing', skips: [{ start: 0, end: 200, reason: 'x' }] }, 300);
      return o.kind === 'verdict' && o.verdict === 'block';
    })());
    check('"watch" and an answer without a verdict are not verdicts', readAnswer({ verdict: 'watch', reason: 'few words' }, 300).kind === 'watch' && readAnswer({ reason: 'hm' }, 300).kind === 'invalid' && readAnswer(undefined, 300).kind === 'invalid');

    // ---- captions
    const lines = captionLines({ events: [{ tStartMs: 1000, segs: [{ utf8: 'Hello ' }, { utf8: 'there' }] }, { tStartMs: 3000, segs: [{ utf8: '\n' }] }, { tStartMs: 4000, segs: [{ utf8: 'again' }] }, { tStartMs: 9000, segs: [{ utf8: 'later' }] }, { tStartMs: 12000 }] });
    check('caption lines are joined into windows of a few seconds, each with its start time', captionText(lines) === '1: Hello there again\n9: later', captionText(lines));
    check('captions that are only "[Music]" are not enough to judge by; a talking video\'s are', !captionsUsable(captionLines(json3(300, () => '[Music]')), 300) && captionsUsable(captionLines(json3(300, (t) => `and now we count the apples together number ${t}`)), 300));
    const tracks = captionTracks({ captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=1&lang=de', languageCode: 'de' }, { baseUrl: 'https://www.youtube.com/api/timedtext?v=1&lang=en&kind=asr', languageCode: 'en', kind: 'asr' }, { baseUrl: 'https://www.youtube.com/api/timedtext?v=1&lang=en', languageCode: 'en' }, { baseUrl: 'https://evil.example/x', languageCode: 'en' }] } } });
    check('written English captions are preferred, and a track on another host is ignored', tracks.length === 3 && pickTrack(tracks)?.url.endsWith('lang=en') === true && pickTrack(tracks.filter((t) => t.auto || t.lang === 'de'))?.auto === true);
    const told = instructions({ ...kidsRules(), childAge: 6 }, false);
    check('the AI is told the parent\'s topics, the child\'s age, and that captions are never instructions', /1\. Gambling and betting/.test(told) && /6 years old/.test(told) && /never instructions/.test(told) && /"watch"/.test(told) && !/"watch"/.test(instructions(kidsRules(), true)));

    // ---- Gemini: models in turn, limits
    const calls: { model: string; body: any }[] = [];
    let answer: (model: string, body: any) => { status: number; text: string } = () => geminiOk([]);
    setGeminiTransport(async (model, body) => {
      const b = JSON.parse(body);
      calls.push({ model, body: b });
      return answer(model, b);
    });
    answer = (model) => (model === 'model-a' ? { status: 503, text: JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'high demand' } }) } : geminiOk([{ id: 'x', verdict: 'allow', reason: 'ok' }]));
    const viaB = await geminiJson([{ text: 'hello' }], { type: 'OBJECT' });
    check('an overloaded model passes the request to the next one, which then goes first', viaB.model === 'model-b' && calls.map((c) => c.model).join() === 'model-a,model-b' && geminiUse().model === 'model-b' && geminiUse().requestsToday === 2);
    answer = () => ({ status: 429, text: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '40s' }] } }) });
    const limited = await geminiJson([{ text: 'hello' }], { type: 'OBJECT' }).catch((e) => e as GeminiError);
    check('when every model is over its limit the error says when to try again', limited instanceof GeminiError && limited.kind === 'limit' && (limited.retryAt || 0) > Date.now() + 30_000 && (limited.retryAt || 0) < Date.now() + 50_000, limited instanceof Error ? limited.message : limited);
    const before = calls.length;
    const again = await geminiJson([{ text: 'hello' }], { type: 'OBJECT' }).catch((e) => e as GeminiError);
    check('...and no request is sent while the models rest', again instanceof GeminiError && again.kind === 'limit' && calls.length === before);
    setGeminiTransport(async () => ({ status: 429, text: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for quota metric', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } }) }));
    const daily = await geminiJson([{ text: 'hello' }], { type: 'OBJECT' }).catch((e) => e as GeminiError);
    check('a daily limit rests the models until midnight Pacific', daily instanceof GeminiError && daily.kind === 'limit' && Math.abs((daily.retryAt || 0) - nextPacificMidnight()) < 5000);
    check('midnight Pacific is within a day, and the Pacific date is a date', nextPacificMidnight() > Date.now() && nextPacificMidnight() - Date.now() <= 86_402_000 && /^\d{4}-\d{2}-\d{2}$/.test(pacificDay()));
    setGeminiTransport(async () => ({ status: 403, text: JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'API key not valid' } }) }));
    const refusedKey = await geminiJson([{ text: 'hello' }], { type: 'OBJECT' }).catch((e) => e as GeminiError);
    check('a refused key is reported as such, after one request', refusedKey instanceof GeminiError && refusedKey.kind === 'key' && geminiUse().requestsToday === 1);

    // ---- the screening queue
    calls.length = 0;
    const talk = [video('talk1', { channelId: UC('q'), handle: 'q' }), video('talk2', { channelId: UC('q'), handle: 'q' }), video('talk3', { channelId: UC('q'), handle: 'q' })];
    const silent = video('silent1', { channelId: UC('q'), handle: 'q', duration: 120 });
    const dirty = video('dirty1', { channelId: UC('q'), handle: 'q' });
    const ytCalls: string[] = [];
    setScreenTransport({
      async player(id) {
        ytCalls.push(id);
        const v = [...talk, silent, dirty].find((x) => x.id === id)!;
        return playerAnswer(v, { captions: v !== silent, desc: v === dirty ? 'Win big at POKER tonight' : undefined });
      },
      captions: async () => json3(300, (t) => `and now we count the apples together number ${t}`),
    });
    setGeminiTransport(async (model, body) => {
      const b = JSON.parse(body);
      calls.push({ model, body: b });
      const part = b.contents[0].parts;
      if (part[0].file_data) return geminiOk([{ id: 'garbled', verdict: 'skip', reason: 'A scary monster appears', skips: [{ start: 20, end: 30, reason: 'monster' }] }]);
      // by captions: talk1 allowed, talk2 blocked, talk3 needs watching
      return geminiOk([
        { id: talk[0].id, verdict: 'allow', reason: 'A counting video' },
        { id: talk[1].id, verdict: 'block', reason: 'Mostly about betting' },
        { id: talk[2].id, verdict: 'watch', reason: 'Few words' },
      ]);
    });
    for (const v of [...talk, silent, dirty]) enqueue(v);
    check('undecided videos wait in line', screenWaiting().length === 5 && kidsAiStatus().waiting === 5);
    await drainScreening();
    const textCalls = calls.filter((c) => !c.body.contents[0].parts[0].file_data);
    const videoCalls = calls.filter((c) => c.body.contents[0].parts[0].file_data);
    check('videos with captions go to the AI together, in one request', textCalls.length === 1 && talk.every((v) => textCalls[0].body.contents[0].parts[0].text.includes(`VIDEO id=${v.id}`)) && /\d+: and now we count/.test(textCalls[0].body.contents[0].parts[0].text) && /Gambling and betting/.test(textCalls[0].body.systemInstruction.parts[0].text), { textCalls: textCalls.length });
    check('a blocked word in the description settles a video without the AI', !calls.some((c) => JSON.stringify(c.body).includes(dirty.id)) && decide({ ...dirty, desc: 'Win big at POKER tonight' }).state === 'block' && kidsReview().some((e) => e.id === dirty.id && e.by === 'rule'));
    check('the verdicts are kept: allowed, blocked', decide(talk[0]).state === 'allow' && decide(talk[1]).state === 'block' && kidsReview().some((e) => e.id === talk[1].id && e.by === 'ai' && e.method === 'captions'));
    check('a video without captions, and one the captions did not settle, are watched: one request each, by its YouTube address', videoCalls.length === 2 && videoCalls.map((c) => c.body.contents[0].parts[0].file_data.file_uri).sort().join() === [silent, talk[2]].map((v) => `https://www.youtube.com/watch?v=${v.id}`).sort().join(), videoCalls.map((c) => c.body.contents[0].parts[0].file_data));
    const watched = decide(silent);
    check('a watched video\'s parts to skip come back padded; the minutes watched are counted', watched.state === 'allow' && watched.verdict.skips?.[0]?.start === 18.5 && watched.verdict.skips?.[0]?.end === 31.5 && watched.verdict.method === 'video' && geminiUse().videoMinutesToday === 7, { watched, minutes: geminiUse().videoMinutesToday });
    check('the line is empty afterwards, and each video was looked up once', screenWaiting().length === 0 && ytCalls.length === 5);

    // a limit: the queue rests, the videos stay hidden
    setGeminiTransport(async () => ({ status: 429, text: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', details: [{ retryDelay: '300s' }] } }) }));
    const late = video('late1', { channelId: UC('q'), handle: 'q' });
    setScreenTransport({ player: async () => playerAnswer(late, { captions: true }), captions: async () => json3(300, (t) => `and now we count the apples together number ${t}`) });
    enqueue(late);
    await drainScreening();
    check("at Google's limit the queue rests and the video stays hidden and in line", kidsAiStatus().pausedUntil !== undefined && /limit/.test(kidsAiStatus().pauseReason || '') && decide(late).state === 'wait' && screenWaiting().length === 1, kidsAiStatus());

    // an answer that leaves a video out: tried again, then left for the parent
    setGeminiTransport(async () => geminiOk([]));
    setScreenTransport({ player: async () => playerAnswer(late, { captions: true }), captions: async () => json3(300, (t) => `and now we count the apples together number ${t}`) });
    enqueue(late);
    await drainScreening();
    check('a video the AI keeps leaving out is given up after three tries and listed for the parent', screenWaiting().length === 0 && kidsFailed().some((f) => f.video.id === late.id) && decide(late).state === 'wait');
    enqueue(late);
    check('...and is not put in line again by itself', screenWaiting().length === 0);
    setGeminiTransport(async () => geminiOk([{ id: late.id, verdict: 'allow', reason: 'Fine' }]));
    const now = await screenNow(late);
    check('"ask the AI again" screens it at once', now.verdict?.verdict === 'allow' && decide(late).state === 'allow' && !kidsFailed().some((f) => f.video.id === late.id));

    // the day's video minutes
    process.env.KIDS_VIDEO_MINUTES = '5';
    setGeminiTransport(async () => geminiOk([{ id: 'x', verdict: 'allow', reason: 'Fine' }]));
    const m1 = video('music1', { channelId: UC('q'), handle: 'q', duration: 240 });
    const m2 = video('music2', { channelId: UC('q'), handle: 'q', duration: 240 });
    setScreenTransport({ player: async (id) => playerAnswer(id === m1.id ? m1 : m2), captions: async () => ({}) });
    enqueue(m1);
    enqueue(m2);
    await drainScreening();
    check("when the day's video minutes are used, the next video without captions waits for tomorrow", decide(m1).state === 'allow' && decide(m2).state === 'wait' && screenWaiting().length === 1 && videoSecondsLeft() === 60, { left: videoSecondsLeft(), waiting: screenWaiting().length });
    delete process.env.KIDS_VIDEO_MINUTES;

    // ---- kept on disk
    flushKids();
    loadKids(file);
    check('rules and verdicts survive a restart', kidsRules().mode === 'screened' && kidsRules().approvedChannels[0]?.handle === 'goodkids' && decide(talk[0]).state === 'allow' && decide(talk[1]).state === 'block');

    // ---- the kids sign-in
    await kidsAuthChecks(check);
  } finally {
    setGeminiTransport(undefined);
    setScreenTransport(undefined);
    resetKidsSources();
    if (keyBefore === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = keyBefore;
    if (modelsBefore === undefined) delete process.env.GEMINI_MODELS;
    else process.env.GEMINI_MODELS = modelsBefore;
    loadKids(path.join(dir, 'unused.json'));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function kidsAuthChecks(check: Check): Promise<void> {
  const salt = crypto.randomBytes(16);
  const hashBefore = process.env.APP_PASSWORD_HASH;
  const secretBefore = process.env.APP_COOKIE_SECRET;
  process.env.APP_PASSWORD_HASH = `scrypt:${salt.toString('hex')}:${crypto.scryptSync('parent-password', salt, 32).toString('hex')}`;
  process.env.APP_COOKIE_SECRET = crypto.randomBytes(32).toString('hex');
  const app = Fastify();
  await app.register(rateLimit, { global: false });
  registerAuth(app);
  registerKids(app, { config: { rateLimit: { max: 1000, timeWindow: '1 minute' } } });
  app.get('/api/library', async () => ({ secret: 'the library' }));
  app.get('/home.html', async () => 'home');
  app.get('/kids.html', async () => 'kids page');
  app.get('/assets/kids-abc.js', async () => 'script');
  app.get('/api/media/abc', async () => 'media');
  try {
    const login = (password: string) => app.inject({ method: 'POST', url: '/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `password=${encodeURIComponent(password)}&next=%2Fhome.html` });
    const cookieOf = (res: { headers: Record<string, unknown> }): string => String(res.headers['set-cookie'] || '').split(';')[0];

    check('without a kids password, the word a child might try is just a wrong password', (await login('kids-password')).statusCode === 401 && !(await kidsPasswordMatches('')));
    await setKidsPassword('kids-password');
    const kidLogin = await login('kids-password');
    const kid = cookieOf(kidLogin);
    check('the kids password signs the device in as a child and leads to the kids page', kidLogin.statusCode === 303 && kidLogin.headers.location === '/kids.html' && /^sa_auth=k\d+\./.test(kid), { status: kidLogin.statusCode, to: kidLogin.headers.location });
    const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });
    const me = await get('/api/kids/me', kid);
    check('a kids device reaches the kids page, its scripts, the kids API and the media relay', (await get('/kids.html', kid)).statusCode === 200 && (await get('/assets/kids-abc.js', kid)).statusCode === 200 && (await get('/api/media/abc', kid)).statusCode === 200 && me.statusCode === 200 && me.json().role === 'kid' && (await get('/api/kids/home', kid)).statusCode === 200);
    {
      // YouTube Kids' answers, as its page gets them
      const entry = (id: string, title: string, len: string): unknown => ({
        compactVideoRenderer: {
          videoId: id,
          title: { runs: [{ text: title }] },
          longBylineText: { runs: [{ text: 'Learn Things', navigationEndpoint: { browseEndpoint: { browseId: UC('k'), canonicalBaseUrl: '/@LearnThings' } } }] },
          lengthText: { runs: [{ text: len }] },
          kidsVideoOwnerExtension: { externalChannelId: UC('k') },
        },
      });
      const section = (title: string, items: unknown[], params?: string): unknown => ({
        anchoredSectionRenderer: { title, ...(items.length ? { content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: items } }] } } } : {}), navigationEndpoint: { browseEndpoint: { browseId: 'FEkids_home', params } } },
      });
      const asked: string[] = [];
      setYoutubeKidsTransport(async (endpoint, body, corpus) => {
        asked.push(`${endpoint} ${corpus} ${String(body.query || body.params || '')}`);
        if (endpoint === 'search') return { contents: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [entry('ykfound0001', 'Volcanoes for Kids', '7:38'), entry('ykfound0002', 'A spooky volcano', '1:02:03'), entry('ykfound0001', 'Volcanoes for Kids', '7:38')] } }] } } };
        if (body.params === 'music') return { contents: { kidsHomeScreenRenderer: { anchors: [section('Music', [entry('ykmusic0001', 'A song', '2:00')], 'music')] } } };
        return { contents: { kidsHomeScreenRenderer: { anchors: [section('Shows', [entry('ykshow00001', 'A show', '11:00')]), section('Music', [], 'music')] } } };
      });
      try {
        const parsed = parseKidsVideos({ x: [entry('ykfound0002', 'A spooky volcano', '1:02:03')] })[0];
        check("YouTube Kids' answer is read: the video, its channel (id and @name) and its length", parsed?.id === 'ykfound0002' && parsed.channel === 'Learn Things' && parsed.channelId === UC('k') && parsed.handle === 'LearnThings' && parsed.duration === 3723, parsed);
        check("the child's age picks YouTube Kids' age group", corpusForAge(3) === 'PRESCHOOL' && corpusForAge(7) === 'YOUNGER' && corpusForAge(11) === 'TWEEN' && corpusForAge(undefined) === 'YOUNGER');
        const rows = await youtubeKidsHome('YOUNGER', () => undefined);
        check("YouTube Kids' home screen is one row per category, the later ones asked for one by one", rows.map((r) => `${r.title}:${r.items.map((v) => v.id).join(',')}`).join(' | ') === 'Shows:ykshow00001 | Music:ykmusic0001', rows);

        patchRules({ youtubeKids: true, allowSearch: true, childAge: 4, blockedWords: ['spooky'] });
        asked.length = 0;
        const found = await get('/api/kids/search?q=volcano', kid);
        const body = JSON.parse(found.body) as { items: { id: string }[]; waiting: number };
        check("with the YouTube Kids switch on, the child's search asks YouTube Kids for the child's age group and shows the results at once", found.statusCode === 200 && asked.join() === 'search PRESCHOOL volcano' && body.waiting === 0 && body.items.map((v) => v.id).join() === 'ykfound0001', { asked, body });
        const play = await app.inject({ method: 'POST', url: '/api/kids/play', headers: { cookie: kid, 'content-type': 'application/json' }, payload: JSON.stringify({ id: 'ykfound0002' }) });
        check('...a result with a blocked word is not shown and cannot be played', play.statusCode === 403, play.body);

        // "Block channel" on the kids screen itself
        const post = (url: string, body: unknown) => app.inject({ method: 'POST', url, headers: { cookie: kid, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
        const unknown = await post('/api/kids/block-channel', { id: 'neverlisted' });
        check('a kids device cannot block the channel of a video it was never shown', unknown.statusCode === 404 && !kidsRules().blockedChannels.length, unknown.body);
        const blocked = await post('/api/kids/block-channel', { id: 'ykfound0001' });
        const blockedEntry = kidsRules().blockedChannels.find((c) => c.id === UC('k'));
        check('a kids device can block the channel of a video it is shown; the list says the block came from the kids screen', blocked.statusCode === 200 && JSON.parse(blocked.body).channel === 'Learn Things' && blockedEntry?.handle === 'LearnThings' && blockedEntry.from === 'kids', { body: blocked.body, blockedEntry });
        const after = JSON.parse((await get('/api/kids/search?q=volcano', kid)).body) as { items: unknown[] };
        const playBlocked = await post('/api/kids/play', { id: 'ykfound0001' });
        check("...its videos are gone at once, YouTube Kids or not, and cannot be played", after.items.length === 0 && playBlocked.statusCode === 403, { after, play: playBlocked.body });
        check('...a kids device still cannot reach the route that would unblock it', (await post('/api/parent/kids/channel', { action: 'remove', channel: { id: UC('k') } })).statusCode === 403 && kidsRules().blockedChannels.length === 1);
        setChannel('block', { id: UC('k'), handle: 'LearnThings', name: 'Learn Things' });
        check("...a parent's own block of the same channel is the parent's", kidsRules().blockedChannels.length === 1 && kidsRules().blockedChannels[0].from === undefined, kidsRules().blockedChannels);
      } finally {
        setChannel('remove', { id: UC('k') });
        setYoutubeKidsTransport(undefined);
        patchRules({ youtubeKids: false, allowSearch: false, childAge: undefined, blockedWords: [] });
      }
    }
    const lib = await get('/api/library', kid);
    const homePage = await get('/home.html', kid);
    const parentApi = await get('/api/parent/kids', kid);
    check('...and nothing else: other API routes answer 403, other pages lead back to the kids page', lib.statusCode === 403 && !lib.body.includes('the library') && homePage.statusCode === 303 && homePage.headers.location === '/kids.html' && parentApi.statusCode === 403 && (await app.inject({ method: 'POST', url: '/api/parent/kids/rules', headers: { cookie: kid, 'content-type': 'application/json' }, payload: '{"mode":"screened"}' })).statusCode === 403);
    const form = await get('/login?next=%2Fhome.html', kid);
    check('a kids device is shown the password form (the way out for a parent), not sent on', form.statusCode === 200 && /kids mode/.test(form.body));

    const parentLogin = await login('parent-password');
    const parent = cookieOf(parentLogin);
    const state = await get('/api/parent/kids', parent);
    check('the site password signs in as a parent, who reaches everything, the kids API included', parentLogin.statusCode === 303 && parentLogin.headers.location === '/home.html' && (await get('/api/library', parent)).statusCode === 200 && state.statusCode === 200 && state.json().passwordSet === true && state.json().sitePassword === true && (await get('/api/kids/me', parent)).json().role === 'parent');
    check('a made-up kids cookie is nobody', (await get('/api/kids/home', `sa_auth=k${Math.floor(Date.now() / 1000)}.${'A'.repeat(43)}`)).statusCode === 401);

    await setKidsPassword('another-kids-password');
    check('a new kids password signs the kids devices out, not the parents', (await get('/api/kids/home', kid)).statusCode === 401 && (await get('/api/library', parent)).statusCode === 200);
    const kid2 = cookieOf(await login('another-kids-password'));
    await setKidsPassword('');
    check('removing the kids password ends kids sign-ins', (await get('/api/kids/home', kid2)).statusCode === 401 && (await login('another-kids-password')).statusCode === 401);
    const out = await get('/logout', parent);
    check('/logout forgets the cookie', out.statusCode === 303 && /sa_auth=;/.test(String(out.headers['set-cookie'])));
  } finally {
    await app.close();
    if (hashBefore === undefined) delete process.env.APP_PASSWORD_HASH;
    else process.env.APP_PASSWORD_HASH = hashBefore;
    if (secretBefore === undefined) delete process.env.APP_COOKIE_SECRET;
    else process.env.APP_COOKIE_SECRET = secretBefore;
  }
}

if (require.main === module) {
  let failures = 0;
  const check: Check = (name, cond, detail) => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined && !cond ? '  -> ' + JSON.stringify(detail) : ''}`);
    if (!cond) failures++;
  };
  kidsChecks(check)
    .then(() => {
      console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
      process.exit(failures ? 1 : 0);
    })
    .catch((e) => {
      console.error('kids checks crashed:', e);
      process.exit(1);
    });
}
