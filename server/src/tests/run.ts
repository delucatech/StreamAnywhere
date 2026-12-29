/**
 * Executable checks (no test framework): `npm test` from the repo root.
 *
 *  1. SSRF / allowlist unit checks (offline)
 *  2. TikTok URL parsing (offline)
 *  3. Proxy Range relay against a public CORS-enabled MP4 (network)
 *  4. Live TikTok resolution + cookie / CORS behaviour of each URL kind (network, TIKTOK_TEST_URL)
 *  5. Concurrent yt-dlp lookups through the warm daemons (network, skipped without yt-dlp)
 *  5b/5c. YouTube direct search: parsing and pages (offline), a real search and the yt-dlp fallback (network)
 *  5f/5g. YouTube direct video lookup: parsing, the visitor id, the viewer's wait (offline), a real video and the yt-dlp fallback (network)
 *  2g/5h. TikTok without a browser: the signer, the guest visit, the comment answer (offline), a real visit + two comment pages (network, skipped without curl_cffi)
 *
 * Network checks are skipped (not failed) when SKIP_NETWORK=1.
 */
import { buildServer } from '../index';
import { mirrorChecks } from './mirror';
import { activityChecks } from './activity';
import { youtubeAvatarChecks } from './youtubeAvatar';
import { setupReportsChecks } from './setupReports';
import { tiktokGuestChecks, tiktokGuestNetworkChecks } from './tiktokGuest';
import { tiktokAccountsChecks } from './tiktokAccounts';
import { kidsChecks } from './kids';
import { setAvatarTransport } from '../youtubeAvatar';
import { hostAllowed, ipIsPrivate, assertSafeUpstream } from '../ssrf';
import { parseTikTokUrl } from '../tiktok';
import { isTikTokAd, itemToFeedItem } from '../feed';
import { entryToFeedItem, isYouTubeUrl, pickAudio, resolveYouTube, searchYouTube, setYouTubeFileCheck, setYouTubeLookupHooks, setYouTubeRoomMaker, setYouTubeSlowInfo, YouTubeError, youtubeSlowLookups, youTubeVideoId } from '../youtube';
import { BUILTIN_CLIENT, directPlayerEnabled, DirectPlayerError, isBotCheck, playability, playerAnswerToInfo, playerInfoDirect, playerRequestBody, setPlayerTransport, validClient, visitorFromPage, youtubePlayerStatus, type PlayerTransport } from '../youtubePlayer';
import { getMedia } from '../mediaStore';
import { clientVersionFromPage, directSearchEnabled, parseDuration, parseSearchAnswer, parseViews, searchDirect, SearchLayoutError, setSearchTransport, videoRendererToEntry, VIDEOS_ONLY, youtubeSearchStatus, type SearchTransport } from '../youtubeSearch';
import { accountFromMenu, parseCookiesText, sapisidHash, toNetscape, YouTubeSessionError } from '../youtubeSession';
import { accountFromAccountsList, parseCompactViews, parseTvFeed, pollCode, requestCode, setTvTransport, tileToEntry, tvAccount, TvAuthError, tvClientFromPage, tvForget, tvHomeFeed, TvLayoutError, tvSignedIn, type TvTransport } from '../youtubeTv';
import { accountFromAnswer, bodyHint, collectCodes, collectFollowStates, embedToFeedItem, followAnswer, friendshipShown, friendshipToState, handleFromQuery, instagramCode, isInstagramUrl, parseCount, parseProfileMeta, planExploreFill, sentAway, uaMetadata, urlExpiry, withFollowStates } from '../instagram';
import { cleanUserAgent, cookiesLookSignedIn, InstagramSessionError, parseInstagramCookies } from '../instagramSession';
import { FACEBOOK_CATEGORIES, INSTAGRAM_CATEGORIES, type FollowState, type UserSummary } from '../../../shared/types';
import { extractReels, facebookVideoId, feedReel, feedVariables, isFacebookUrl, jazoest, pageFromQuery, pageSummary, pageTokens, parseFeedAnswer, planExploreFill as planFacebookFill, playable, reelToFeedItem, slugFromProfileUrl } from '../facebook';
import { accountFromPage, cookieHeaderFor, FacebookSessionError, parseFacebookCookies, slugFromMeRedirect } from '../facebookSession';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Reservoir, expiredSoon } from '../reservoir';
import { lastFeedDir, rememberBatch, resetLastBatches, staleBatch } from '../lastBatch';
import { invalidateJobs, jobsDir, resetJobs, sharedJob } from '../jobs';
import { buildOptions, downloadSourceOf, saveName } from '../downloader';
import { canonicalize, cleanHint, fileExtOf, normalizeUrl } from '../library';
import { ffmpegCandidates, parseFfmpegInfo, pickFfmpeg, planConversion } from '../ffmpeg';
import type { FeedItem } from '../../../shared/types';
import type { FeedResponse } from '../../../shared/types';
import { openUpstream } from '../http';
import { daemonStatus, detectYtDlp, shutdownYtDlp, ytdlpInfo } from '../ytdlp';
import type { LiveTvTry, ResolveResponse } from '../../../shared/types';
import { parseAttrs, parseM3u, parseM3uAsync, cleanChannelName, channelNameKey, countGroups, mergeChannels, qualityOf, splitGroups } from '../livetvM3u';
import { serverPressure } from '../pressure';
import { isParkedError } from '../reservoir';
import { XmltvScanner, nowNext, parseXmltvTime, resolveGuideId } from '../livetvEpg';
import { decryptJson, decryptText, encryptJson, encryptText, useEphemeralLiveTvKey } from '../livetvCrypto';
import { redactUrl } from '../livetvHttp';
import { initTimescales, initVideoCodec, mintToken, pickVariant, playlistSegments, readToken, remuxArgs, rewritePlaylist, segmentStartSec } from '../livetvStream';
import { normalizeXtreamServer, xtreamLiveUrl } from '../livetvXtream';
import { LIVETV_PRESETS } from '../livetvPresets';
import { createTopUpQueue } from '../homeTopUps';
import { headlessExecutable, niceWrapperScript } from '../session';
import { pushTry, rateStream, ratingRank } from '../../../shared/livetvHealth';
import { cancelInboxReads, CancelledError, cancelReads, countOf, inboxReadsInFlight, readsInFlight, sleep as cancellableSleep, tracked as trackedRead } from '../social';

const TEST_MP4 = 'https://mdn.github.io/learning-area/html/multimedia-and-embedding/video-and-audio-content/rabbit320.mp4';
const TIKTOK_URL = process.env.TIKTOK_TEST_URL || 'https://www.tiktok.com/@tiktok/video/7693184538704416031';
const skipNetwork = process.env.SKIP_NETWORK === '1';
// The last good batches of a server running on this machine must not leak into these checks
// (their proxy links belong to that process); the tests keep their own, empty, folder.
process.env.LAST_FEED_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'streamanywhere-last-feed-'));
process.env.JOBS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'streamanywhere-jobs-'));

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  if (!cond) failures++;
}

async function liveTvChecks(): Promise<void> {
  console.log('\n== 1c. Live TV: M3U parsing');
  const m3u = `#EXTM3U url-tvg="https://g.example/epg.xml.gz"
#EXTINF:-1 tvg-id="CNN.us@SD" tvg-logo="https://l.example/cnn.png" group-title="News",CNN (720p) [Geo-blocked]
https://s.example/cnn/index.m3u8
#EXTINF:-1 tvg-id="CNN.us@SD" tvg-chno="12" group-title="News",CNN (720p) [Geo-blocked]
https://s2.example/cnn/index.m3u8
#EXTVLCOPT:http-user-agent=VLC/3
#EXTVLCOPT:http-referrer=https://r.example/
#EXTINF:-1 group-title="Sports, Live",Sports, the channel
http://plain.example/live.ts
#KODIPROP:inputstream.adaptive.license_type=com.widevine.alpha
#EXTINF:-1,Locked
https://drm.example/x.mpd
#EXTGRP:Radio
#EXTINF:-1,Radio One
https://radio.example/one
not-a-url
`;
  const pl = parseM3u(m3u);
  check('channels, guide url, skipped line', pl.channels.length === 5 && pl.epgUrls[0] === 'https://g.example/epg.xml.gz' && pl.skipped === 1, { n: pl.channels.length, epg: pl.epgUrls, skipped: pl.skipped });
  check('attributes, name, logo, number', pl.channels[0].epgId === 'CNN.us@SD' && pl.channels[0].logo === 'https://l.example/cnn.png' && pl.channels[0].group === 'News' && pl.channels[0].name === 'CNN (720p) [Geo-blocked]' && pl.channels[1].number === 12, pl.channels[0]);
  check('same id + name twice -> two distinct stable ids', pl.channels[0].id !== pl.channels[1].id && pl.channels[0].id === parseM3u(m3u).channels[0].id);
  {
    // the yielding parser gives the very same result, chunk boundaries anywhere (also inside a channel's lines)
    const big = m3u.repeat(40);
    const sync = parseM3u(big);
    const a = await parseM3uAsync(big, 3);
    const b = await parseM3uAsync(big, 1500);
    check('parseM3uAsync == parseM3u (chunk of 3 lines and of 1500)', JSON.stringify(a) === JSON.stringify(sync) && JSON.stringify(b) === JSON.stringify(sync) && sync.channels.length === 200, { n: a.channels.length, skipped: a.skipped });
    let ticks = 0;
    const t = setInterval(() => ticks++, 0);
    await parseM3uAsync(m3u.repeat(400), 100);
    clearInterval(t);
    check('parseM3uAsync lets the event loop run between chunks', ticks > 5, { ticks });
  }
  {
    // the codec of a recording from its init segment, and the variant pick by the browser's codecs
    const sizeBox = (type: string, payload: Buffer): Buffer => {
      const b = Buffer.alloc(8);
      b.writeUInt32BE(8 + payload.length, 0);
      b.write(type, 4, 'latin1');
      return Buffer.concat([b, payload]);
    };
    const entry = sizeBox('hev1', Buffer.alloc(78));
    const stsd = sizeBox('stsd', Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), entry]));
    const init = sizeBox('moov', sizeBox('trak', sizeBox('mdia', sizeBox('minf', sizeBox('stbl', stsd)))));
    check('init segment codec: hev1 -> hevc, avc1 -> h264, none -> undefined', initVideoCodec(init) === 'hevc' && initVideoCodec(sizeBox('moov', sizeBox('trak', sizeBox('mdia', sizeBox('minf', sizeBox('stbl', sizeBox('stsd', Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), sizeBox('avc1', Buffer.alloc(78))])))))))) === 'h264' && initVideoCodec(sizeBox('moov', Buffer.alloc(0))) === undefined);
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="hvc1.2.4.L120.90,mp4a.40.2"
hevc720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
avc720.m3u8
`;
    const forH264 = pickVariant(master, 'https://x.example/m.m3u8', undefined, ['h264']);
    const forBoth = pickVariant(master, 'https://x.example/m.m3u8', undefined, ['h264', 'hevc']);
    const noWord = pickVariant(master, 'https://x.example/m.m3u8');
    check('variant pick: H.264 for a browser without HEVC, the heavier HEVC one when it decodes both, H.264 by default', forH264?.codec === 'h264' && forH264.url.endsWith('avc720.m3u8') && forBoth?.codec === 'hevc' && noWord?.codec === 'h264', { forH264, forBoth, noWord });
    const onlyHevc = pickVariant(master.split('\n').slice(0, 3).join('\n') + '\n', 'https://x.example/m.m3u8', undefined, ['h264']);
    check('variant pick: only HEVC variants -> picked anyway, its codec named (the tune answers "unsupported")', onlyHevc?.codec === 'hevc', onlyHevc);
  }
  {
    const p = serverPressure();
    check('server pressure: memory, load and lag figures', p.totalMb > 0 && p.availableMb >= 0 && p.availableMb <= p.totalMb + 1 && p.cpus >= 1 && p.lagMs >= 0 && typeof p.pressure === 'boolean', { ...p });
    check('a parked error is told apart from a failure', isParkedError(Object.assign(new Error('x'), { parked: true })) && !isParkedError(new Error('x')) && !isParkedError(undefined));
  }
  check('VLC options become request headers', pl.channels[2].headers?.['user-agent'] === 'VLC/3' && pl.channels[2].headers?.referer === 'https://r.example/', pl.channels[2].headers);
  check('a comma inside a quoted group stays; the name keeps its comma', pl.channels[2].group === 'Sports, Live' && pl.channels[2].name === 'Sports, the channel', { g: pl.channels[2].group, n: pl.channels[2].name });
  check('license props mark DRM; #EXTGRP groups', pl.channels[3].drm === true && pl.channels[4].group === 'Radio');
  check('clean name drops quality and geo tags', cleanChannelName('CNN HD (720p) [Geo-blocked]') === 'CNN HD' && cleanChannelName('BBC One [Not 24/7]') === 'BBC One');
  check('attrs parser handles unquoted values', parseAttrs('tvg-id=abc group-title="A B"')['group-title'] === 'A B' && parseAttrs('tvg-id=abc')['tvg-id'] === 'abc');
  check('semicolon-joined categories split into groups', JSON.stringify(splitGroups('Animation;Kids ; ;Kids')) === '["Animation","Kids"]' && splitGroups('').length === 0 && splitGroups('News').length === 1, splitGroups('Animation;Kids ; ;Kids'));
  check('group count sees each joined category once', countGroups([{ group: 'Animation;Kids' }, { group: 'Kids' }, { group: 'News' }, { group: '' }]) === 3);
  check('name key drops quality words and punctuation', channelNameKey('CNN HD (720p) [Geo-blocked]') === 'cnn' && channelNameKey('CBS KIRO-TV (1080p)') === 'cbskirotv' && channelNameKey('News 12+ NY') !== channelNameKey('News 12 NY') && channelNameKey('HD') === '' && qualityOf('CNN (1080p)') === '1080p' && qualityOf('CNN') === undefined);
  {
    const e = (key: string, providerId: string, rawName: string, url: string, epgId?: string, groups: string[] = ['News'], drm?: boolean) => ({ key, providerId, name: cleanChannelName(rawName), rawName, url, epgId, groups, drm });
    const merged = mergeChannels([
      e('us:1', 'us', 'CNN (720p)', 'https://a/cnn.m3u8', 'CNN.us@SD'),
      e('us:2', 'us', 'CNN HD (720p) [Geo-blocked]', 'https://b/cnnhd.m3u8', 'CNN.us@HD', ['News', 'General']),
      e('us:3', 'us', 'CBS KUTV (1080p)', 'https://c/kutv.m3u8', 'CBS.us@KUTV', ['General']),
      e('us:4', 'us', 'CBS KIRO-TV (1080p)', 'https://c/kiro.m3u8', 'CBS.us@KIROTV', ['General']),
      e('news:1', 'news', 'CNN (720p)', 'https://a/cnn.m3u8', 'CNN.us@SD'),
      e('news:5', 'news', 'Canal 5 (720p)', 'https://d/c5.m3u8', 'Canal5.mx'),
      e('news:6', 'news', 'Canal 5', 'https://e/c5.m3u8', 'Canal5.uy'),
      e('x:7', 'x', 'Canal 5', 'https://f/c5.m3u8'),
      e('x:8', 'x', 'Canal 5 HD', 'https://f/c5hd.m3u8', undefined, ['Movies'], true),
    ]);
    const cnn = merged.find((c) => c.key === 'us:1');
    check('the same stream from two lists and the HD variant fold into one channel', merged.length === 6 && !!cnn && cnn.sources.length === 2 && cnn.sources[1].key === 'us:2' && cnn.sources[1].quality === '720p' && JSON.stringify(cnn.keys) === '["us:1","us:2","news:1"]', merged.map((c) => `${c.key}:${c.sources.length}/${c.keys.length}`));
    check('the merged channel keeps the first name and the union of groups', cnn?.name === 'CNN' && JSON.stringify(cnn?.groups) === '["News","General"]');
    check('affiliates with different names and same-named channels of different countries stay apart', merged.some((c) => c.key === 'us:3' && c.sources.length === 1) && merged.some((c) => c.key === 'us:4') && merged.some((c) => c.key === 'news:5' && c.sources.length === 1) && merged.some((c) => c.key === 'news:6'));
    const c5 = merged.find((c) => c.key === 'x:7');
    check('without a guide id, the same name merges within one provider; DRM streams come last and mark the channel only when every stream has it', !!c5 && c5.sources.length === 2 && c5.sources[1].key === 'x:8' && c5.sources[1].drm === true && !c5.drm);
  }

  {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const day = 24 * 3600_000;
    const t = (daysAgo: number, ok: boolean, ms?: number): LiveTvTry => ({ at: now - daysAgo * day, ok, ms });
    check('stream rating: untried / one good / one bad', rateStream(undefined, now).rating === 'none' && rateStream([t(1, true, 8000)], now).rating === 'good' && rateStream([t(1, false)], now).rating === 'bad');
    const mixedOk = rateStream([t(5, false), t(4, true, 9000), t(3, false), t(2, true, 7000), t(1, true, 8000)], now);
    check('stream rating: failures among the last tries make it weak; the median start is reported', mixedOk.rating === 'weak' && mixedOk.okCount === 3 && mixedOk.count === 5 && mixedOk.startSec === 8, mixedOk);
    check('stream rating: 4 of 5 with the last one good is good; a slow start is weak', rateStream([t(5, false), t(4, true, 9000), t(3, true, 9000), t(2, true, 7000), t(1, true, 8000)], now).rating === 'good' && rateStream([t(2, true, 40_000), t(1, true, 50_000)], now).rating === 'weak');
    check('stream rating: last failed but half played is weak; mostly failed is bad; old tries do not count', rateStream([t(3, true, 5000), t(2, true, 5000), t(1, false)], now).rating === 'weak' && rateStream([t(3, true, 5000), t(2, false), t(1, false)], now).rating === 'bad' && rateStream([t(20, false)], now).rating === 'none');
    const many = Array.from({ length: 12 }, (_, i) => t(12 - i, true, 1000)).reduce((acc, x) => pushTry(acc, x), [] as LiveTvTry[]);
    check('pushTry keeps the last 10 within 14 days', many.length === 10 && pushTry([t(20, false)], t(0, true)).length === 1 && ratingRank('good') < ratingRank('none') && ratingRank('none') < ratingRank('weak') && ratingRank('weak') < ratingRank('bad'));
  }

  console.log('\n== 1d. Live TV: XMLTV guide');
  const now = Date.parse('2026-10-28T12:00:00Z');
  const xml = `<?xml version="1.0"?><tv>
<channel id="BBC.One.Lon.HD.uk"><display-name lang="en">BBC One Lon HD</display-name></channel>
<channel id="Sky.News.HD.uk"><display-name>Sky News HD</display-name></channel>
<channel id="Other.uk"><display-name>Other</display-name></channel>
<programme start="20261028110000 +0000" stop="20261028123000 +0000" channel="BBC.One.Lon.HD.uk"><title lang="en">Bargain &amp; Hunt</title><desc>Lunchtime <![CDATA[antiques]]></desc><category>Game</category></programme>
<programme start="20261028123000 +0000" stop="20261028130000 +0000" channel="BBC.One.Lon.HD.uk"><title>News at One</title></programme>
<programme start="20261020000000 +0000" stop="20261020010000 +0000" channel="BBC.One.Lon.HD.uk"><title>Too old</title></programme>
<programme start="20261028120000 +0100" stop="20261028130000 +0100" channel="Other.uk"><title>Not wanted</title></programme>
</tv>`;
  const scanner = new XmltvScanner({ ids: new Set(['SkyNews.uk@HD']), names: new Set(['BBC One East Midlands (720p)', 'Sky News']) }, now);
  // fed in awkward pieces, as the network would
  for (let i = 0; i < xml.length; i += 37) scanner.feed(xml.slice(i, i + 37));
  scanner.finish();
  check('time parsing with zone', parseXmltvTime('20261028120000 +0100') === Date.parse('2026-10-28T11:00:00Z') && parseXmltvTime('20261028120000 -0500') === Date.parse('2026-10-28T17:00:00Z'));
  const bbc = scanner.byId['BBC.One.Lon.HD.uk'] || [];
  check('wanted channel kept, old programme dropped, entities / CDATA decoded', bbc.length === 2 && bbc[0].title === 'Bargain & Hunt' && bbc[0].desc === 'Lunchtime antiques' && bbc[0].category === 'Game', bbc);
  check('regional variant resolves to the main listing by word prefix', resolveGuideId(scanner, undefined, 'BBC One East Midlands (720p)') === 'BBC.One.Lon.HD.uk');
  check('name match ignores HD; unmatched stays unmatched', resolveGuideId(scanner, 'SkyNews.uk@HD', 'Sky News') === 'Sky.News.HD.uk' && resolveGuideId(scanner, undefined, 'Nothing Here') === undefined);
  check('unwanted channel not kept', !scanner.byId['Other.uk'] && scanner.programmes === 2);
  const nn = nowNext(bbc, now);
  check('now / next', nn.now?.title === 'Bargain & Hunt' && nn.next?.title === 'News at One', nn);

  console.log('\n== 1e. Live TV: encryption, tokens, playlist rewriting, redaction');
  useEphemeralLiveTvKey();
  const blob = encryptJson({ password: 'hunter2' });
  // tampered in the middle: the last characters of the encoded text can carry unused bits (or already
  // be "xx"), which made a changed ending decrypt all the same once in a while (failed 1 run in ~8)
  const mid = Math.floor(blob.length / 2);
  const tampered = blob.slice(0, mid) + (blob[mid] === 'A' ? 'B' : 'A') + blob.slice(mid + 1);
  check('encrypt / decrypt round trip; tampering fails', decryptJson<{ password: string }>(blob)?.password === 'hunter2' && decryptText(tampered) === undefined && !blob.includes('hunter2'));
  check('random IV for stored blobs, deterministic for tokens', encryptText('a') !== encryptText('a') && encryptText('a', true) === encryptText('a', true));
  const tok = mintToken('http://h.example/live/u/p/1.ts');
  check('segment token round trip, bad token refused', readToken(tok) === 'http://h.example/live/u/p/1.ts' && readToken('v1.x.y.z') === undefined && !/u\/p/.test(tok));
  const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="avc1"\nlow/index.m3u8\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio/index.m3u8"\n`;
  const rm = rewritePlaylist(master, 'http://h.example/live/u/p/main.m3u8', 'k:1');
  check('master: variants and media playlists go to the playlist relay', /\/api\/livetv\/hls\/k%3A1\/p\/v1\.[^\n]+\.m3u8\n/.test(rm) && /URI="\/api\/livetv\/hls\/k%3A1\/p\/v1\./.test(rm) && !rm.includes('h.example'), rm);
  const media = `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.0,\nseg1.ts\n#EXTINF:4.0,\nhttps://cdn.example/seg2.ts\n#EXT-X-ENDLIST\n`;
  const rmedia = rewritePlaylist(media, 'http://h.example/live/u/p/main.m3u8', 'k:1');
  const segs = rmedia.split('\n').filter((l) => l.startsWith('/api/livetv/seg/'));
  check('media: segments, keys and init maps go to the segment relay; absolute URLs kept', segs.length === 2 && readToken(segs[0].split('/').pop()!) === 'http://h.example/live/u/p/seg1.ts' && readToken(segs[1].split('/').pop()!) === 'https://cdn.example/seg2.ts' && (rmedia.match(/URI="\/api\/livetv\/seg\//g) || []).length === 2 && rmedia.includes('#EXT-X-ENDLIST'), rmedia);
  const big = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=96000,CODECS="mp4a.40.2"
audio-only/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x2160,CODECS="hvc1.2.4.L153.b0,mp4a.40.2"
2160/index.m3u8
`;
  const pv = pickVariant(big, 'http://h.example/live/main.m3u8');
  check('variant pick: the best H.264 at or under 1080p / 12 Mbps, not audio-only, not 4K HEVC', pv?.url === 'http://h.example/live/1080/index.m3u8' && pv.program === undefined && pv.resolution === '1080p' && pv.bandwidth === 6000000, pv);
  const rend = `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",URI="audio/en.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aac"\nv0.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="aac"\nv1.m3u8\n`;
  const pr = pickVariant(rend, 'http://h.example/live/main.m3u8');
  check('variant pick: separate audio rendition -> the master and the program index', pr?.url === 'http://h.example/live/main.m3u8' && pr.program === 1, pr);
  check('variant pick: all too big -> the lightest; a media playlist -> none', pickVariant('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=20000000,RESOLUTION=3840x2160\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=15000000,RESOLUTION=3840x2160\nb.m3u8\n', 'http://h.example/x.m3u8')?.url === 'http://h.example/b.m3u8' && pickVariant(media, 'http://h.example/m.m3u8') === undefined);
  const ra = remuxArgs({ url: 'http://h.example/live/main.m3u8', input: 'hls', program: 1, headers: { referer: 'http://r.example/' } }, '/tmp/x').join(' ');
  const rb = remuxArgs({ url: 'http://h.example/live/1.ts', input: 'ts' }, '/tmp/x').join(' ');
  check('recorder args: HLS copies both streams by program with a 30 min window; the sound re-encoded to AAC on both; fragmented MP4 out', / -map p:1 -sn -dn /.test(ra) && / -c:a aac -ac 2 -b:a 128k /.test(ra) && / -hls_list_size 600 /.test(ra) && / -allowed_extensions ALL /.test(ra) && /-headers referer: http:\/\/r.example\//.test(ra) && / -map 0:v:0\? -map 0:a:0\? /.test(rb) && / -c:a aac /.test(rb) && !/allowed_extensions/.test(rb) && / -hls_segment_type fmp4 -hls_fmp4_init_filename S*init.mp4 /.test(rb) && /seg%05d\.m4s/.test(rb), { ra, rb });
  // the recording's boxes: init (moov/trak/tkhd+mdhd) and a segment (moof/traf/tfhd+tfdt)
  const box = (type: string, ...parts: Buffer[]): Buffer => {
    const body = Buffer.concat(parts);
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(body.length + 8, 0);
    hdr.write(type, 4, 'latin1');
    return Buffer.concat([hdr, body]);
  };
  const u32 = (...v: number[]): Buffer => {
    const b = Buffer.alloc(v.length * 4);
    v.forEach((x, i) => b.writeUInt32BE(x, i * 4));
    return b;
  };
  const trak = (id: number, timescale: number): Buffer => box('trak', box('tkhd', u32(0, 0, 0, id, 0, 0)), box('mdia', box('mdhd', u32(0, 0, 0, timescale, 0))));
  const init = Buffer.concat([box('ftyp', Buffer.from('iso5')), box('moov', box('mvhd', u32(0)), trak(1, 90000), trak(2, 48000))]);
  const ts = initTimescales(init);
  check('init segment: track timescales', ts.get(1) === 90000 && ts.get(2) === 48000, [...ts]);
  const seg = Buffer.concat([box('styp', Buffer.from('msdh')), box('moof', box('mfhd', u32(0, 7)), box('traf', box('tfhd', u32(0x20000, 1)), box('tfdt', u32(0, 90000 * 12)), box('trun', u32(0)))), box('mdat', Buffer.alloc(10))]);
  check('segment: start from the first fragment tfdt', segmentStartSec(seg, ts) === 12 && segmentStartSec(seg.subarray(0, 40), ts) === undefined);
  const plSegs = playlistSegments('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:3.000,\nseg00007.m4s\n#EXTINF:2.500,\nseg00008.m4s\n');
  check('playlist: segments and durations', plSegs.length === 2 && plSegs[1].name === 'seg00008.m4s' && plSegs[1].duration === 2.5, plSegs);
  check('redaction: xtream path, query secrets, known strings', redactUrl('http://h.example:8080/live/mario/s3cret/12.ts') === 'http://h.example:8080/live/***/***/12.ts' && redactUrl('http://h.example/get.php?username=mario&password=s3cret&type=m3u') === 'http://h.example/get.php?username=***&password=***&type=m3u' && redactUrl('error about s3cret here', ['s3cret']) === 'error about *** here');

  console.log('\n== 1f. Live TV: Xtream');
  check('server normalization', normalizeXtreamServer('host.example:8080/player_api.php?username=a') === 'http://host.example:8080' && normalizeXtreamServer('https://host.example/get.php') === 'https://host.example' && normalizeXtreamServer('http://host.example/sub/') === 'http://host.example/sub');
  check('live url', xtreamLiveUrl({ server: 'http://h.example:8080', username: 'u', password: 'p' }, 12, 'm3u8') === 'http://h.example:8080/live/u/p/12.m3u8');
  let bad = '';
  try {
    normalizeXtreamServer('ftp://x');
  } catch (e) {
    bad = (e as Error).message;
  }
  check('bad scheme refused', /http/.test(bad));
  check('presets have distinct ids and https urls', new Set(LIVETV_PRESETS.map((p) => p.id)).size === LIVETV_PRESETS.length && LIVETV_PRESETS.every((p) => p.url.startsWith('https://')));
}

async function offline(): Promise<void> {
  console.log('\n== 1. allowlist / SSRF');
  check('wildcard suffix matches subdomain', hostAllowed('v16m-default.tiktokcdn-us.com', ['*.tiktokcdn-us.com']));
  check('wildcard suffix rejects bare domain lookalike', !hostAllowed('eviltiktokcdn-us.com', ['*.tiktokcdn-us.com']));
  check('exact host', hostAllowed('mdn.github.io', ['mdn.github.io']) && !hostAllowed('x.mdn.github.io', ['mdn.github.io']));
  check('private ipv4 detection', ipIsPrivate('10.1.2.3') && ipIsPrivate('127.0.0.1') && ipIsPrivate('169.254.169.254') && ipIsPrivate('172.16.0.1') && !ipIsPrivate('8.8.8.8'));
  check('private ipv6 detection', ipIsPrivate('::1') && ipIsPrivate('fe80::1') && ipIsPrivate('::ffff:192.168.1.1') && !ipIsPrivate('2606:4700::1111'));
  for (const [u, code] of [
    ['http://mdn.github.io/x.mp4', 'bad_scheme'],
    ['https://127.0.0.1/x.mp4', 'host_not_allowed'],
    ['https://localhost/x.mp4', 'host_not_allowed'],
    ['https://evil.example/x.mp4', 'host_not_allowed'],
    ['https://user:pw@mdn.github.io/x.mp4', 'bad_url'],
  ] as const) {
    let got = 'ok';
    try {
      await assertSafeUpstream(u, ['mdn.github.io']);
    } catch (e) {
      got = (e as { code?: string }).code || 'error';
    }
    check(`rejects ${u}`, got === code, got);
  }
  let litIp = 'ok';
  try {
    await assertSafeUpstream('https://10.0.0.1/x.mp4', ['*']);
  } catch (e) {
    litIp = (e as { code?: string }).code || 'error';
  }
  check('rejects literal private IP even with * allowlist', litIp === 'private_ip', litIp);

  console.log('\n== 2. TikTok URL parsing');
  check('canonical video url', parseTikTokUrl('https://www.tiktok.com/@tiktok/video/7693184538704416031?lang=en').videoId === '7693184538704416031');
  check('embed url', parseTikTokUrl('https://www.tiktok.com/embed/v2/7693184538704416031').videoId === '7693184538704416031');
  check('short link flagged', parseTikTokUrl('https://vm.tiktok.com/ZMabc123/').isShortLink === true);
  check('t/ short link flagged', parseTikTokUrl('https://www.tiktok.com/t/ZTabc123/').isShortLink === true);
  let photoErr = '';
  try {
    parseTikTokUrl('https://www.tiktok.com/@x/photo/7000000000000000000');
  } catch (e) {
    photoErr = (e as { code?: string }).code || '';
  }
  check('photo posts rejected', photoErr === 'unsupported_photo', photoErr);

  console.log('\n== 3. feed item conversion (offline)');
  const rawItem = {
    id: '7000000000000000001',
    desc: 'hello',
    createTime: 1791400000,
    author: { id: '1', uniqueId: 'someone', nickname: 'Some One', avatarThumb: 'https://p16.example/a.jpg' },
    stats: { playCount: 10, diggCount: 2, commentCount: 1, shareCount: 0 },
    music: { title: 'original sound' },
    video: {
      duration: 12,
      width: 576,
      height: 1024,
      cover: 'https://p16.example/c.jpg',
      bitrateInfo: [
        { GearName: 'adapt_540_1', CodecType: 'h265_hvc1', Bitrate: 900000, PlayAddr: { UrlList: ['https://v16-webapp-prime.us.tiktok.com/video/a?expire=1791500000', 'https://www.tiktok.com/aweme/v1/play/?file_id=a'] } },
        { GearName: 'normal_540_0', CodecType: 'h264', Bitrate: 1200000, PlayAddr: { UrlList: ['https://v16-webapp-prime.us.tiktok.com/video/b?expire=1791500000', 'https://www.tiktok.com/aweme/v1/play/?file_id=b'] } },
      ],
    },
  };
  const fi = itemToFeedItem(rawItem, { cookieHeader: 'tt_chain_token=x', referer: 'https://www.tiktok.com/explore' });
  check('feed item built', Boolean(fi), fi && fi.id);
  if (fi) {
    check('H.264 format sorted first', fi.formats[0].codec === 'h264' && fi.formats[0].id === 'normal_540_0', fi.formats.map((f) => f.id));
    check('direct (redirect) + proxy URLs present', fi.formats[0].directKind === 'redirect' && /^\/api\/media\//.test(fi.formats[0].proxyUrl || ''), fi.formats[0]);
    check('expiry parsed from the cookie-bound URL', fi.formats[0].expiresAt === 1791500000, fi.formats[0].expiresAt);
    check('author / stats / music mapped', fi.author.uniqueId === 'someone' && fi.stats.plays === 10 && fi.music === 'original sound', { author: fi.author, stats: fi.stats });
    check('canonical URL', fi.canonicalUrl === 'https://www.tiktok.com/@someone/video/7000000000000000001', fi.canonicalUrl);
  }
  check('item without video is skipped', itemToFeedItem({ id: '1' }) === undefined);
  check('item without any URL is skipped', itemToFeedItem({ id: '1', video: { bitrateInfo: [{ GearName: 'x', PlayAddr: { UrlList: [] } }] } }) === undefined);
  check('ad items are skipped (isAd, isSponsored, adInfo); a paid partnership is kept', itemToFeedItem({ ...rawItem, isAd: true }) === undefined && itemToFeedItem({ ...rawItem, isSponsored: true }) === undefined && itemToFeedItem({ ...rawItem, adInfo: { adId: '1' } }) === undefined && isTikTokAd({ ...rawItem, isAd: false, adInfo: {} }) === false && itemToFeedItem({ ...rawItem, isAd: false, brandedContent: true }) !== undefined);

  console.log('\n== 4. feed reservoir (offline)');
  await reservoirChecks();
  await jobChecks();

  console.log('\n== 5. YouTube (offline)');
  check('youtube urls recognised', isYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ') && isYouTubeUrl('https://youtu.be/dQw4w9WgXcQ') && isYouTubeUrl('https://m.youtube.com/shorts/4wVIjM5Jczs') && !isYouTubeUrl('https://www.tiktok.com/@x/video/1'));
  check('video id from watch / shorts / youtu.be / embed', youTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1') === 'dQw4w9WgXcQ' && youTubeVideoId('https://www.youtube.com/shorts/4wVIjM5Jczs') === '4wVIjM5Jczs' && youTubeVideoId('https://youtu.be/dQw4w9WgXcQ?si=x') === 'dQw4w9WgXcQ' && youTubeVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ') === 'dQw4w9WgXcQ');
  check('no id for a channel or playlist url', youTubeVideoId('https://www.youtube.com/@MrBeast/shorts') === undefined && youTubeVideoId('https://www.youtube.com/playlist?list=PL123') === undefined);
  const flat = entryToFeedItem({
    id: 'rFZHOHl-L8A',
    title: 'lofi hip hop radio',
    url: 'https://www.youtube.com/watch?v=rFZHOHl-L8A',
    channel: 'Lofi Girl',
    channel_id: 'UCSJ4gkVC6NrvII8umztf0Ow',
    uploader_url: 'https://www.youtube.com/@LofiGirl',
    view_count: 14533130,
    duration: 3882,
    thumbnails: [
      { url: 'https://i.ytimg.com/vi/x/hq720.jpg?a', width: 360, height: 202 },
      { url: 'https://i.ytimg.com/vi/x/hq720.jpg?b', width: 720, height: 404 },
    ],
  });
  check('flat search entry -> feed item', Boolean(flat) && flat!.canonicalUrl === 'https://www.youtube.com/watch?v=rFZHOHl-L8A' && flat!.author.uniqueId === 'LofiGirl' && flat!.author.nickname === 'Lofi Girl' && flat!.stats.plays === 14533130 && flat!.duration === 3882 && flat!.formats.length === 0, flat);
  check('largest thumbnail chosen', flat?.cover === 'https://i.ytimg.com/vi/x/hq720.jpg?b', flat?.cover);
  const short = entryToFeedItem({ id: '4wVIjM5Jczs', title: 'cat', url: 'https://www.youtube.com/shorts/4wVIjM5Jczs', view_count: 3600000, thumbnails: [{ url: 'p', width: 405, height: 720 }, { url: 'l', width: 1280, height: 720 }] });
  check('thin shorts entry kept (author unknown), portrait thumbnail preferred', Boolean(short) && short!.author.uniqueId === undefined && short!.cover === 'p', short);
  check('live and invalid entries skipped', entryToFeedItem({ id: 'rFZHOHl-L8A', live_status: 'is_live' }) === undefined && entryToFeedItem({ id: 'nope' }) === undefined);
  const audio = pickAudio([
    { format_id: '139-20', url: 'u', vcodec: 'none', acodec: 'mp4a.40.5', protocol: 'https', abr: 49, format_note: 'English (US) original (default), low' },
    { format_id: '140-3', url: 'u', vcodec: 'none', acodec: 'mp4a.40.2', protocol: 'https', abr: 129.7, format_note: 'Spanish (US), medium' },
    { format_id: '140-20', url: 'u', vcodec: 'none', acodec: 'mp4a.40.2', protocol: 'https', abr: 129.7, format_note: 'English (US) original (default), medium' },
    { format_id: '140-20-drc', url: 'u', vcodec: 'none', acodec: 'mp4a.40.2', protocol: 'https', abr: 129.7, format_note: 'English (US) original (default), medium, DRC' },
    { format_id: '251', url: 'u', vcodec: 'none', acodec: 'opus', protocol: 'https', abr: 140 },
  ]);
  check('audio: original language at 128 kbps, no DRC, never opus', audio?.format_id === '140-20', audio?.format_id);
  check('audio: plain 140 wins over 139', pickAudio([{ format_id: '139', url: 'u', vcodec: 'none', acodec: 'mp4a.40.5', protocol: 'https', abr: 49 }, { format_id: '140', url: 'u', vcodec: 'none', acodec: 'mp4a.40.2', protocol: 'https', abr: 129 }])?.format_id === '140');

  console.log('\n== 6. YouTube sign-in: cookie text (offline)');
  const netscape = [
    '# Netscape HTTP Cookie File',
    '.youtube.com\tTRUE\t/\tTRUE\t1790000000\tSAPISID\tabc/def',
    '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1790000000\tSID\tsid-value',
    '.youtube.com\tTRUE\t/\tFALSE\t0\tPREF\ttz=UTC',
    '.example.com\tTRUE\t/\tFALSE\t0\tother\tx',
    '.google.com\tTRUE\t/\tTRUE\t1790000000\tHSID\thsid',
  ].join('\n');
  const parsed = parseCookiesText(netscape);
  check('netscape: youtube/google kept, other sites dropped, HttpOnly marked', parsed.cookies.length === 4 && parsed.cookies.find((c) => c.name === 'SID')?.httpOnly === true && parsed.cookies.find((c) => c.name === 'SAPISID')?.value === 'abc/def' && parsed.warnings.length === 1, parsed);
  const back = toNetscape(parsed.cookies);
  check('round trip keeps the HttpOnly prefix and session cookies', back.includes('#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1790000000\tSID\tsid-value') && back.includes('\t0\tPREF\ttz=UTC') && parseCookiesText(back).cookies.length === 4);
  const json = JSON.stringify([
    { domain: '.youtube.com', name: '__Secure-3PAPISID', value: 'v', path: '/', secure: true, httpOnly: false, expirationDate: 1790000000.5 },
    { domain: '.youtube.com', name: 'LOGIN_INFO', value: 'l', path: '/', secure: true, httpOnly: true, session: true },
  ]);
  const fromJson = parseCookiesText(json);
  check('json export of a cookie extension', fromJson.cookies.length === 2 && fromJson.cookies[0].expires === 1790000000 && fromJson.cookies[1].httpOnly && fromJson.cookies[1].expires === 0, fromJson);
  const header = parseCookiesText('Cookie: SID=a; SAPISID=b; __Secure-3PAPISID=b; PREF=f6=8');
  check('cookie header line', header.cookies.length === 4 && header.cookies.every((c) => c.domain === '.youtube.com') && header.cookies.find((c) => c.name === 'PREF')?.value === 'f6=8');
  const googleOnly = parseCookiesText('.google.com\tTRUE\t/\tTRUE\t0\tSAPISID\tg\n.google.com\tTRUE\t/\tTRUE\t0\tSID\ts\n.google.com\tTRUE\t/\tTRUE\t0\tNID\tn');
  check('google.com-only export: account cookies copied to youtube.com', googleOnly.cookies.filter((c) => c.domain === '.youtube.com').map((c) => c.name).sort().join() === 'SAPISID,SID' && googleOnly.warnings.length === 1, googleOnly);
  for (const [label, text, status] of [
    ['empty text', '   ', 400],
    ['no cookies at all', 'hello world', 400],
    ['no sign-in cookie', '.youtube.com\tTRUE\t/\tFALSE\t0\tPREF\tx', 400],
  ] as const) {
    let got = 0;
    try {
      parseCookiesText(text);
    } catch (e) {
      got = e instanceof YouTubeSessionError ? e.status : -1;
    }
    check(`rejects ${label}`, got === status, got);
  }
  const hash = sapisidHash('abc', 1700000000000);
  check('SAPISIDHASH format', /^SAPISIDHASH 1700000000_[0-9a-f]{40}$/.test(hash), hash);
  const menuIn = { responseContext: { mainAppWebResponseContext: { loggedOut: false } }, actions: [{ openPopupAction: { popup: { multiPageMenuRenderer: { header: { activeAccountHeaderRenderer: { accountName: { simpleText: 'Mario' }, channelHandle: { simpleText: '@mario' }, accountPhoto: { thumbnails: [{ url: 's' }, { url: 'l' }] } } } } } } }] };
  const acc = accountFromMenu(menuIn);
  check('account menu: name, handle, largest avatar', acc.loggedIn && acc.name === 'Mario' && acc.handle === 'mario' && acc.avatar === 'l', acc);
  const out = accountFromMenu({ responseContext: { mainAppWebResponseContext: { loggedOut: true } }, actions: [] });
  check('account menu: signed out', out.ok && !out.loggedIn, out);

  console.log('\n== 7b. Facebook (offline)');
  check('facebook urls recognised', isFacebookUrl('https://www.facebook.com/reel/2221590032033460') && isFacebookUrl('https://fb.watch/abc123/') && isFacebookUrl('https://m.facebook.com/9gag/reels/') && isFacebookUrl('https://web.facebook.com/watch/?v=1') && !isFacebookUrl('https://www.instagram.com/reel/x/') && !isFacebookUrl('https://notfacebook.com/reel/1'));
  check('video id from reel / watch / page-videos urls', facebookVideoId('https://www.facebook.com/reel/2221590032033460') === '2221590032033460' && facebookVideoId('https://www.facebook.com/reel/2221590032033460/?mibextid=x') === '2221590032033460' && facebookVideoId('https://www.facebook.com/watch/?v=2221590032033460') === '2221590032033460' && facebookVideoId('https://www.facebook.com/9gag/videos/my-knees-could-never/2221590032033460/') === '2221590032033460' && facebookVideoId('https://www.facebook.com/9gag/videos/2221590032033460') === '2221590032033460' && facebookVideoId('https://www.facebook.com/9gag/reels/') === undefined && facebookVideoId('https://fb.watch/abc123/') === undefined);
  check('page from the search box', pageFromQuery('@9gag') === '9gag' && pageFromQuery('LADbible') === 'LADbible' && pageFromQuery('https://www.facebook.com/9gag/reels/') === '9gag' && pageFromQuery('https://www.facebook.com/profile.php?id=100064681269092') === '100064681269092' && pageFromQuery('https://www.facebook.com/reel/2221590032033460') === undefined && pageFromQuery('funny cats') === undefined && pageFromQuery('reel') === undefined);
  check('slug of an owner url', slugFromProfileUrl('https://www.facebook.com/9gag') === '9gag' && slugFromProfileUrl('https://www.facebook.com/profile.php?id=123456789') === '123456789' && slugFromProfileUrl(undefined, '123456789') === '123456789' && slugFromProfileUrl('https://www.facebook.com/reel/1', 'x') === undefined);
  // The records a Page's Reels tab carries (shape measured 2026-10-15), spread over two JSON scripts like Facebook does.
  const story = (id: string, caption: string, created: number, feedback: string, plays: string) => ({ node: { __typename: 'Story', short_form_video_context: { video: { id, __typename: 'Video', playable_duration_in_ms: 63402, owner: { __typename: 'User', id: '100064681269092' } }, playback_video: { aspect_ratio: 0.5625, height: 1920, width: 1080, length_in_second: 63.402, id, thumbnailImage: { uri: `https://scontent/${id}.jpg` }, preferred_thumbnail: { image: { uri: `https://scontent/${id}-pref.jpg` } } }, video_owner: { __typename: 'User', id: '100064681269092', name: '9GAG', is_verified: true, url: 'https://www.facebook.com/9gag', displayPicture: { uri: 'https://scontent/avatar.jpg' } }, track_title: '9GAG · Original audio', play_count_reduced: plays }, creation_time: created, feedback: { id: feedback }, message: { text: caption } } });
  const delivery = (id: string) => ({ __typename: 'Video', id, width: 1080, height: 1920, length_in_second: 63.402, videoDeliveryLegacyFields: { browser_native_hd_url: `https://video-hou1-1.xx.fbcdn.net/o1/v/${id}-hd.mp4?oe=6AD6CD6F&bitrate=1`, browser_native_sd_url: `https://video-hou1-1.xx.fbcdn.net/o1/v/${id}-sd.mp4?oe=6AD6CD6F`, id } });
  const script1 = JSON.stringify({ require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: [['RelayPrefetchedStreamCache', 'next', [], ['x', { __bbox: { result: { data: { user: { profile_reels: { edges: [{ cursor: 'c1', ...story('2221590032033460', 'My knees could never #9gag', 1791912781, 'fb1', '230K') }, { cursor: 'c2', ...story('1642273920789459', 'He is so proud #9gag', 1791675182, 'fb2', '2.2M') }], page_info: { end_cursor: 'c2', has_next_page: true } } }, viewer: {} } }, dash_manifest_xml_string: '<MPD/>' } }]]] } }]]] });
  const script2 = JSON.stringify({ require: [['RelayPrefetchedStreamCache', 'next', [], ['y', { __bbox: { result: { data: { attachments: [{ media: delivery('2221590032033460') }, { media: delivery('1642273920789459') }], feedbacks: [{ id: 'fb1', total_comment_count: 18 }, { id: 'fb2', total_comment_count: 123 }] } } } }]]], define: [['CurrentUserInitialData', [], { ACCOUNT_ID: '0', USER_ID: '0', NAME: '' }, 270]] });
  const pageHtml = `<!DOCTYPE html><html><head><title>9GAG Reels</title><meta property="og:description" content="9GAG Reels. 39,783,806 followers &#xb7; 598,231 talking about this. 9GAG is fun." /></head><body><script type="application/json" data-sjs>${script1}</script><script type="application/json" data-sjs>${script2}</script><script type="application/json" data-sjs>{"other":1}</script></body></html>`;
  const fbPage = extractReels(pageHtml);
  const r0 = fbPage.reels[0];
  check('reels tab: two reels joined from story + delivery + feedback records, in page order', fbPage.reels.length === 2 && r0?.id === '2221590032033460' && fbPage.reels[1].id === '1642273920789459' && r0.hdUrl!.includes('-hd.mp4') && r0.sdUrl!.includes('-sd.mp4') && r0.caption === 'My knees could never #9gag' && r0.createdAt === 1791912781 && r0.plays === 230000 && r0.comments === 18 && r0.width === 1080 && r0.height === 1920 && r0.duration === 63.402 && r0.cover === 'https://scontent/2221590032033460-pref.jpg' && r0.music === '9GAG · Original audio' && r0.owner.slug === '9gag' && r0.owner.name === '9GAG' && r0.owner.verified === true && fbPage.reels[1].plays === 2200000 && fbPage.reels[1].comments === 123, fbPage.reels);
  check('reels tab: title, has more, guest viewer, not a login wall', fbPage.title === '9GAG Reels' && fbPage.hasMore === true && fbPage.viewer.id === '0' && !fbPage.loginWall && !fbPage.notAvailable);
  const fbSummary = pageSummary('9GAG', fbPage);
  check('page summary: name from the title, followers from the description, owner from the reels', fbSummary.nickname === '9GAG' && fbSummary.followers === 39783806 && fbSummary.uniqueId === '9gag' && fbSummary.id === '100064681269092' && fbSummary.avatar === 'https://scontent/avatar.jpg' && fbSummary.verified === true, fbSummary);
  check('not available page', extractReels('<html><head><title>Facebook</title></head><body><script type="application/json">{"a":{"title":"This content isn\'t available right now"}}</script></body></html>').notAvailable === true);
  const reelPage = extractReels(`<html><head><title>Facebook</title><meta property="og:title" content="230K views &#xb7; 548 reactions | My knees | 9GAG" /></head><body><script type="application/json">${script1}</script><script type="application/json">${script2}</script></body></html>`);
  check("reel page: the og:title's views and reactions go to the page's own reel", reelPage.reels[0].plays === 230000 && reelPage.reels[0].likes === 548 && reelPage.reels[1].likes === undefined, reelPage.reels.map((r) => [r.plays, r.likes]));
  const fbItem = reelToFeedItem(r0);
  check('reel -> feed item: author slug, stats, hd then sd, direct + proxy urls, expiry from oe=', fbItem.id === '2221590032033460' && fbItem.author.uniqueId === '9gag' && fbItem.author.nickname === '9GAG' && fbItem.stats.plays === 230000 && fbItem.stats.comments === 18 && fbItem.formats.length === 2 && fbItem.formats[0].id === 'hd' && fbItem.formats[0].codec === 'h264' && fbItem.formats[0].directUrl!.includes('-hd.mp4') && /^\/api\/media\//.test(fbItem.formats[0].proxyUrl || '') && fbItem.formats[0].expiresAt === 0x6ad6cd6f && fbItem.formats[0].upstreamHost === 'video-hou1-1.xx.fbcdn.net' && fbItem.canonicalUrl === 'https://www.facebook.com/reel/2221590032033460', fbItem);
  check('playable: a url that runs out within the margin is not', playable(r0, 0x6ad6cd6f * 1000 - 3600_000) && !playable(r0, 0x6ad6cd6f * 1000 - 60_000) && !playable({ id: '1', owner: {} }));
  const fbNow = 0x6ad6cd6f * 1000 - 24 * 3600_000;
  const fbListing = (k: string) => (k === 'a' ? { at: fbNow - 1000, reels: [r0, fbPage.reels[1]] } : k === 'b' ? { at: fbNow - 5 * 3600_000, reels: [r0] } : k === 'c' ? { at: fbNow, reels: [{ id: '9', owner: {}, hdUrl: 'https://v/x.mp4?oe=00000001' }] } : undefined);
  const fbPlan = planFacebookFill(['a', 'b', 'c', 'd'], 0, fbListing, 10, fbNow);
  check('explore plan: fresh listing used, stale one used and queued, expired-url one queued, missing one queued', fbPlan.use.map((u) => u.slug).join() === 'a,b' && fbPlan.refresh.join() === 'b,c,d' && fbPlan.cursor === 4, fbPlan);
  // The signed-in Reels feed's GraphQL answer (shape measured 2026-10-27): Relay's streamed form, one JSON
  // document per line - the first with the first unit, then @stream'ed units and @defer'red fragments at paths.
  const unit = (id: string, owner: string, ad = false) => ({ node: { __typename: 'Story', id: `U:${id}`, sponsored_data: ad ? { ad_id: '1' } : null, attachments: [{ media: { __typename: 'Video', id, width: 1080, height: 1920, length_in_second: 67.152, first_frame_thumbnail: `https://scontent/${id}-first.jpg`, preferred_thumbnail: { image: { uri: `https://scontent/${id}-pref.jpg` } }, owner: { __typename: 'User', id: owner }, videoDeliveryLegacyFields: null, videoDeliveryResponseFragment: { videoDeliveryResponseResult: { progressive_urls: [{ progressive_url: `https://video-hou1-1.xx.fbcdn.net/o1/v/${id}-sd.mp4?oe=6AD6CD6F`, metadata: { quality: 'SD' } }, { progressive_url: `https://video-hou1-1.xx.fbcdn.net/o1/v/${id}-hd.mp4?oe=6AD6CD6F`, metadata: { quality: 'HD' } }], dash_manifests: [] } } } }] } });
  const feedLines = [
    { data: { viewer: { video_feed_unit_feed: { edges: [unit('1428718518701388', '100044272154259')], page_info: { end_cursor: 'eyJjdXJzb3IiOiJGUlFW', has_next_page: true } } } }, extensions: { is_final: false } },
    { label: 'FBUnifiedVideoContainer_reels$stream$FBUnifiedVideoContainer_video_feed_unit_feed', path: ['viewer', 'video_feed_unit_feed', 'edges', 1], data: { ...unit('2470786243337991', '100064681269092'), cursor: 'c2' } },
    { label: 'FBUnifiedVideoContainer_reels$stream$FBUnifiedVideoContainer_video_feed_unit_feed', path: ['viewer', 'video_feed_unit_feed', 'edges', 2], data: { ...unit('3000000000000000', '100000000000009', true), cursor: 'c3' } },
    { label: 'FBUnifiedVideoMediaContentContainer_reels$defer$FBUnifiedVideoMediaFooter_video', path: ['viewer', 'video_feed_unit_feed', 'edges', 0, 'node'], data: { sponsored_data: null, attachments: [{ media: { id: '1428718518701388', owner: { __typename: 'User', id: '100044272154259', name: 'NVIDIA RTX Spark', url: 'https://www.facebook.com/nvidia', is_verified: true, profile_picture: { uri: 'https://scontent/nvidia.jpg' } }, track_title: 'Original audio' } }], actors: [{ __typename: 'User', id: '100044272154259', name: 'NVIDIA RTX Spark' }], creation_time: 1774022542, message: { text: 'DLSS 5 explained #nvidia', ranges: [] } } },
    { label: 'FBUnifiedVideoMediaTransitionContainer_video$defer$FBUnifiedVideoFeedbackBar_video', path: ['viewer', 'video_feed_unit_feed', 'edges', 0, 'node'], data: { id: 'U:1428718518701388', feedback: { id: 'fb1', total_comment_count: 12412, reaction_count: { count: 98000 } } } },
    { label: 'FBUnifiedVideoMediaContentContainer_reels$defer$FBUnifiedVideoMediaFooter_video', path: ['viewer', 'video_feed_unit_feed', 'edges', 1, 'node'], data: { attachments: [{ media: { id: '2470786243337991', owner: { id: '100064681269092', name: 'StarTalk', url: 'https://www.facebook.com/StarTalk' } } }], message: { text: 'Neil on black holes' } } },
  ];
  const feedAnswer = parseFeedAnswer(feedLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const fr0 = feedAnswer.reels[0];
  check('feed answer: streamed units and deferred fragments grafted at their paths, the ad skipped, cursor kept', feedAnswer.listed === 3 && feedAnswer.reels.length === 2 && feedAnswer.endCursor === 'eyJjdXJzb3IiOiJGUlFW' && feedAnswer.hasNext === true && feedAnswer.errors.length === 0 && feedAnswer.reels[1].id === '2470786243337991' && feedAnswer.reels[1].owner.name === 'StarTalk' && feedAnswer.reels[1].owner.slug === 'StarTalk' && feedAnswer.reels[1].caption === 'Neil on black holes', { listed: feedAnswer.listed, ids: feedAnswer.reels.map((r) => r.id), cursor: feedAnswer.endCursor });
  check('feed unit -> reel: hd/sd from the progressive urls by quality, owner, caption, counts, cover, audio', fr0?.id === '1428718518701388' && fr0.hdUrl!.includes('-hd.mp4') && fr0.sdUrl!.includes('-sd.mp4') && fr0.width === 1080 && fr0.height === 1920 && fr0.duration === 67.152 && fr0.cover === 'https://scontent/1428718518701388-pref.jpg' && fr0.caption === 'DLSS 5 explained #nvidia' && fr0.createdAt === 1774022542 && fr0.comments === 12412 && fr0.likes === 98000 && fr0.music === 'Original audio' && fr0.owner.id === '100044272154259' && fr0.owner.name === 'NVIDIA RTX Spark' && fr0.owner.slug === 'nvidia' && fr0.owner.avatar === 'https://scontent/nvidia.jpg' && fr0.owner.verified === true && playable(fr0, 0x6ad6cd6f * 1000 - 3600_000), fr0);
  const feedItem = reelToFeedItem(fr0!);
  check('feed reel -> feed item: hd then sd, direct fbcdn urls, author slug', feedItem.formats.length === 2 && feedItem.formats[0].id === 'hd' && feedItem.formats[0].directUrl!.includes('-hd.mp4') && feedItem.author.uniqueId === 'nvidia' && feedItem.stats.comments === 12412, feedItem.formats.map((f) => f.id));
  check('feed unit without a video / with the legacy urls only', feedReel({ node: { attachments: [{ media: { id: 'x' } }] } }) === undefined && feedReel({ node: { attachments: [{ media: { id: '1428718518701388', videoDeliveryLegacyFields: { browser_native_hd_url: 'https://v/hd.mp4', browser_native_sd_url: 'https://v/sd.mp4' } } }] } })?.sdUrl === 'https://v/sd.mp4');
  const feedErrors = parseFeedAnswer('{"errors":[{"message":"A server error missing_required_variable_value occured. Check server logs for details.","severity":"CRITICAL"}],"data":null}\n{"error":1357001,"errorSummary":"Not logged in","errorDescription":"Please log in to continue."}\nfor (;;);garbage\n');
  check('feed answer: errors collected, nothing listed, unreadable line noted', feedErrors.listed === 0 && feedErrors.reels.length === 0 && feedErrors.errors.length === 3 && /missing_required_variable_value/.test(feedErrors.errors[0]) && feedErrors.errors[1] === 'error 1357001: Please log in to continue.' && /unreadable/.test(feedErrors.errors[2]), feedErrors.errors);
  const tokHtml = '<script>{"define":[["DTSGInitialData",[],{"token":"NAfy0AbC:1:1761600000"},258],["LSD",[],{"token":"AbCdEf-ghIJ"},165],["CurrentUserInitialData",[],{"ACCOUNT_ID":"1681205248","USER_ID":"1681205248","NAME":"Mario \\"MJ\\" DeLuca","SHORT_NAME":"Mario","IS_BUSINESS_PERSON_ACCOUNT":false},270]]}</script>';
  const tok = pageTokens(tokHtml);
  check('page tokens: fb_dtsg, lsd, viewer id and name read from the shell page; none from a guest page', tok.dtsg === 'NAfy0AbC:1:1761600000' && tok.lsd === 'AbCdEf-ghIJ' && tok.userId === '1681205248' && tok.name === 'Mario "MJ" DeLuca' && pageTokens('<html>nothing</html>').dtsg === undefined && pageTokens('["CurrentUserInitialData",[],{"ACCOUNT_ID":"0","USER_ID":"0","NAME":"","SHORT_NAME":null}]').userId === '0', tok);
  check('jazoest: 2 + the sum of the character codes', jazoest('AB') === '2131' && jazoest('') === '20');
  const fv = feedVariables(12, 'cur', 'sess');
  check('feed variables: count, cursor, session id, every relay provider flag present', fv.count === 12 && fv.cursor === 'cur' && fv.stream_initial_count === 12 && (fv.video_feed_context_data as Record<string, unknown>).client_viewer_session_id === 'sess' && Object.keys(fv).filter((k) => k.startsWith('__relay_internal__pv__')).length === 17 && feedVariables(5, undefined, 's').cursor === null);
  check('categories: All plus some with pages, no duplicates inside one', FACEBOOK_CATEGORIES[0].id === 0 && FACEBOOK_CATEGORIES.length >= 4 && FACEBOOK_CATEGORIES.slice(1).every((c) => c.pages.length >= 3 && new Set(c.pages.map((p) => p.toLowerCase())).size === c.pages.length));
  const fbCookies = parseFacebookCookies(['# Netscape HTTP Cookie File', '.facebook.com\tTRUE\t/\tTRUE\t1790000000\tc_user\t100000000000001', '#HttpOnly_.facebook.com\tTRUE\t/\tTRUE\t1790000000\txs\t12%3Aabc%3A2%3A1700000000%3A-1%3A-1', '.facebook.com\tTRUE\t/\tTRUE\t1790000000\tdatr\td', '.instagram.com\tTRUE\t/\tTRUE\t1790000000\tsessionid\tother'].join('\n'));
  check('facebook cookies: facebook.com kept, other sites dropped, thin export noted, header built', fbCookies.cookies.length === 3 && fbCookies.warnings.length === 2 && /1 cookie of other sites/.test(fbCookies.warnings[0]) && /no sb, fr/.test(fbCookies.warnings[1]) && cookieHeaderFor(fbCookies.cookies) === 'c_user=100000000000001; xs=12%3Aabc%3A2%3A1700000000%3A-1%3A-1; datr=d', fbCookies);
  for (const [label, text] of [['no xs', '.facebook.com\tTRUE\t/\tTRUE\t1790000000\tc_user\t1'], ['an instagram export', '.instagram.com\tTRUE\t/\tTRUE\t1790000000\tsessionid\tabc'], ['nothing', 'hello world']] as const) {
    let got = 0;
    try {
      parseFacebookCookies(text);
    } catch (e) {
      got = e instanceof FacebookSessionError ? e.status : -1;
    }
    check(`facebook cookies rejects ${label}`, got === 400, got);
  }
  const fbIn = accountFromPage(200, undefined, `<html><head><title>Settings</title></head><body><script type="application/json">${JSON.stringify({ define: [['CurrentUserInitialData', [], { ACCOUNT_ID: '100000000000001', USER_ID: '100000000000001', NAME: 'Mario DeLuca', SHORT_NAME: 'Mario' }, 270]] })}</script></body></html>`);
  check('settings page: a named viewer = signed in', fbIn.ok && fbIn.loggedIn && fbIn.id === '100000000000001' && fbIn.name === 'Mario DeLuca' && fbIn.shortName === 'Mario', fbIn);
  const fbOut = accountFromPage(302, 'https://www.facebook.com/login.php?next=https%3A%2F%2Fwww.facebook.com%2Fsettings%2F', '');
  check('settings page: login redirect = signed out', fbOut.ok && !fbOut.loggedIn, fbOut);
  const fbCp = accountFromPage(302, 'https://www.facebook.com/checkpoint/1501092823525282/', '');
  check('settings page: checkpoint redirect flagged, no verdict', !fbCp.ok && fbCp.checkpoint === true, fbCp);
  check('settings page: 429 = limited; a guest page = no verdict', accountFromPage(429, undefined, '').limited === true && !accountFromPage(200, undefined, pageHtml).ok);
  check('profile slug from the /me/ redirect', slugFromMeRedirect('https://www.facebook.com/mario.deluca') === 'mario.deluca' && slugFromMeRedirect('https://www.facebook.com/profile.php?id=1') === undefined && slugFromMeRedirect('https://www.facebook.com/login.php?next=x') === undefined && slugFromMeRedirect(undefined) === undefined);

  console.log('\n== 7. Instagram (offline)');
  check('instagram urls recognised', isInstagramUrl('https://www.instagram.com/reel/DecPSQfoaRe/') && isInstagramUrl('https://instagr.am/p/DecPSQfoaRe') && isInstagramUrl('https://m.instagram.com/natgeo/') && !isInstagramUrl('https://www.tiktok.com/@x') && !isInstagramUrl('https://notinstagram.com/p/DecPSQfoaRe/'));
  check('post code from reel / p / user-reel / reels urls', ['https://www.instagram.com/reel/DecPSQfoaRe/', 'https://www.instagram.com/p/DecPSQfoaRe', 'https://www.instagram.com/natgeo/reel/DecPSQfoaRe/?igsh=x', 'https://www.instagram.com/reels/DecPSQfoaRe/'].every((u) => instagramCode(u) === 'DecPSQfoaRe') && instagramCode('https://www.instagram.com/natgeo/') === undefined && instagramCode('https://www.youtube.com/reel/DecPSQfoaRe/') === undefined);
  check('counts: 268M, 1.2K, 32,070', parseCount('268M') === 268000000 && parseCount('1.2K') === 1200 && parseCount('32,070') === 32070 && parseCount('x') === undefined);
  const meta = parseProfileMeta('natgeo', '268M Followers, 194 Following, 32,070 Posts - See Instagram photos and videos from National Geographic (@natgeo)', 'National Geographic (@natgeo) • Instagram photos and videos', 'https://x/a.jpg');
  check('profile meta: name, followers, following, posts', meta.nickname === 'National Geographic' && meta.followers === 268000000 && meta.following === 194 && meta.videos === 32070 && meta.avatar === 'https://x/a.jpg', meta);
  check('handle from the search box', handleFromQuery('@natgeo') === 'natgeo' && handleFromQuery('nasa') === 'nasa' && handleFromQuery('https://www.instagram.com/natgeo/') === 'natgeo' && handleFromQuery('https://www.instagram.com/reel/DecPSQfoaRe/') === undefined && handleFromQuery('funny cats') === undefined);
  check('cdn url expiry (oe= hex seconds)', urlExpiry('https://scontent.cdninstagram.com/o1/v/x.mp4?_nc_cat=1&oe=6AD04B1B&oh=00') === 0x6ad04b1b && urlExpiry('https://x/y.mp4?a=b') === undefined);
  const codes = new Set<string>();
  collectCodes({ data: { edges: [{ node: { media: { code: 'AbCdEfGh1', video_versions: [{ url: 'u' }], user: { code: 'NotAPost12' } } } }, { node: { media: { code: 'PhotoPost1', media_type: 1 } } }, { node: { media: { code: 'ClipPost_2', product_type: 'clips' } } }] } }, codes);
  check('codes of video posts in a graphql tree (photos and users skipped)', [...codes].sort().join() === 'AbCdEfGh1,ClipPost_2', [...codes]);
  // The Reels page's own JSON script (shape seen in a real browser 2026-10-13): the list sits ~16 levels down.
  const preloaded = { require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: [['RelayPrefetchedStreamCache', 'next', [], ['adp_PolarisClipsTabDesktopContainerQueryRelayPreloader_x', { __bbox: { complete: true, result: { data: { xdt_api__v1__clips__home__connection_v2: { edges: [{ node: { media: { __typename: 'XDTMediaDict', code: 'DeRGrknyuZv', video_versions: [{}] } } }, { node: { media: { code: 'DeapidhN3hr', media_type: 2 } } }] } } } } }]]] } }]]] };
  const deep = new Set<string>();
  collectCodes(preloaded, deep, 0, 40);
  check("codes in the Reels page's preloaded JSON (deep tree)", [...deep].sort().join() === 'DeRGrknyuZv,DeapidhN3hr', [...deep]);
  const kept = new Set<string>();
  const adCodes = new Set<string>();
  collectCodes({ items: [{ media: { code: 'OrganicRl1', video_versions: [{}] } }, { media: { code: 'InjectedAd', video_versions: [{}], injected: { ad_id: '9' } } }, { ad_id: '7', media: { code: 'WrappedAd2', product_type: 'clips' } }, { media: { code: 'Partnered3', media_type: 2, is_paid_partnership: true } }, { media: { code: 'NotAnAdOk4', clips_metadata: {}, injected: null } }] }, kept, 0, 14, adCodes);
  check('ad reels are left out (injected / ad_id); paid partnership kept; their codes reported', [...kept].sort().join() === 'NotAnAdOk4,OrganicRl1,Partnered3' && [...adCodes].sort().join() === 'InjectedAd,WrappedAd2', { kept: [...kept], adCodes: [...adCodes] });
  const it = embedToFeedItem({ code: 'DecPSQfoaRe', videoUrl: 'https://scontent-hou1-1.cdninstagram.com/o1/v/t2/f2/m86/x.mp4?oe=6AD04B1B', width: 1080, height: 1920, duration: 30.03, views: 30472, likes: 6830, comments: 60, caption: 'hello', cover: 'https://scontent/c.jpg', music: 'Original audio · natgeo', owner: { id: '787132', username: 'natgeo', fullName: 'National Geographic', avatar: 'https://scontent/a.jpg' } });
  const f0 = it.formats[0];
  check('embed -> feed item: author, stats, direct + proxy url', it.id === 'DecPSQfoaRe' && it.author.uniqueId === 'natgeo' && it.stats.likes === 6830 && it.stats.plays === 30472 && f0.codec === 'h264' && f0.directUrl!.endsWith('oe=6AD04B1B') && /^\/api\/media\//.test(f0.proxyUrl || '') && f0.expiresAt === 0x6ad04b1b && !f0.audioProxyUrl, it);
  // follow (instagram.ts "follow"): what Instagram's friendship records and follow answers mean
  check('friendship record -> follow state', friendshipToState({ following: true, outgoing_request: false }) === 'following' && friendshipToState({ following: false, outgoing_request: true, is_private: true }) === 'requested' && friendshipToState({ following: false }) === 'none' && friendshipToState({ is_bestie: false }) === undefined && friendshipToState(null) === undefined && friendshipToState('x') === undefined);
  check('friendships/show: state from a 200, nothing from a refusal or a page', friendshipShown(200, JSON.stringify({ following: true, followed_by: false, outgoing_request: false, status: 'ok' })) === 'following' && friendshipShown(200, JSON.stringify({ following: false, status: 'ok' })) === 'none' && friendshipShown(401, JSON.stringify({ message: 'login_required', status: 'fail' })) === undefined && friendshipShown(200, '<!DOCTYPE html><html></html>') === undefined);
  const fOk = followAnswer(200, JSON.stringify({ friendship_status: { following: true, outgoing_request: false, is_private: false }, previous_following: false, status: 'ok' }));
  const fPrivate = followAnswer(200, JSON.stringify({ friendship_status: { following: false, outgoing_request: true, is_private: true }, status: 'ok' }));
  const fOld = followAnswer(200, JSON.stringify({ result: 'requested', status: 'ok' }));
  const fBare = followAnswer(200, JSON.stringify({ status: 'ok' }));
  check('follow answer: carried out, with the state when the answer names it', fOk.ok && fOk.state === 'following' && fPrivate.ok && fPrivate.state === 'requested' && fOld.ok && fOld.state === 'requested' && fBare.ok && fBare.state === undefined, { fOk, fPrivate, fOld, fBare });
  const fBlocked = followAnswer(400, JSON.stringify({ message: 'feedback_required', spam: true, feedback_title: 'Try Again Later', status: 'fail' }));
  const fCheckpoint = followAnswer(400, JSON.stringify({ message: 'checkpoint_required', checkpoint_url: '/challenge/x/', status: 'fail' }));
  const fThrottled = followAnswer(401, JSON.stringify({ message: 'Please wait a few minutes before you try again.', require_login: true, status: 'fail' }));
  const fSignedOut = followAnswer(403, JSON.stringify({ message: 'login_required', status: 'fail' }));
  check('follow answer: action block, checkpoint, throttle and sign-out are final, each with its own code', !fBlocked.ok && fBlocked.refused?.code === 'instagram_action_blocked' && fBlocked.refused.status === 429 && fCheckpoint.refused?.code === 'instagram_checkpoint' && fThrottled.refused?.code === 'instagram_rate_limited' && fSignedOut.refused?.code === 'instagram_not_signed_in' && fSignedOut.refused.status === 401, { fBlocked, fCheckpoint, fThrottled, fSignedOut });
  const fMissing = followAnswer(404, '<!DOCTYPE html><html><body>Sorry, this page isn\'t available.</body></html>');
  const fShell = followAnswer(200, '<!DOCTYPE html><html><body>Instagram</body></html>');
  const fOther = followAnswer(400, JSON.stringify({ message: 'Invalid target user.', status: 'fail' }));
  check('follow answer: a path that is not there is "missing" (another path is tried), any other no is not', !fMissing.ok && fMissing.missing === true && !fMissing.refused && !fShell.ok && fShell.missing === true && !fOther.ok && fOther.missing === false && !fOther.refused && /HTTP 400 "Invalid target user\."/.test(fOther.hint), { fMissing, fShell, fOther });
  const feedFollows = new Map<string, FollowState>();
  collectFollowStates({ data: { xdt_api__v1__clips__home__connection_v2: { edges: [{ node: { media: { code: 'DeRGrknyuZv', user: { pk: '1', username: 'NatGeo', friendship_status: { following: true, is_bestie: false } } } } }, { node: { media: { code: 'DeapidhN3hr', user: { pk: '2', username: 'nasa', friendship_status: { following: false } }, owner: { username: 'no.status' } } } }, { node: { media: { user: { username: 'private.acct', friendship_status: { following: false, outgoing_request: true } } } } }] } } }, feedFollows);
  check("follow states of a feed answer's authors (by handle, lower case; no record = not listed)", feedFollows.size === 3 && feedFollows.get('natgeo') === 'following' && feedFollows.get('nasa') === 'none' && feedFollows.get('private.acct') === 'requested', [...feedFollows]);
  const stocked: { items: FeedItem[]; user: UserSummary; users: UserSummary[] } = { items: [{ ...it, author: { ...it.author, followState: undefined } }, { ...it, id: 'other', author: { uniqueId: 'nasa', followState: 'following' } }], user: { uniqueId: 'natgeo' }, users: [{ uniqueId: 'nasa', followState: 'following' }, { uniqueId: 'unknown.one' }] };
  const followsNow: Record<string, FollowState | undefined> = { natgeo: 'following', nasa: 'none' };
  const nowKnown = withFollowStates(stocked, (u) => followsNow[String(u).toLowerCase()]);
  check('answers on their way out take the follow states known now; the stocked items are not changed', nowKnown.items[0].author.followState === 'following' && nowKnown.items[1].author.followState === 'none' && nowKnown.user?.followState === 'following' && nowKnown.users?.[0].followState === 'none' && nowKnown.users?.[1].followState === undefined && stocked.items[0].author.followState === undefined && stocked.items[1].author.followState === 'following', nowKnown);
  check('categories: All plus 10 with accounts, no duplicates inside one', INSTAGRAM_CATEGORIES[0].id === 0 && INSTAGRAM_CATEGORIES.length === 11 && INSTAGRAM_CATEGORIES.slice(1).every((c) => c.accounts.length >= 4 && new Set(c.accounts).size === c.accounts.length));
  const acct = accountFromAnswer(200, JSON.stringify({ user: { username: 'mario', full_name: 'Mario D', profile_pic_url: 'p' }, status: 'ok' }));
  check('account answer: signed in', acct.ok && acct.loggedIn && acct.username === 'mario' && acct.name === 'Mario D', acct);
  const form = accountFromAnswer(200, JSON.stringify({ form_data: { username: 'mario', first_name: 'Mario D', email: 'x' }, status: 'ok' }));
  check('account answer: settings form data names the account', form.ok && form.loggedIn && form.username === 'mario' && form.name === 'Mario D', form);
  // 2026-12-04, from the VM: the form's data came without the username; read as "no verdict" it sent the check on to the settings page
  const formNoName = accountFromAnswer(200, JSON.stringify({ form_data: { first_name: 'Mario D', gender: 3, bio_links_for_web_edit_only: [], chaining_enabled: true }, status: 'ok' }));
  check('account answer: form data without a username is a sign-in, left unnamed', formNoName.ok && formNoName.loggedIn && formNoName.username === undefined && formNoName.name === 'Mario D', formNoName);
  const formCut = accountFromAnswer(200, '{"form_data":{"first_name":"Mario D","username":"mario","biography":"cut off he');
  check('account answer: form data cut off mid-JSON is a sign-in, named when the name is there', formCut.ok && formCut.loggedIn && formCut.username === 'mario', formCut);
  const notForm = accountFromAnswer(200, JSON.stringify({ status: 'ok', form_data: null }));
  check('account answer: a 200 without form data is still no verdict', !notForm.ok && !accountFromAnswer(200, '{"status":"ok"}').ok, notForm);
  const shell = accountFromAnswer(200, '<!DOCTYPE html><html class="_9dls"><head><style>:root{--fds-black:#000}</style></head><body>Instagram</body></html>');
  check('account answer: the web app page is no verdict', !shell.ok && !shell.limited, shell);
  const gone = accountFromAnswer(401, JSON.stringify({ message: 'login_required', require_login: true, status: 'fail' }));
  check('account answer: signed out', gone.ok && !gone.loggedIn, gone);
  check('account answer: a 429 is not an answer', !accountFromAnswer(429, 'slow down').ok);
  const limited = accountFromAnswer(429, '<html><body><h1>Please wait a few minutes before you try again.</h1></body></html>');
  check('account answer: 429 = the address is limited, body in the error', !limited.ok && limited.limited === true && /Please wait a few minutes/.test(limited.error || ''), limited);
  const throttled = accountFromAnswer(401, JSON.stringify({ message: 'Please wait a few minutes before you try again.', require_login: true, status: 'fail' }));
  check('account answer: the throttle text with require_login is not a sign-out', !throttled.ok && throttled.limited === true, throttled);
  const uaMismatch = accountFromAnswer(429, JSON.stringify({ message: 'useragent mismatch', status: 'fail' }));
  check('account answer: useragent mismatch is named, not limited', !uaMismatch.ok && !uaMismatch.limited && /browser identity/.test(uaMismatch.error || ''), uaMismatch);
  const cp = accountFromAnswer(400, JSON.stringify({ message: 'checkpoint_required', checkpoint_url: '/challenge/x/', status: 'fail' }));
  check('account answer: checkpoint flagged, not signed out', !cp.ok && cp.checkpoint === true, cp);
  check('body hint strips markup and folds space', bodyHint('<html><head><style>a{}</style><script>var x=1;</script></head><body> <p>Please   wait</p>\n<b>now</b></body></html>') === 'Please wait now' && bodyHint('x'.repeat(200)).length === 141);
  check('sent away: login / rate-limit flag / checkpoint / neither', sentAway('https://www.instagram.com/accounts/login/?next=%2Freels%2F')?.kind === 'login' && sentAway('https://www.instagram.com/accounts/login/?next=%2Fnatgeo%2Freels%2F&is_from_rle')?.kind === 'limited' && sentAway('https://www.instagram.com/challenge/action/AX/')?.kind === 'checkpoint' && sentAway('https://www.instagram.com/accounts/suspended/')?.kind === 'checkpoint' && sentAway('https://www.instagram.com/reels/DecPSQfoaRe/') === undefined && sentAway('not a url') === undefined);
  const H = 3600_000;
  const now = 100 * H;
  const cat: Record<string, { at: number; codes: string[] }> = {
    a: { at: now - H, codes: Array.from({ length: 12 }, (_, i) => 'aaaaa' + i) },
    b: { at: now - 30 * H, codes: Array.from({ length: 12 }, (_, i) => 'bbbbb' + i) },
    d: { at: now - 2 * H, codes: Array.from({ length: 12 }, (_, i) => 'ddddd' + i) },
  };
  const plan = planExploreFill(['A', 'b', 'c', 'd', 'e'], 0, (k) => cat[k], 30, now);
  check('explore plan: old listings used at once, missing and old ones queued, stops at want', plan.use.map((u) => u.handle).join() === 'A,b,d' && plan.refresh.join() === 'b,c' && plan.cursor === 4, plan);
  const cold = planExploreFill(['x', 'y'], 5, () => undefined, 30, now);
  check('explore plan: nothing listed walks one lap and queues every account', cold.use.length === 0 && cold.refresh.join() === 'y,x' && cold.cursor === 7, cold);
  const chromeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.55 Safari/537.36';
  const m = uaMetadata(chromeUa);
  check('ua metadata: windows chrome brands/platform/full versions', m?.platform === 'Windows' && m.brands.some((b) => b.brand === 'Google Chrome' && b.version === '141') && m.fullVersion === '141.0.7390.55' && m.fullVersionList.some((b) => b.brand === 'Google Chrome' && b.version === '141.0.7390.55') && m.bitness === '64' && m.mobile === false, m);
  const edge = uaMetadata(chromeUa + ' Edg/141.0.3537.57');
  check('ua metadata: edge brand and full version, firefox none', edge?.brands.some((b) => b.brand === 'Microsoft Edge' && b.version === '141') === true && edge?.fullVersion === '141.0.3537.57' && edge?.fullVersionList.some((b) => b.brand === 'Microsoft Edge' && b.version === '141.0.3537.57') === true && uaMetadata('Mozilla/5.0 (X11; Linux x86_64; rv:144.0) Gecko/20100101 Firefox/144.0') === undefined);
  check('ua metadata: android chrome is mobile without bitness', uaMetadata('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36')?.mobile === true && uaMetadata('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36')?.bitness === '');
  check('clean user agent', cleanUserAgent(' ' + chromeUa + ' ') === chromeUa && cleanUserAgent('short') === undefined && cleanUserAgent('bad\nvalue'.padEnd(40, 'x')) === undefined && cleanUserAgent(42) === undefined);
  const igText = ['# Netscape HTTP Cookie File', '.instagram.com\tTRUE\t/\tTRUE\t1790000000\tsessionid\t123%3Aabc', '#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t1790000000\tcsrftoken\ttok', '.instagram.com\tTRUE\t/\tTRUE\t1790000000\tds_user_id\t123', '.facebook.com\tTRUE\t/\tTRUE\t1790000000\txs\tother'].join('\n');
  const igParsed = parseInstagramCookies(igText);
  check('instagram cookies: instagram.com kept, other sites dropped, thin export noted', igParsed.cookies.length === 3 && igParsed.warnings.length === 2 && /1 cookie of other sites/.test(igParsed.warnings[0]) && /no mid, ig_did, datr/.test(igParsed.warnings[1]) && igParsed.cookies.find((c) => c.name === 'csrftoken')?.httpOnly === true, igParsed);
  const igHeader = parseInstagramCookies('Cookie: sessionid=123%3Aabc; csrftoken=tok; mid=zz');
  check('instagram cookies: header line lands on instagram.com', igHeader.cookies.length === 3 && igHeader.cookies.every((c) => c.domain === '.instagram.com'), igHeader);
  const full = parseInstagramCookies('sessionid=123%3Aabc; csrftoken=tok; mid=zz; ig_did=d; datr=e; ds_user_id=123');
  check('instagram cookies: a complete export has no warning', full.cookies.length === 6 && full.warnings.length === 0, full.warnings);
  check('cookies look signed in: account id from the sessionid', cookiesLookSignedIn(igParsed.cookies).userId === '123' && cookiesLookSignedIn(igHeader.cookies).userId === '123');
  const base = igParsed.cookies[0];
  check('cookies look signed in: a mixed export is refused', !cookiesLookSignedIn([{ ...base, name: 'sessionid', value: '999%3Aabc' }, { ...base, name: 'ds_user_id', value: '123' }]).ok);
  check('cookies look signed in: an odd sessionid needs ds_user_id', !cookiesLookSignedIn([{ ...base, name: 'sessionid', value: 'IGSCabcdef' }]).ok && cookiesLookSignedIn([{ ...base, name: 'sessionid', value: 'IGSCabcdef' }, { ...base, name: 'ds_user_id', value: '123' }]).userId === '123');
  for (const [label, text] of [['no sessionid', '.instagram.com\tTRUE\t/\tTRUE\t1790000000\tcsrftoken\ttok'], ['a youtube export', '.youtube.com\tTRUE\t/\tTRUE\t1790000000\tSAPISID\tabc'], ['nothing', 'hello world']] as const) {
    let got = 0;
    try {
      parseInstagramCookies(text);
    } catch (e) {
      got = e instanceof InstagramSessionError ? e.status : -1;
    }
    check(`instagram cookies rejects ${label}`, got === 400, got);
  }
}

/** A fake item: one format whose play URL expires at `expiresAt` (unix seconds; undefined = unknown). */
const fakeItem = (id: string, expiresAt?: number): FeedItem => ({
  id,
  canonicalUrl: 'https://www.tiktok.com/@x/video/' + id,
  author: {},
  stats: {},
  formats: [{ id: 'f', label: 'f', codec: 'h264', requiresCookies: true, directUrl: 'https://www.tiktok.com/aweme/v1/play/?x=' + id, expiresAt }],
});

async function downloaderChecks(): Promise<void> {
  console.log('\n== 2b. Video Downloader (offline)');
  check('source of a link', downloadSourceOf('https://youtu.be/jNQXAC9IVRw') === 'youtube' && downloadSourceOf('https://www.tiktok.com/@a/video/1') === 'tiktok' && downloadSourceOf('https://example.com/v') === 'other');
  // what yt-dlp lists for a YouTube video: video-only H.264 / VP9 / AV1 at several heights, two AAC tracks, an Opus one, a muxed 360p
  const yt = [
    { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 129, filesize: 1000, protocol: 'https', url: 'https://a/140', format_note: 'medium' },
    { format_id: '139', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.5', abr: 48, filesize: 400, protocol: 'https', url: 'https://a/139' },
    { format_id: '251', ext: 'webm', vcodec: 'none', acodec: 'opus', abr: 140, filesize: 1100, protocol: 'https', url: 'https://a/251' },
    { format_id: '136', ext: 'mp4', vcodec: 'avc1.64001f', acodec: 'none', height: 720, width: 1280, fps: 30, tbr: 1500, filesize: 9000, protocol: 'https', url: 'https://a/136' },
    { format_id: '247', ext: 'webm', vcodec: 'vp9', acodec: 'none', height: 720, width: 1280, fps: 30, tbr: 1200, filesize: 7000, protocol: 'https', url: 'https://a/247' },
    { format_id: '137', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none', height: 1080, width: 1920, fps: 30, tbr: 3000, filesize_approx: 20000, protocol: 'https', url: 'https://a/137' },
    { format_id: '299', ext: 'mp4', vcodec: 'avc1.64002a', acodec: 'none', height: 1080, width: 1920, fps: 60, tbr: 4500, filesize: 30000, protocol: 'https', url: 'https://a/299' },
    { format_id: '313', ext: 'webm', vcodec: 'vp9', acodec: 'none', height: 2160, width: 3840, fps: 30, tbr: 12000, filesize: 90000, protocol: 'https', url: 'https://a/313' },
    { format_id: '401', ext: 'mp4', vcodec: 'av01.0.12M.08', acodec: 'none', height: 2160, width: 3840, fps: 30, tbr: 11000, filesize: 80000, protocol: 'https', url: 'https://a/401' },
    { format_id: 'sb0', ext: 'mhtml', vcodec: 'none', acodec: 'none', height: 90, protocol: 'mhtml', url: 'https://a/sb', format_note: 'storyboard' },
    { format_id: '18', ext: 'mp4', vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', height: 360, width: 640, fps: 30, tbr: 500, filesize: 4000, protocol: 'https', url: 'https://a/18' },
  ];
  const { options, plans } = buildOptions(yt);
  const opt = (id: string) => options.find((o) => o.id === id);
  check('one option per height (60 fps apart), highest first, audio last', options.map((o) => o.id).join(' ') === 'v2160 v1080p60 v1080 v720 v360 audio', options.map((o) => o.id));
  check('H.264 preferred over VP9 at the same height', plans.get('v720')?.spec === '136+140' && opt('v720')?.detail === 'MP4 · H.264 + AAC', plans.get('v720'));
  check('VP9 preferred over AV1 where there is no H.264', plans.get('v2160')?.spec === '313+140' && /VP9/.test(opt('v2160')?.detail || ''), plans.get('v2160'));
  check('sizes add video + audio, approximate when either is', opt('v720')?.sizeBytes === 10000 && opt('v720')?.sizeIsEstimate === false && opt('v1080')?.sizeIsEstimate === true, [opt('v720'), opt('v1080')]);
  check('a muxed format is not merged', plans.get('v360')?.spec === '18' && plans.get('v360')?.merge === false, plans.get('v360'));
  check('the best fit is the top H.264 option at 1080p or below', options.find((o) => o.recommended)?.id === 'v1080p60');
  check('audio only = the AAC track', plans.get('audio')?.spec === '140' && opt('audio')?.ext === 'm4a', opt('audio'));
  check('file name: title cleaned, id when empty', saveName('A / B: "C"?  ', 'x', 'mp4') === 'A B C.mp4' && saveName(undefined, 'abc', 'm4a') === 'video-abc.m4a', saveName('A / B: "C"?  ', 'x', 'mp4'));
  check('option labels name the shorter side (a vertical Short is 1080p, not 1920p)', buildOptions([{ format_id: '1', url: 'https://x/v', protocol: 'https', vcodec: 'avc1.64001f', acodec: 'none', width: 1080, height: 1920, fps: 30, filesize: 10 }, { format_id: '2', url: 'https://x/a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, filesize: 2 }]).options[0].label === '1080p');

  console.log('\n== 2c. Video Library (offline)');
  check('link normalised: scheme added, fragment dropped', normalizeUrl('youtu.be/jNQXAC9IVRw#t=1') === 'https://youtu.be/jNQXAC9IVRw');
  let badLink = '';
  try {
    normalizeUrl('ftp://example.com/x.mp4');
  } catch (e) {
    badLink = (e as Error).message;
  }
  check('non-http links refused', /http/.test(badLink), badLink);
  check('youtube canonical form: watch?v=ID from any form', canonicalize('https://youtu.be/jNQXAC9IVRw?t=3').canonicalUrl === 'https://www.youtube.com/watch?v=jNQXAC9IVRw' && canonicalize('https://m.youtube.com/shorts/jNQXAC9IVRw').canonicalUrl === 'https://www.youtube.com/watch?v=jNQXAC9IVRw' && canonicalize('https://youtu.be/jNQXAC9IVRw').sourceId === 'jNQXAC9IVRw');
  check('tiktok canonical form: by video id; short links keep their url until looked up', canonicalize('https://www.tiktok.com/@tiktok/video/7693184538704416031?lang=en').canonicalUrl === 'https://www.tiktok.com/video/7693184538704416031' && canonicalize('https://vm.tiktok.com/ZMabc123/').sourceId === undefined);
  check('instagram / facebook canonical forms', canonicalize('https://www.instagram.com/reels/C9abcDEFghi/?igsh=1').canonicalUrl === 'https://www.instagram.com/reel/C9abcDEFghi/' && canonicalize('https://www.facebook.com/reel/1234567890').canonicalUrl === 'https://www.facebook.com/reel/1234567890');
  check('other links pass through as they are', canonicalize('https://example.com/videos/clip.mp4?x=1').source === 'other' && canonicalize('https://example.com/videos/clip.mp4?x=1').canonicalUrl === 'https://example.com/videos/clip.mp4?x=1');
  let notVideo = '';
  try {
    canonicalize('https://www.youtube.com/@somechannel');
  } catch (e) {
    notVideo = (e as Error).message;
  }
  check('a youtube channel link is not a video', /not a YouTube video/.test(notVideo), notVideo);
  const entry = (url: string, mediaType?: string) => ({ url, mediaType } as Parameters<typeof fileExtOf>[0]);
  check('plain file container: from the content type, else the extension, else mp4', fileExtOf(entry('https://x/a.mkv')) === 'mkv' && fileExtOf(entry('https://x/clip', 'video/x-matroska')) === 'mkv' && fileExtOf(entry('https://x/a.webm?x=1')) === 'webm' && fileExtOf(entry('https://x/a.mp4')) === 'mp4' && fileExtOf(entry('https://x/stream')) === 'mp4');

  console.log('\n== 2d0. Which ffmpeg: a slow distro build is kept, the bundled static build is the last resort');
  {
    const distro = { cmd: '/usr/bin/ffmpeg', exists: true };
    const bundled = { cmd: '/app/node_modules/ffmpeg-static/ffmpeg', exists: true, bundled: true };
    const bare = { cmd: 'ffmpeg', exists: false };
    const answers = (m: Record<string, string | 'timeout' | undefined>) => async (cmd: string) => m[cmd];
    let r = await pickFfmpeg([distro, bundled], answers({ '/usr/bin/ffmpeg': '5.1.9', '/app/node_modules/ffmpeg-static/ffmpeg': '6.0-static' }));
    check('the distro build answers: it is the one', r.path === distro.cmd && r.version === '5.1.9' && !r.slow, JSON.stringify(r));
    // 2026-11-04: `ffmpeg -version` took over 10 s right after a deploy and the static build (which
    // crashes on live HLS) was picked for the life of the process
    r = await pickFfmpeg([distro, bundled], answers({ '/usr/bin/ffmpeg': 'timeout', '/app/node_modules/ffmpeg-static/ffmpeg': '6.0-static' }));
    check('the distro build is slow to answer: still the one (slow, no version)', r.path === distro.cmd && r.slow === true && r.version === undefined, JSON.stringify(r));
    r = await pickFfmpeg([bare, bundled], answers({ ffmpeg: 'timeout', '/app/node_modules/ffmpeg-static/ffmpeg': '6.0-static' }));
    check('a bare `ffmpeg` with no PATH hit is not kept for being slow: the bundled build', r.path === bundled.cmd && r.version === '6.0-static', JSON.stringify(r));
    r = await pickFfmpeg([distro, bundled], answers({ '/usr/bin/ffmpeg': undefined, '/app/node_modules/ffmpeg-static/ffmpeg': '6.0-static' }));
    check('the distro build does not run: the bundled build', r.path === bundled.cmd, JSON.stringify(r));
    r = await pickFfmpeg([distro, bundled], answers({ '/usr/bin/ffmpeg': undefined, '/app/node_modules/ffmpeg-static/ffmpeg': 'timeout' }), 30);
    check('a bundled build that is slow to answer is not kept either', !r.available && /no answer in 30 s/.test(r.error || ''), JSON.stringify(r));
    r = await pickFfmpeg([bare], answers({ ffmpeg: undefined }));
    check('nothing runs: unavailable, with the reason', !r.available && /ffmpeg: not runnable/.test(r.error || ''), JSON.stringify(r));
    const env = { PATH: ['/nowhere', path.join(os.tmpdir(), 'no-such-dir-' + process.pid)].join(path.delimiter), FFMPEG_PATH: '/opt/ff/ffmpeg' } as NodeJS.ProcessEnv;
    const list = ffmpegCandidates(env, null);
    check('FFMPEG_PATH first, then a bare `ffmpeg` (no PATH hit), no bundled build when there is none', list.length === 2 && list[0].cmd === '/opt/ff/ffmpeg' && list[0].exists === false && list[1].cmd === 'ffmpeg' && list[1].exists === false, JSON.stringify(list));
  }

  console.log('\n== 2d. Download to library: what ffmpeg says about a file, and what to do with it');
  const mkv = parseFfmpegInfo(`Input #0, matroska,webm, from 'x.mkv':
  Metadata:
    ENCODER         : Lavf60.3.100
  Duration: 01:31:12.34, start: 0.000000, bitrate: 2765 kb/s
  Stream #0:0: Video: h264 (High 10), yuv420p10le(tv, bt709, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 23.98 fps, 23.98 tbr, 1k tbn (default)
    Metadata:
      BPS             : 2500000
  Stream #0:1(jpn): Audio: flac, 48000 Hz, stereo, s16
  Stream #0:2(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 640 kb/s (default)
  Stream #0:3(eng): Subtitle: ass (default)
  Stream #0:4: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 600x900 [SAR 1:1 DAR 2:3], 90k tbr, 90k tbn (attached pic)
  Stream #0:5: Attachment: ttf
At least one output file must be specified`);
  check('mkv listing parsed: container, duration, streams', mkv.container === 'matroska,webm' && Math.round(mkv.durationSec || 0) === 5472 && mkv.streams.length === 6, { container: mkv.container, duration: mkv.durationSec, n: mkv.streams.length });
  const v0 = mkv.streams[0];
  check('video stream: codec, profile, pixel format, size, fps, default', v0.codec === 'h264' && v0.profile === 'High 10' && v0.pixFmt === 'yuv420p10le' && v0.width === 1920 && v0.height === 1080 && v0.fps === 23.98 && v0.isDefault, v0);
  check('audio streams: codec, language, channels, default flag', mkv.streams[1].codec === 'flac' && mkv.streams[1].language === 'jpn' && mkv.streams[2].codec === 'ac3' && mkv.streams[2].channels === '5.1(side)' && mkv.streams[2].isDefault && !mkv.streams[1].isDefault, mkv.streams.slice(1, 3));
  check('cover art is an attached pic', mkv.streams[4].attachedPic && mkv.streams[4].kind === 'video');
  const plan = planConversion(mkv);
  check('10-bit H.264 + AC-3: re-encode both, the default (English) track, cover art skipped', !plan.keep && !plan.videoCopy && !plan.audioCopy && plan.video.index === 0 && plan.audio?.index === 2 && plan.vcodec === 'h264' && plan.acodec === 'aac' && /10-bit/.test(plan.note) && /AC-3/.test(plan.note) && /default/.test(plan.note), plan.note);
  const mp4 = parseFfmpegInfo(`Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'x.mp4':
  Duration: 00:00:10.00, start: 0.000000, bitrate: 765 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 640x360 [SAR 1:1 DAR 16:9], 762 kb/s, 30 fps, 30 tbr, 15360 tbn (default)
  Stream #0:1[0x2](eng): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)`);
  const keep = planConversion(mp4);
  check('an MP4 with H.264 + AAC is kept as it is', keep.keep && keep.videoCopy && keep.audioCopy && keep.note === 'kept as it was' && mp4.streams[0].profile === 'High' && mp4.streams[1].codec === 'aac', keep.note);
  const remux = planConversion(parseFfmpegInfo(`Input #0, matroska,webm, from 'y.mkv':
  Duration: 00:05:00.00, start: 0.000000, bitrate: 1765 kb/s
  Stream #0:0(eng): Video: hevc (Main), yuv420p(tv, bt709), 1920x1080, 24 fps, 24 tbr, 1k tbn (default)
  Stream #0:1(eng): Audio: aac (LC), 48000 Hz, stereo, fltp (default)
  Stream #0:2(eng): Subtitle: subrip (default)`));
  check('MKV with H.265 + AAC: remux only, subtitles dropped', !remux.keep && remux.videoCopy && remux.audioCopy && remux.vcodec === 'h265' && remux.note === 'remuxed from MKV', remux.note);
  const webm = planConversion(parseFfmpegInfo(`Input #0, matroska,webm, from 'z.webm':
  Duration: 00:01:00.00, start: 0.000000, bitrate: 900 kb/s
  Stream #0:0(eng): Video: vp9 (Profile 0), yuv420p(tv, bt709), 1280x720, 30 fps, 30 tbr, 1k tbn (default)
  Stream #0:1(eng): Audio: opus, 48000 Hz, stereo, fltp (default)`), 'https://x/z.webm');
  check('WebM with VP9 + Opus: picture copied, sound to AAC', !webm.keep && webm.videoCopy && !webm.audioCopy && webm.vcodec === 'vp9' && /from WebM, sound re-encoded to AAC \(was Opus\)/.test(webm.note), webm.note);
  let noVideo = '';
  try {
    planConversion(parseFfmpegInfo(`Input #0, mp3, from 'a.mp3':
  Duration: 00:03:00.00, start: 0.000000, bitrate: 128 kb/s
  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 128 kb/s`));
  } catch (e) {
    noVideo = (e as Error).message;
  }
  check('a file without video is refused', /no video stream/.test(noVideo), noVideo);

  console.log('\n== 2e. Save from the feed: the details the feed sends with the link (LibrarySaveRequest.hint)');
  const hint = cleanHint({ title: '  A title  ', author: 'someone', duration: 14, width: 576, height: 768, cover: 'https://p16-sign.tiktokcdn.com/x.jpeg?x-expires=1' });
  check('a feed hint is kept field by field, the title trimmed', hint?.title === 'A title' && hint.author === 'someone' && hint.duration === 14 && hint.width === 576 && hint.height === 768 && hint.cover === 'https://p16-sign.tiktokcdn.com/x.jpeg?x-expires=1', hint);
  const bad = cleanHint({ title: '', author: 42, duration: -1, width: 'wide', cover: '/api/library/thumb/x', extra: 'ignored' });
  check('an empty or wrong-typed hint is dropped (a relative cover too)', bad === undefined, bad);
  check('no hint, no object', cleanHint(undefined) === undefined && cleanHint('x') === undefined && cleanHint({}) === undefined);
  check('a long title is cut to 300', cleanHint({ title: 'x'.repeat(400) })?.title?.length === 300);
}

async function jobChecks(): Promise<void> {
  console.log('\n== 2c. Shared jobs (work that outlives its request; kept answers)');
  resetJobs();
  let runs = 0;
  let release: (() => void) | undefined;
  const slowWork = () =>
    new Promise<{ items: FeedItem[]; n: number }>((res) => {
      runs++;
      release = () => res({ items: [fakeItem('j' + runs)], n: runs });
    });
  const opts = { freshMs: 50, keepMs: 10_000, persist: true, revive: (v: { items: FeedItem[]; n: number }, age: number) => ({ ...v, age }) };
  const first = sharedJob('test|job', slowWork, opts);
  const second = sharedJob('test|job', slowWork, opts); // the same request again, while the first runs (a retry after a dropped connection)
  await new Promise((r) => setTimeout(r, 10));
  check('an identical request joins the running job instead of starting another', runs === 1, { runs });
  release!();
  const [a, b] = await Promise.all([first, second]);
  check('both requests get the same answer', a.n === 1 && b.n === 1, { a: a.n, b: b.n });
  const kept = await sharedJob('test|job', slowWork, opts);
  check('a fresh kept answer is served without running the job', kept.n === 1 && runs === 1, { runs });
  await new Promise((r) => setTimeout(r, 70));
  const stale = await sharedJob('test|job', slowWork, opts);
  check('an older kept answer is served at once, with its age', stale.n === 1 && (stale as { age?: number }).age! >= 50, { age: (stale as { age?: number }).age });
  await new Promise((r) => setTimeout(r, 20));
  check('…and the job runs again in the background', runs === 2, { runs });
  release!();
  await new Promise((r) => setTimeout(r, 20));
  const refreshed = await sharedJob('test|job', slowWork, opts);
  check('the next request gets the refreshed answer', refreshed.n === 2, { n: refreshed.n });
  await new Promise((r) => setTimeout(r, 120)); // the file write
  const files = fs.readdirSync(jobsDir());
  check('a persisted answer is on disk', files.some((f) => f.startsWith('test_job-')), { files });
  resetJobs();
  const fromDisk = await sharedJob('test|job', slowWork, { ...opts, freshMs: 60_000 });
  check('after a restart the kept answer is read back from disk', fromDisk.n === 2 && runs === 2, { n: fromDisk.n, runs });
  invalidateJobs('test|');
  check('invalidate forgets it in memory and on disk', !fs.readdirSync(jobsDir()).some((f) => f.startsWith('test_job-')));
  const after = sharedJob('test|job', slowWork, opts);
  await new Promise((r) => setTimeout(r, 10));
  check('…so the next request runs the job', runs === 3, { runs });
  release!();
  await after;
  let failing = 0;
  const failWork = () => {
    failing++;
    return Promise.reject(new Error('no'));
  };
  const err = await sharedJob('test|fail', failWork, opts).then(() => '', (e) => (e as Error).message);
  const err2 = await sharedJob('test|fail', failWork, opts).then(() => '', (e) => (e as Error).message);
  check('a failure is not kept: the next request runs the job again', err === 'no' && err2 === 'no' && failing === 2, { failing });
  resetJobs();
}

async function reservoirChecks(): Promise<void> {
  let now = 1_000_000;
  const clock = () => now;
  // Source: numbered items, with every batch repeating the previous batch's last 3 ids (like TikTok's random overlap).
  let next = 1;
  let calls = 0;
  let fail = 0;
  const source = async ({ count }: { count: number }) => {
    calls++;
    if (fail > 0) {
      fail--;
      throw new Error('empty body');
    }
    const items: FeedItem[] = [];
    for (let i = Math.max(1, next - 3); i < next; i++) items.push(fakeItem('v' + i));
    for (let i = 0; i < count; i++) items.push(fakeItem('v' + next++));
    return { items, warnings: [] };
  };
  const r = new Reservoir('test', source, { target: 20, low: 10, batch: 10, gapMs: 0, idleMs: 60_000, now: clock });
  const t1 = await r.take(5);
  check('empty stock waits for one fill and serves from it', t1.items.length === 5 && !t1.fromStock && calls === 1, { got: t1.items.length, calls });
  await new Promise((res) => setTimeout(res, 30));
  check('a low stock is refilled in the background', r.ready >= 10 && calls === 2, { ready: r.ready, calls });
  const t2 = await r.take(10);
  const seen = new Set<string>([...t1.items, ...t2.items].map((i) => i.id));
  check('second take served from stock, no duplicates', t2.fromStock && t2.items.length === 10 && seen.size === 15, { ids: t2.items.map((i) => i.id) });
  await new Promise((res) => setTimeout(res, 30));
  let drained = 0;
  while (r.ready > 0) drained += (await r.take(10)).items.length;
  check('the stock drains without repeating ids', drained > 0, { drained, calls });
  // Idle: no take() for longer than idleMs -> no background fill.
  now += 61_000;
  const callsBefore = calls;
  await new Promise((res) => setTimeout(res, 30));
  check('an idle reservoir stops asking the source', calls === callsBefore, { calls, callsBefore });
  // A failing source: take() surfaces the error, the next take retries.
  fail = 1;
  let err = '';
  try {
    await r.take(5);
  } catch (e) {
    err = (e as Error).message;
  }
  check('empty stock + source failure -> error surfaced', /empty body/.test(err), err);
  now += 5000;
  const t3 = await r.take(5);
  check('the next take retries the source and recovers', t3.items.length === 5, { got: t3.items.length });
  r.stop();
  // The last good batch: an empty stock answers with earlier videos at once, while the fill runs.
  resetLastBatches();
  {
    // Expired items are skipped (not served without play URLs), an expired cover is dropped, nothing left -> no stale answer.
    const secs = Math.floor(Date.now() / 1000);
    const hex = (t: number) => t.toString(16).padStart(8, '0');
    rememberBatch('test-expired', [
      { ...fakeItem('e1', secs - 10), cover: `https://scontent.cdninstagram.com/e1.jpg?oe=${hex(secs - 100)}` },
      { ...fakeItem('e2', secs + 3600), cover: `https://scontent.cdninstagram.com/e2.jpg?oe=${hex(secs - 100)}` },
      { ...fakeItem('e3', secs + 3600), cover: `https://scontent.cdninstagram.com/e3.jpg?oe=${hex(secs + 86400)}` },
      fakeItem('e4', secs - 1),
    ]);
    const sb = staleBatch('test-expired');
    check('stale batch skips items whose play URLs expired', !!sb && sb.map((i) => i.id).join() === 'e2,e3', { ids: sb?.map((i) => i.id) });
    check('stale batch drops a cover whose CDN URL expired, keeps a live one', !!sb && sb[0].cover === undefined && typeof sb[1].cover === 'string', { covers: sb?.map((i) => i.cover) });
    check('nothing playable left in the batch -> no stale answer', staleBatch('test-expired') === undefined);
    // `resolvable` (TikTok's For You for a viewer with an empty screen): that many expired items go out
    // without play URLs, to be looked up on the viewer's page - the account's own videos, not the guest feed.
    rememberBatch('test-bare', [fakeItem('b1', secs - 10), fakeItem('b2', secs + 3600), fakeItem('b3', secs - 10), fakeItem('b4', secs - 10)]);
    const bare = staleBatch('test-bare', 6, { resolvable: 2 });
    check('stale batch with `resolvable` hands out that many expired items too', !!bare && bare.map((i) => i.id).join() === 'b1,b2,b3', { ids: bare?.map((i) => i.id) });
    check('an expired item goes out without play URLs, a live one keeps its own', !!bare && bare[0].formats.length === 0 && bare[1].formats.length > 0 && bare[2].formats.length === 0, { formats: bare?.map((i) => i.formats.length) });
    resetLastBatches();
  }
  const staleFile = path.join(lastFeedDir(), 'test-stale.json');
  try {
    const slow = new Reservoir('stale-test', source, { target: 20, low: 10, batch: 10, gapMs: 0, idleMs: 60_000, now: clock, persistKey: 'test-stale' });
    const first = await slow.take(10);
    check('persisted reservoir: first take fills and serves fresh items', first.items.length === 10 && !first.stale, { got: first.items.length });
    await new Promise((res) => setTimeout(res, 30));
    const servedBefore = new Set(first.items.map((i) => i.id));
    while (slow.ready > 0) for (const i of (await slow.take(10)).items) servedBefore.add(i.id);
    fail = 2; // the source refuses the next two fills (the wait, then the one behind the stale answer): the stale batch must not depend on it
    const callsAtEmpty = calls;
    const t0 = Date.now();
    check('a viewer with videos on screen gets no stale batch (waits for the source)', (await slow.take(10).then(() => false, () => true)) && Date.now() - t0 >= 0, { calls });
    now += 5000;
    const stale = await slow.take(10, true);
    check('empty stock answers at once with as many earlier videos as asked (stale)', stale.stale === true && stale.items.length === 10 && Date.now() - t0 < 500, { got: stale.items.length, stale: stale.stale, ms: Date.now() - t0 });
    check('the stale items were served on an earlier take', stale.items.every((i) => servedBefore.has(i.id)), { ids: stale.items.map((i) => i.id) });
    check('a fill was started alongside the stale answer', calls === callsAtEmpty + 2, { calls, callsAtEmpty });
    await new Promise((res) => setTimeout(res, 30));
    const again = await slow.take(10, true);
    check('the next stale answer continues the batch without repeating', again.stale === true && again.items.every((i) => !stale.items.some((j) => j.id === i.id)), { ids: again.items.map((i) => i.id) });
    now += 5000;
    await new Promise((res) => setTimeout(res, 30));
    const fresh = await slow.take(10);
    check('once the source answers, takes are fresh again', fresh.items.length === 10 && !fresh.stale, { got: fresh.items.length, stale: fresh.stale });
    await new Promise((res) => setTimeout(res, 60)); // the background top-up after the last take
    const readyBefore = slow.ready;
    const cheap = slow.takeCheap(3);
    check('a prefetch takes from the stock without starting anything', !!cheap && cheap.items.length === 3 && cheap.fromStock && slow.ready === readyBefore - 3, { got: cheap?.items.length, readyBefore, ready: slow.ready });
    // An answer that never reached the viewer: its videos go back to the front of the stock.
    slow.putBack(cheap!.items);
    const backAgain = slow.takeCheap(3);
    check('videos of an undelivered answer are back at the front of the stock', slow.ready === readyBefore - 3 && !!backAgain && backAgain.items.map((i) => i.id).join() === cheap!.items.map((i) => i.id).join(), { ready: slow.ready, ids: backAgain?.items.map((i) => i.id) });
    slow.putBack(backAgain!.items);
    slow.putBack(backAgain!.items);
    check('putting the same videos back twice does not double them', slow.ready === readyBefore, { ready: slow.ready, readyBefore });
    // The home screen: a known feed with a low stock is topped up in the background; a full one is left alone.
    while (slow.ready > 0) await slow.take(10);
    const callsBeforeWarm = calls;
    check('warm-up tops a known, empty stock up', slow.warmIfKnown() === true, { ready: slow.ready });
    await new Promise((res) => setTimeout(res, 40));
    check('the warm-up fill ran', calls === callsBeforeWarm + 1 && slow.ready > 0, { calls, callsBeforeWarm, ready: slow.ready });
    check('warm-up leaves a stock at or above the low mark alone', slow.ready < 10 || slow.warmIfKnown() === false, { ready: slow.ready });
    await new Promise((res) => setTimeout(res, 40)); // any top-up that followed
    const readyAfter = slow.ready;
    slow.stop();
    await new Promise((res) => setTimeout(res, 700)); // the file writes are asynchronous (the stock one coalesced)
    check('the last good batch is on disk', fs.existsSync(staleFile), staleFile);
    const again2 = new Reservoir('stale-test-2', source, { target: 20, low: 10, batch: 10, gapMs: 0, idleMs: 60_000, now: clock, persistKey: 'test-stale' });
    check('a new reservoir starts with the stock the last one saved', again2.ready === readyAfter && readyAfter > 0, { ready: again2.ready, readyAfter });
    again2.stop();
  } finally {
    try {
      fs.rmSync(staleFile, { force: true });
      fs.rmSync(path.join(lastFeedDir(), 'test-stale.stock.json'), { force: true });
    } catch {
      /* nothing written */
    }
  }
  // keepStocked: a feed somebody uses is topped up while nobody watches, before its play URLs run out.
  resetLastBatches();
  {
    let life = 3600; // seconds the source's play URLs last
    let keepCalls = 0;
    const keepSource = async ({ count }: { count: number }) => {
      keepCalls++;
      const items: FeedItem[] = [];
      for (let i = 0; i < count; i++) items.push(fakeItem('k' + next++, Math.floor(now / 1000) + life));
      return { items, warnings: [] };
    };
    const keepOpts = { target: 20, low: 10, batch: 10, gapMs: 0, idleMs: 60_000, now: clock, persistKey: 'test-keep', keepStocked: true, keepJitterMs: 0, keepGapMs: 100 };
    const unknown = new Reservoir('keep-unknown', keepSource, keepOpts);
    await new Promise((res) => setTimeout(res, 40));
    check('keep: a feed never served before is left alone', keepCalls === 0 && unknown.ready === 0, { keepCalls });
    unknown.stop();
    rememberBatch('test-keep', [fakeItem('k-old')]); // served once before: somebody uses it
    const keep = new Reservoir('keep', keepSource, keepOpts);
    await new Promise((res) => setTimeout(res, 60));
    check('keep: a known, empty feed fills itself without a viewer', keepCalls >= 1 && keep.ready >= 10, { keepCalls, ready: keep.ready });
    const callsAfter = keepCalls;
    await new Promise((res) => setTimeout(res, 250));
    check('keep: a stock good for an hour is not asked again', keepCalls === callsAfter, { keepCalls, callsAfter });
    keep.stop();
    life = 200; // play URLs that run out within the keep margin: refilled, at most keepGapMs apart
    const soon = new Reservoir('keep-soon', keepSource, keepOpts);
    await new Promise((res) => setTimeout(res, 60));
    const c1 = keepCalls;
    await new Promise((res) => setTimeout(res, 250));
    check('keep: a stock whose play URLs are about to expire is refilled before they do', keepCalls >= c1 + 1 && keepCalls <= c1 + 4 && soon.ready > 0, { keepCalls, c1 });
    soon.stop();
    const c2 = keepCalls;
    await new Promise((res) => setTimeout(res, 250));
    check('keep: stop() ends the keeping', keepCalls === c2, { keepCalls, c2 });
    await new Promise((res) => setTimeout(res, 600)); // the coalesced stock write
    for (const f of ['test-keep.json', 'test-keep.stock.json']) fs.rmSync(path.join(lastFeedDir(), f), { force: true });
  }
  check('expiredSoon: unknown expiry is kept', !expiredSoon(fakeItem('a'), 1000));
  check('expiredSoon: far expiry is kept, near one dropped', !expiredSoon(fakeItem('a', 2000), 1000) && expiredSoon(fakeItem('a', 1), 1000));
}

const TEST_PASSWORD = 'test-password';

async function network(): Promise<void> {
  // A known password for this run (the real one is only stored as a hash).
  const crypto = await import('node:crypto');
  const salt = crypto.randomBytes(16);
  process.env.APP_PASSWORD_HASH = `scrypt:${salt.toString('hex')}:${crypto.scryptSync(TEST_PASSWORD, salt, 32).toString('hex')}`;
  // A throw-away cookie secret for this run (no file is written next to the real profile directory).
  process.env.APP_COOKIE_SECRET = crypto.randomBytes(32).toString('hex');
  const app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const http = await import('node:http');
  let cookie = '';
  /** A string body is sent as a form (the login page), anything else as JSON. */
  const call = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      const form = typeof body === 'string';
      const data = body ? Buffer.from(form ? body : JSON.stringify(body)) : undefined;
      const req = http.request(
        base + p,
        {
          method,
          headers: {
            ...(data ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'content-length': String(data.length) } : {}),
            origin: 'http://localhost:5173',
            ...(cookie ? { cookie } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  try {
    console.log('\n== site password');
    const health = await call('GET', '/api/health');
    check('health is public', health.status === 200, health.status);
    const noCookieApi = await call('POST', '/api/resolve', { url: TEST_MP4 });
    check('API without cookie -> 401', noCookieApi.status === 401, noCookieApi.status);
    const noCookiePage = await call('GET', '/feed.html?x=1');
    check('page without cookie -> redirect to /login', noCookiePage.status === 303 && noCookiePage.headers.location === '/login?next=%2Ffeed.html%3Fx%3D1', noCookiePage.headers.location);
    const loginPage = await call('GET', '/login?next=/feed.html');
    check('login page is served', loginPage.status === 200 && loginPage.body.toString().includes('name="password"'), loginPage.status);
    const wrong = await call('POST', '/login', 'password=nope&next=%2Ffeed.html');
    check('wrong password -> 401, no cookie', wrong.status === 401 && !wrong.headers['set-cookie'], wrong.status);
    const evil = await call('POST', '/login', `password=${TEST_PASSWORD}&next=%2F%2Fevil.example`);
    check('open redirect refused', evil.status === 303 && evil.headers.location === '/', evil.headers.location);
    // Browsers drop tabs/newlines before parsing: "/\t/evil.example" would become "//evil.example".
    for (const [label, next] of [
      ['tab', '%2F%09%2Fevil.example'],
      ['newline', '%2F%0A%2Fevil.example'],
      ['backslash', '%2F%5Cevil.example'],
      ['scheme', 'https%3A%2F%2Fevil.example%2F'],
    ]) {
      const r = await call('POST', '/login', `password=${TEST_PASSWORD}&next=${next}`);
      check(`open redirect refused (${label})`, r.status === 303 && r.headers.location === '/', r.headers.location);
    }
    const ok = await call('POST', '/login', `password=${encodeURIComponent(TEST_PASSWORD)}&next=%2Ffeed.html%3Fx%3D1`);
    const setCookie = String(ok.headers['set-cookie'] || '');
    check('right password -> cookie + redirect (query kept)', ok.status === 303 && ok.headers.location === '/feed.html?x=1' && /^sa_auth=\d+\.[\w-]{43};.*HttpOnly/.test(setCookie), { status: ok.status, setCookie });
    const forged = await call('GET', '/api/session', undefined, { cookie: setCookie.split(';')[0].replace(/=\d+\./, '=1.') });
    check('forged cookie -> 401', forged.status === 401, forged.status);
    // A token signed the way an attacker who read the public repository would try: HMAC with a key
    // derived from the (public) password hash alone must NOT be accepted.
    const issued = Math.floor(Date.now() / 1000);
    const publicKey = crypto.createHash('sha256').update('streamanywhere-cookie|' + process.env.APP_PASSWORD_HASH).digest();
    const minted = `${issued}.${crypto.createHmac('sha256', publicKey).update(`sa1.${issued}`).digest('base64url')}`;
    const mintedRes = await call('GET', '/api/session', undefined, { cookie: `sa_auth=${minted}` });
    check('cookie minted from the public hash alone -> 401', mintedRes.status === 401, mintedRes.status);
    cookie = setCookie.split(';')[0];
    const withCookie = await call('GET', '/api/session');
    check('API with cookie -> 200', withCookie.status === 200, withCookie.status);
    // Behind the loopback proxy (Caddy) the client address comes from X-Forwarded-For, so the per-IP
    // /login limit (10 a minute) is per visitor: 10 wrong attempts from one address do not lock out another.
    for (let i = 0; i < 10; i++) await call('POST', '/login', 'password=nope&next=%2F', { 'x-forwarded-for': '203.0.113.9' });
    const limited = await call('POST', '/login', 'password=nope&next=%2F', { 'x-forwarded-for': '203.0.113.9' });
    check('11th wrong password from one address -> 429', limited.status === 429, limited.status);
    const other = await call('POST', '/login', `password=${encodeURIComponent(TEST_PASSWORD)}&next=%2F`, { 'x-forwarded-for': '198.51.100.7' });
    check('another address still signs in', other.status === 303, other.status);

    console.log('\n== 3. Proxy Range relay (public CORS MP4)');
    const r = await call('POST', '/api/resolve', { url: TEST_MP4 });
    check('resolve passthrough 200', r.status === 200, r.status);
    const resolved = JSON.parse(r.body.toString()) as ResolveResponse;
    const f = resolved.formats[0];
    check('server probe sees ACAO *', f.serverProbe?.headers.accessControlAllowOrigin === '*', f.serverProbe?.headers);
    check('proxy url offered (host allowlisted)', typeof f.proxyUrl === 'string', f.proxyUrl);
    if (f.proxyUrl) {
      const ranged = await call('GET', f.proxyUrl, undefined, { range: 'bytes=4-11' });
      check('proxy returns 206 for Range', ranged.status === 206, ranged.status);
      check('proxy forwards Content-Range', /^bytes 4-11\/\d+$/.test(String(ranged.headers['content-range'])), ranged.headers['content-range']);
      check('proxy body is the ftyp box tag', ranged.body.toString('latin1').startsWith('ftyp'), ranged.body.toString('latin1'));
      check('proxy sets CORS origin', ranged.headers['access-control-allow-origin'] === 'http://localhost:5173', ranged.headers['access-control-allow-origin']);
      check('proxy exposes Content-Range', String(ranged.headers['access-control-expose-headers']).includes('Content-Range'));
      const head = await call('HEAD', f.proxyUrl);
      check('proxy HEAD 200 with Content-Length', head.status === 200 && Number(head.headers['content-length']) > 0, head.headers['content-length']);
      const open = await call('GET', '/api/media/doesnotexist');
      check('unknown media id -> 404', open.status === 404);
    }
    const bad = await call('POST', '/api/resolve', { url: 'https://example.com/video.mp4' });
    const badJson = JSON.parse(bad.body.toString()) as ResolveResponse;
    check('non-allowlisted host gets no proxy url', bad.status === 200 && badJson.formats[0].proxyUrl === undefined, badJson.warnings);

    console.log('\n== explore feed (network)');
    const feed = await call('POST', '/api/feed', { source: 'explore', count: 6 }, { origin: 'http://localhost:5173' });
    check('explore feed 200', feed.status === 200, feed.status === 200 ? undefined : feed.body.toString().slice(0, 300));
    if (feed.status === 200) {
      const fj = JSON.parse(feed.body.toString()) as FeedResponse;
      check('explore feed has items', fj.items.length > 0, { items: fj.items.length, warnings: fj.warnings });
      const first = fj.items[0];
      if (first) {
        const f0 = first.formats[0];
        check('feed item has author, id and an H.264 or playable format', Boolean(first.id && first.author.uniqueId && f0), { id: first.id, author: first.author.uniqueId, format: f0?.id });
        check('feed format offers a direct URL and a proxy URL', Boolean(f0?.directUrl && f0?.proxyUrl), { direct: f0?.directKind, proxy: f0?.proxyUrl });
        if (f0?.proxyUrl) {
          const viaProxy = await call('GET', f0.proxyUrl, undefined, { range: 'bytes=0-15' });
          check('feed item via proxy -> 206 and MP4 bytes', viaProxy.status === 206 && viaProxy.body.toString('latin1').includes('ftyp'), { status: viaProxy.status, host: viaProxy.headers['x-proxy-upstream-host'] });
        }
        if (f0?.directUrl) {
          const { res, status } = await openUpstream(f0.directUrl, { allowlist: ['*.tiktok.com', '*.tiktokcdn.com', '*.tiktokcdn-us.com', '*.tiktokcdn-eu.com'], maxRedirects: 5, headers: { range: 'bytes=0-15', origin: 'http://localhost:5173' } });
          const acao = res.headers['access-control-allow-origin'];
          res.destroy();
          check('feed direct URL without cookies -> 206 with ACAO *', status === 206 && acao === '*', { status, acao });
        }
      }
    }
    const session = await call('GET', '/api/session');
    check('session status endpoint answers', session.status === 200 && typeof JSON.parse(session.body.toString()).state === 'string', JSON.parse(session.body.toString()));

    console.log(`\n== 4. Live TikTok resolution (${TIKTOK_URL})`);
    const t = await call('POST', '/api/resolve', { url: TIKTOK_URL });
    check('resolve tiktok 200', t.status === 200, t.status === 200 ? undefined : t.body.toString().slice(0, 300));
    if (t.status === 200) {
      const tt = JSON.parse(t.body.toString()) as ResolveResponse;
      console.log(`   resolver=${tt.resolver} id=${tt.id} author=${tt.author} ${tt.width}x${tt.height} ${tt.duration}s formats=${tt.formats.length}`);
      const h264 = tt.formats.find((x) => x.codec === 'h264');
      check('has an H.264 format', Boolean(h264), tt.formats.map((x) => x.id + ':' + x.codec));
      if (h264) {
        check('H.264 format has a cookie-free direct URL', Boolean(h264.directUrl), h264.directKind);
        check('server probe of direct URL: 206 + ACAO *', h264.serverProbe?.status === 206 && h264.serverProbe.headers.accessControlAllowOrigin === '*', h264.serverProbe?.headers);
        // The cookie-bound URL must fail without cookies and succeed via the proxy
        if (h264.proxyUrl) {
          const viaProxy = await call('GET', h264.proxyUrl, undefined, { range: 'bytes=0-15' });
          check('TikTok via proxy -> 206 and MP4 bytes', viaProxy.status === 206 && viaProxy.body.toString('latin1').includes('ftyp'), { status: viaProxy.status, host: viaProxy.headers['x-proxy-upstream-host'] });
        }
        if (h264.directUrl) {
          // Server-side imitation of what the browser does: no cookies, Origin set
          const { res, status } = await openUpstream(h264.directUrl, { allowlist: ['*'], headers: { origin: 'http://localhost:5173', range: 'bytes=0-1' } });
          res.destroy();
          check('direct CDN URL without cookies -> 206', status === 206, status);
        }
      }
    }
  } finally {
    await mirrorChecks(check, cookie, base, base.replace(/^http/, 'ws'));
    await app.close();
  }
}

/**
 * Lookups that arrive together each get a daemon of their own (or wait for one): before 2026-10-14
 * they could all land on the same idle daemon and all but the last never settled.
 */
/** A videoRenderer shaped like the ones youtubei/v1/search returned on 2026-11-20 (trimmed). */
function ytVideo(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    videoRenderer: {
      videoId: id,
      title: { runs: [{ text: `Video ${id}` }] },
      ownerText: { runs: [{ text: 'ElectricBikeReview.com', navigationEndpoint: { browseEndpoint: { browseId: 'UCcJGe_WM6xKnB_J8ynIYx2A', canonicalBaseUrl: '/@ElectricBikeReview' } } }] },
      lengthText: { simpleText: '51:20' },
      viewCountText: { simpleText: '139,516 views' },
      publishedTimeText: { simpleText: '3 months ago' },
      thumbnail: {
        thumbnails: [
          { url: `https://i.ytimg.com/vi/${id}/hq720.jpg?sqp=-oaymwEcCOgCEMoBSFXyq4qpAw4IARUAAIhCGAFwAcABBg==&rs=AOn4CLDA&usqp=CBQ`, width: 360, height: 202 },
          { url: `https://i.ytimg.com/vi/${id}/hq720.jpg?sqp=-oaymwEcCNAFEJQDSFXyq4qpAw4IARUAAIhCGAFwAcABBg==&rs=AOn4CLD6&usqp=CBQ`, width: 720, height: 404 },
        ],
      },
      badges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_SIMPLE', label: '4K' } }],
      thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: 'DEFAULT', text: { simpleText: '51:20' } } }],
      ...extra,
    },
  };
}
const ytFirstPage = (items: unknown[], token?: string): unknown => ({
  responseContext: { visitorData: 'CgtWSVNJVE9SLUlE' },
  contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: items } }, ...(token ? [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } }] : [])] } } } },
});
const ytNextPage = (items: unknown[], token?: string): unknown => ({
  onResponseReceivedCommands: [{ appendContinuationItemsAction: { continuationItems: [{ itemSectionRenderer: { contents: items } }, ...(token ? [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } }] : [])] } }],
});
const ytIds = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(11 - prefix.length, '0')}`);

async function youtubeSearchOfflineChecks(): Promise<void> {
  console.log('\n== 5b. YouTube direct search (offline)');
  check('durations', parseDuration('51:20') === 3080 && parseDuration('1:02:03') === 3723 && parseDuration('0:07') === 7 && parseDuration('LIVE') === undefined && parseDuration(undefined) === undefined);
  check('view counts', parseViews('139,516 views') === 139516 && parseViews('1 view') === 1 && parseViews('No views') === 0 && parseViews('') === undefined);
  const e0 = videoRendererToEntry(ytVideo('jgZkBxnn0K0').videoRenderer);
  check('videoRenderer -> the flat entry yt-dlp would give', e0?.id === 'jgZkBxnn0K0' && e0.title === 'Video jgZkBxnn0K0' && e0.channel === 'ElectricBikeReview.com' && e0.channel_id === 'UCcJGe_WM6xKnB_J8ynIYx2A' && e0.uploader_id === '@ElectricBikeReview' && e0.duration === 3080 && e0.view_count === 139516 && e0.live_status === undefined && e0.thumbnails.length === 2, e0);
  check('thumbnail URLs lose usqp= and keep their signature', e0?.thumbnails[1].url === 'https://i.ytimg.com/vi/jgZkBxnn0K0/hq720.jpg?sqp=-oaymwEcCNAFEJQDSFXyq4qpAw4IARUAAIhCGAFwAcABBg==&rs=AOn4CLD6', e0?.thumbnails[1].url);
  const item = e0 && entryToFeedItem(e0);
  check('the entry becomes the same feed item as a yt-dlp one', Boolean(item) && item!.canonicalUrl === 'https://www.youtube.com/watch?v=jgZkBxnn0K0' && item!.author.uniqueId === 'ElectricBikeReview' && item!.author.nickname === 'ElectricBikeReview.com' && item!.author.id === 'UCcJGe_WM6xKnB_J8ynIYx2A' && item!.duration === 3080 && item!.stats.plays === 139516 && item!.cover!.includes('hq720.jpg') && item!.cover!.includes('CNAFEJQD') && item!.formats.length === 0, item);
  const liveE = videoRendererToEntry(ytVideo('LiveLiveLiv', { badges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' } }], lengthText: undefined }).videoRenderer);
  const soonE = videoRendererToEntry(ytVideo('SoonSoonSoo', { upcomingEventData: { startTime: '1795300000' } }).videoRenderer);
  check('live and upcoming results are marked (and dropped like yt-dlp ones)', liveE?.live_status === 'is_live' && soonE?.live_status === 'is_upcoming' && entryToFeedItem(liveE!) === undefined && entryToFeedItem(soonE!) === undefined);
  check('an encoded @handle is decoded', videoRendererToEntry(ytVideo('jgZkBxnn0K0', { ownerText: { runs: [{ text: 'X', navigationEndpoint: { browseEndpoint: { browseId: 'UCx', canonicalBaseUrl: '/@%E3%81%82' } } }] } }).videoRenderer)?.uploader_id === '@あ');
  check('a renderer without a valid id is skipped', videoRendererToEntry({ videoId: 'short' }) === undefined && videoRendererToEntry(undefined) === undefined);

  const p1 = parseSearchAnswer(ytFirstPage([ytVideo('aaaaaaaaaaa'), ytVideo('bbbbbbbbbbb'), ytVideo('aaaaaaaaaaa')], 'TOKEN-2'));
  check('first page: videos in order, repeats dropped, token and visitor id kept', p1.entries.map((e) => e.id).join(',') === 'aaaaaaaaaaa,bbbbbbbbbbb' && p1.token === 'TOKEN-2' && p1.visitorData === 'CgtWSVNJVE9SLUlE', p1);
  const p2 = parseSearchAnswer(ytNextPage([ytVideo('ccccccccccc')]));
  check('continuation page: videos read, no token at the end', p2.entries.length === 1 && p2.entries[0].id === 'ccccccccccc' && p2.token === undefined, p2);
  check('an empty result list is not an error', parseSearchAnswer(ytFirstPage([])).entries.length === 0);
  const layoutError = (json: unknown): boolean => {
    try {
      parseSearchAnswer(json);
      return false;
    } catch (e) {
      return e instanceof SearchLayoutError;
    }
  };
  check('an answer without a result list is a layout error (yt-dlp answers instead)', layoutError({ responseContext: {} }) && layoutError(null));
  check('videos only in an unknown renderer are a layout error, not "no results"', layoutError(ytFirstPage([{ lockupViewModel: { contentId: 'x', rendererContext: { commandContext: { onTap: { watchEndpoint: { videoId: 'jgZkBxnn0K0' } } } } } }])));

  // pages over a scripted YouTube: 20, then 5 (2 of them repeats), then 19, then the end
  const pages = [ytFirstPage(ytIds('a', 20).map((id) => ytVideo(id)), 'T2'), ytNextPage([...ytIds('a', 2), ...ytIds('b', 3)].map((id) => ytVideo(id)), 'T3'), ytNextPage(ytIds('c', 19).map((id) => ytVideo(id)), 'T4'), ytNextPage([])];
  const sent: { body: Record<string, unknown>; visitor?: string }[] = [];
  const scripted: SearchTransport = async (body, _v, visitor) => {
    sent.push({ body, visitor });
    const i = body.continuation === undefined ? 0 : Number(String(body.continuation).slice(1)) - 1;
    return pages[i];
  };
  setSearchTransport(scripted);
  const noLog = (): void => undefined;
  const s0 = await searchDirect('Test Query', 0, 20, noLog);
  check('page 0: one request with the query and the Videos filter', s0.entries.length === 20 && s0.hasMore && s0.requests === 1 && sent[0].body.query === 'Test Query' && sent[0].body.params === VIDEOS_ONLY && sent[0].visitor === undefined, { n: s0.entries.length, req: s0.requests });
  const s1 = await searchDirect('test query', 20, 20, noLog);
  const s1Ids = s1.entries.map((e) => e.id);
  check('page 1: continuations until 20 new videos, repeats of page 0 skipped, visitor id sent', s1.entries.length === 20 && s1.hasMore && s1.requests === 2 && !s1Ids.some((id) => id.startsWith('a')) && s1Ids.join(',').startsWith('b0000000000,b0000000001,b0000000002,c0000000000') && sent[1].body.continuation === 'T2' && sent[2].body.continuation === 'T3' && sent[1].visitor === 'CgtWSVNJVE9SLUlE', { n: s1.entries.length, req: s1.requests, ids: s1Ids.slice(0, 4) });
  const again = await searchDirect('test query', 20, 20, noLog);
  check('a page already fetched is answered without a request', again.requests === 0 && again.entries.length === 20);
  const s2 = await searchDirect('test query', 40, 20, noLog);
  const s2Ids = s2.entries.map((e) => e.id);
  check('the videos page 1 had no room for start page 2, then the results end', s2Ids.join(',') === 'c0000000017,c0000000018' && !s2.hasMore && s2.requests === 1, { ids: s2Ids, s2: { hasMore: s2.hasMore, requests: s2.requests } });
  const s3 = await searchDirect('test query', 60, 20, noLog);
  check('past the end: nothing more, and no request', s3.entries.length === 0 && !s3.hasMore && s3.requests === 0, s3);
  setSearchTransport(async () => ytFirstPage([]));
  const none = await searchDirect('nothing at all', 0, 20, noLog);
  check('a query without results: an empty page, nothing more', none.entries.length === 0 && !none.hasMore && none.requests === 1, none);

  sent.length = 0;
  setSearchTransport(async (body) => {
    sent.push({ body });
    return body.continuation === undefined ? pages[0] : pages[1];
  });
  const cold = await searchDirect('cold start', 20, 20, noLog);
  check('page 1 asked first (after a restart) walks from page 0', cold.entries.length > 0 && sent[0].body.query === 'cold start' && sent.length >= 2, { sent: sent.length });

  let calls = 0;
  setSearchTransport(async () => {
    calls++;
    if (calls === 1) throw new Error('YouTube search answered 503');
    return pages[0];
  });
  let threw = false;
  try {
    await searchDirect('flaky', 0, 20, noLog);
  } catch {
    threw = true;
  }
  const retry = await searchDirect('flaky', 0, 20, noLog);
  check('a failed request throws, and the next try starts clean', threw && retry.entries.length === 20, { threw, n: retry.entries.length });

  setSearchTransport(scripted);
  const both = await Promise.all([searchDirect('together', 0, 20, noLog), searchDirect('together', 20, 20, noLog)]);
  check('two pages of one query asked at once are fetched in turn', both[0].entries.length === 20 && both[1].entries.length > 0 && !both[1].entries.some((e) => both[0].entries.some((x) => x.id === e.id)));

  check('client version read from a youtube.com page', clientVersionFromPage('..."INNERTUBE_CLIENT_VERSION":"2.20261118.01.00","INNERTUBE_CLIENT_NAME":"WEB"...') === '2.20261118.01.00' && clientVersionFromPage('<html></html>') === undefined);
  const prev = process.env.YOUTUBE_SEARCH;
  process.env.YOUTUBE_SEARCH = 'ytdlp';
  const off = !directSearchEnabled() && youtubeSearchStatus().mode === 'ytdlp';
  if (prev === undefined) delete process.env.YOUTUBE_SEARCH;
  else process.env.YOUTUBE_SEARCH = prev;
  check('YOUTUBE_SEARCH=ytdlp switches the direct path off', off && directSearchEnabled() === (prev === undefined || !/^ytdlp$/i.test(prev)));
  setSearchTransport(undefined);
}

// ---- YouTube code sign-in (youtubeTv.ts): the shapes measured 2026-11-20 with a real account
const tvTile = (id: string, extra: Record<string, unknown> = {}): { tileRenderer: Record<string, unknown> } => ({
  tileRenderer: {
    style: 'TILE_STYLE_YTLR_DEFAULT',
    header: { tileHeaderRenderer: { thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg?sqp=-oaymwEVCMACELQB&rs=AOn4`, width: 320, height: 180 }] }, thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { text: { simpleText: '11:36' }, style: 'DEFAULT' } }] } },
    metadata: {
      tileMetadataRenderer: {
        title: { simpleText: `Video ${id}` },
        lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { runs: [{ text: 'Some Channel' }] } } }] } }, { lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '24K views' } } }, { lineItemRenderer: { text: { simpleText: '•' } } }, { lineItemRenderer: { text: { simpleText: '4 months ago' } } }] } }],
      },
    },
    onSelectCommand: { clickTrackingParams: 'x', watchEndpoint: { videoId: id } },
    contentId: id,
    contentType: 'TILE_CONTENT_TYPE_VIDEO',
    ...extra,
  },
});
const tvShelf = (items: unknown[]): unknown => ({ shelfRenderer: { content: { horizontalListRenderer: { items, continuations: [{ nextContinuationData: { continuation: 'SHELF-MORE' } }] } } } });
const tvFirst = (shelves: unknown[], token?: string): unknown => ({ contents: { tvBrowseRenderer: { content: { tvSurfaceContentRenderer: { content: { sectionListRenderer: { contents: shelves, ...(token ? { continuations: [{ nextContinuationData: { continuation: token } }] } : {}) } } } } } } });
const tvMore = (shelves: unknown[], token?: string): unknown => ({ continuationContents: { sectionListContinuation: { contents: shelves, ...(token ? { continuations: [{ nextContinuationData: { continuation: token } }] } : {}) } } });

async function youtubeTvOfflineChecks(): Promise<void> {
  console.log('\n== 5d. YouTube code sign-in (offline)');
  const page = '<html>..."INNERTUBE_CLIENT_NAME":"TVHTML5","INNERTUBE_CLIENT_VERSION":"7.20261118.19.00"...;var x={clientId:"111-tv.apps.googleusercontent.com",u:"tv-secret-0001"};var y={clientId:"222-other.apps.googleusercontent.com",u:"other-secret-02"}</html>';
  const c = tvClientFromPage(page);
  check('the TV client is the first id/secret pair of youtube.com/tv', c?.clientId === '111-tv.apps.googleusercontent.com' && c.clientSecret === 'tv-secret-0001' && c.clientVersion === '7.20261118.19.00' && tvClientFromPage('<html></html>') === undefined, c);
  check('compact view counts', parseCompactViews('24K views') === 24000 && parseCompactViews('1.2M views') === 1200000 && parseCompactViews('411 views') === 411 && parseCompactViews('1 view') === 1 && parseCompactViews('4K watching') === undefined && parseCompactViews('4 months ago') === undefined);
  const e0 = tileToEntry(tvTile('COiRELUI-to').tileRenderer);
  check('a video tile -> the flat entry', e0?.id === 'COiRELUI-to' && e0.title === 'Video COiRELUI-to' && e0.channel === 'Some Channel' && e0.duration === 696 && e0.view_count === 24000 && e0.live_status === undefined && e0.thumbnails.length === 1, e0);
  const short = tileToEntry(tvTile('_HijB-vwuIc', { style: 'TILE_STYLE_YTLR_SHORTS', contentType: 'TILE_CONTENT_TYPE_SHORTS', onSelectCommand: { reelWatchEndpoint: { videoId: '_HijB-vwuIc' } }, metadata: { tileMetadataRenderer: { title: { simpleText: 'A Short' } } }, header: { tileHeaderRenderer: { thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/_HijB-vwuIc/oar2.jpg', width: 405, height: 720 }] } } } }).tileRenderer);
  check('a Shorts tile is a video too (no channel line, no length)', short?.id === '_HijB-vwuIc' && short.title === 'A Short' && short.channel === undefined && short.duration === undefined && entryToFeedItem(short)?.cover === 'https://i.ytimg.com/vi/_HijB-vwuIc/oar2.jpg', short);
  const show = tileToEntry(tvTile('ESvls8ZUg58', { onSelectCommand: { browseEndpoint: { browseId: 'VLPL123' } } }).tileRenderer);
  const liveT = tileToEntry(tvTile('YNdaOUe_ahE', { header: { tileHeaderRenderer: { thumbnailOverlays: [{ thumbnailOverlayResumePlaybackRenderer: {} }, { thumbnailOverlayTimeStatusRenderer: { text: { simpleText: 'LIVE' }, style: 'LIVE' } }] } } }).tileRenderer);
  check('shows and films are skipped, live streams are marked (and dropped)', show === undefined && liveT?.live_status === 'is_live' && entryToFeedItem(liveT!) === undefined, { show, liveT });
  const first = parseTvFeed(tvFirst([{ adSlotRenderer: { fulfillmentContent: tvTile('AdAdAdAdAdA') } }, tvShelf([{ adSlotRenderer: { x: tvTile('AdAdAdAdAd2') } }, tvTile('aaaaaaaaaa1'), tvTile('aaaaaaaaaa2')]), tvShelf([tvTile('aaaaaaaaaa2'), tvTile('aaaaaaaaaa3'), tvTile('ShowShowSho', { onSelectCommand: { browseEndpoint: {} } })])], 'PAGE-2'));
  check('a home answer: videos once each, ads and shows left out, the list\'s own "more" token', first.entries.map((e) => e.id).join() === 'aaaaaaaaaa1,aaaaaaaaaa2,aaaaaaaaaa3' && first.token === 'PAGE-2', first);
  const more = parseTvFeed(tvMore([tvShelf([tvTile('bbbbbbbbbb1')])]));
  check('a "load more" answer, and the end of the feed', more.entries.length === 1 && more.token === undefined);
  let layout = false;
  try {
    parseTvFeed({ contents: { somethingNew: {} } });
  } catch (e) {
    layout = e instanceof TvLayoutError;
  }
  check('an unknown layout is an error, not an empty feed', layout);
  check('a guest answer (a sign-in nudge, no videos) is an empty feed', parseTvFeed(tvFirst([{ shelfRenderer: { content: { feedNudgeRenderer: {} } } }])).entries.length === 0);
  const acc = accountFromAccountsList({ contents: [{ accountSectionListRenderer: { contents: [{ accountItemSectionRenderer: { contents: [{ accountItem: { accountName: { simpleText: 'Other' }, isSelected: false } }, { accountItem: { accountName: { simpleText: 'Mario' }, channelHandle: { simpleText: '@mario' }, isSelected: true, accountPhoto: { thumbnails: [{ url: 'https://yt3.ggpht.com/small' }, { url: 'https://yt3.ggpht.com/big' }] } } }] } }] } }] });
  check('the account is the identity the code was approved for', acc?.name === 'Mario' && acc.handle === 'mario' && acc.avatar === 'https://yt3.ggpht.com/big' && accountFromAccountsList({ contents: [] }) === undefined, acc);

  // The whole flow against a scripted Google/YouTube.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-tv-'));
  const prevFiles = [process.env.YOUTUBE_OAUTH_FILE, process.env.YOUTUBE_TV_CLIENT_FILE];
  process.env.YOUTUBE_OAUTH_FILE = path.join(dir, 'oauth.json');
  process.env.YOUTUBE_TV_CLIENT_FILE = path.join(dir, 'client.json');
  const calls: { url: string; body: any; auth?: string }[] = [];
  let approved = false;
  let access = 'access-1';
  let refreshOk = true;
  let revoked = '';
  const feeds: unknown[] = [];
  const scripted: TvTransport = async (url, body, headers) => {
    calls.push({ url, body, auth: headers.authorization });
    const ok = (j: unknown) => ({ status: 200, text: JSON.stringify(j) });
    if (url === 'https://www.youtube.com/tv') return { status: 200, text: page };
    if (url.endsWith('/o/oauth2/device/code')) return ok({ device_code: 'DEVICE', user_code: 'ABCD-EFGH', expires_in: 1800, interval: 5, verification_url: 'https://www.google.com/device' });
    if (url.endsWith('/o/oauth2/token')) {
      const b = body as any;
      if (b.grant_type === 'refresh_token') return refreshOk ? ((access = 'access-2'), ok({ access_token: access, expires_in: 3600 })) : { status: 400, text: JSON.stringify({ error: 'invalid_grant' }) };
      return approved ? ok({ access_token: access, refresh_token: 'REFRESH', expires_in: 3600 }) : ok({ error: 'authorization_pending' });
    }
    if (url.includes('/o/oauth2/revoke')) return (revoked = url), ok({});
    if (headers.authorization !== `Bearer ${access}`) return { status: 401, text: '{}' };
    if (url.includes('/account/accounts_list')) return ok({ contents: [{ accountSectionListRenderer: { contents: [{ accountItemSectionRenderer: { contents: [{ accountItem: { accountName: { simpleText: 'Mario' }, channelHandle: { simpleText: '@mario' }, isSelected: true } }] } }] } }] });
    if (url.includes('/browse')) return ok(feeds.shift() ?? tvMore([]));
    return { status: 404, text: '' };
  };
  setTvTransport(scripted);
  const noLog = (): void => undefined;
  try {
    check('nobody is signed in at the start', !tvSignedIn() && (await tvAccount(noLog)).loggedIn === false);
    const pending = await requestCode(noLog);
    const reqBody = calls.find((x) => x.url.endsWith('/device/code'))?.body;
    check('a code is asked for with the client of the TV page', pending.userCode === 'ABCD-EFGH' && pending.url === 'https://www.google.com/device' && pending.intervalMs === 5000 && pending.expiresAt > Date.now() + 29 * 60 * 1000 && reqBody.client_id === '111-tv.apps.googleusercontent.com' && typeof reqBody.device_id === 'string', { pending, reqBody });
    check('not approved yet -> pending, nothing saved', (await pollCode(pending)) === 'pending' && !tvSignedIn());
    approved = true;
    check('approved -> the sign-in is saved (private file)', (await pollCode(pending)) === 'approved' && tvSignedIn() && JSON.parse(fs.readFileSync(process.env.YOUTUBE_OAUTH_FILE, 'utf8')).refreshToken === 'REFRESH');
    const who = await tvAccount(noLog);
    check('YouTube names the account', who.ok && who.loggedIn && who.handle === 'mario' && who.name === 'Mario', who);
    feeds.push(tvFirst([tvShelf([tvTile('aaaaaaaaaa1'), tvTile('aaaaaaaaaa2')])], 'P2'), tvMore([tvShelf([tvTile('aaaaaaaaaa2'), tvTile('bbbbbbbbbb1')])], 'P3'), tvMore([tvShelf([tvTile('cccccccccc1')])], 'P4'));
    const f1 = await tvHomeFeed(3, noLog);
    const browse = calls.filter((x) => x.url.includes('/browse'));
    check('a fill walks "load more" until it has enough new videos', f1.entries.map((e) => e.id).join() === 'aaaaaaaaaa1,aaaaaaaaaa2,bbbbbbbbbb1' && f1.requests === 2 && browse[0].body.browseId === 'FEtopics' && browse[1].body.continuation === 'P2' && browse[0].body.context.client.clientName === 'TVHTML5', f1);
    const f2 = await tvHomeFeed(3, noLog);
    check('the next fill continues where the last one stopped', f2.entries.map((e) => e.id).join() === 'cccccccccc1' && calls.filter((x) => x.url.includes('/browse'))[2].body.continuation === 'P3', f2);
    access = 'rotated-at-google'; // the saved access token stops working: a 401, then a refresh
    feeds.push(tvFirst([tvShelf([tvTile('dddddddddd1')])]));
    const before = calls.filter((x) => (x.body as any)?.grant_type === 'refresh_token').length;
    const f3 = await tvHomeFeed(1, noLog).catch((e) => e);
    const refreshes = calls.filter((x) => (x.body as any)?.grant_type === 'refresh_token').length - before;
    check('a refused access token is renewed once and the call repeated', !(f3 instanceof Error) && f3.entries.length === 1 && refreshes === 1 && access === 'access-2', f3);
    access = 'rotated-again';
    refreshOk = false;
    const dead = await tvHomeFeed(1, noLog).catch((e) => e);
    const whoDead = await tvAccount(noLog);
    check('a sign-in Google dropped is an auth error, and the account check says signed out', dead instanceof TvAuthError && whoDead.ok && !whoDead.loggedIn, { dead: String(dead), whoDead });
    await tvForget(true, noLog);
    check('sign out deletes the file and withdraws the sign-in at Google', !tvSignedIn() && !fs.existsSync(process.env.YOUTUBE_OAUTH_FILE) && revoked.includes('token=REFRESH'), revoked);
  } finally {
    setTvTransport(undefined);
    if (prevFiles[0] === undefined) delete process.env.YOUTUBE_OAUTH_FILE;
    else process.env.YOUTUBE_OAUTH_FILE = prevFiles[0];
    if (prevFiles[1] === undefined) delete process.env.YOUTUBE_TV_CLIENT_FILE;
    else process.env.YOUTUBE_TV_CLIENT_FILE = prevFiles[1];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function youtubeSearchNetworkChecks(): Promise<void> {
  console.log('\n== 5c. YouTube search, live');
  const logs: string[] = [];
  const log = (m: string): void => {
    logs.push(m);
  };
  const failed = (e: unknown): undefined => {
    logs.push(`threw: ${(e as Error).message}`);
    return undefined;
  };
  const before = youtubeSearchStatus();
  const t0 = Date.now();
  const r0 = await searchYouTube('electric bikes review', 0, log).catch(failed);
  const ms0 = Date.now() - t0;
  const after = youtubeSearchStatus();
  const usedDirect = after.direct === before.direct + 1 && after.fallback === before.fallback;
  const items0 = r0?.items || [];
  check('a real search is answered by the direct path', usedDirect && items0.length >= 10, { ms: ms0, items: items0.length, logs, status: after });
  const first = items0[0];
  check('its results carry what the feed shows (title, channel, duration, views, cover)', Boolean(first?.desc && first.author.nickname && first.author.id && first.duration && first.stats.plays !== undefined && first.cover?.startsWith('https://i.ytimg.com/')), first);
  check('the first page took under 5 s', ms0 < 5000, ms0);
  const t1 = Date.now();
  const r1 = await searchYouTube('electric bikes review', r0?.offset ?? 20, log).catch(failed);
  const items1 = r1?.items || [];
  const fresh = items1.filter((it) => !items0.some((x) => x.id === it.id));
  check('"more" brings only new videos', fresh.length >= 10 && fresh.length === items1.length, { ms: Date.now() - t1, items: items1.length, fresh: fresh.length });

  if (!(await detectYtDlp()).available) {
    console.log('(fallback check skipped: no yt-dlp on this machine)');
    return;
  }
  setSearchTransport(async () => {
    throw new Error('simulated: YouTube changed something');
  });
  const fb0 = youtubeSearchStatus().fallback;
  const t2 = Date.now();
  const rf = await searchYouTube('sourdough starter tips', 0, log).catch(failed);
  setSearchTransport(undefined);
  const st = youtubeSearchStatus();
  check('when the direct path fails, yt-dlp still answers the search', (rf?.items.length || 0) >= 10 && st.fallback === fb0 + 1 && Boolean(st.lastFallback?.reason.includes('simulated')), { ms: Date.now() - t2, items: rf?.items.length, status: st, logs: logs.slice(-2) });
}

// ---- YouTube's player API asked directly (youtubePlayer.ts): the shapes measured 2026-11-22
const ytFmt = (itag: number, mimeType: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  itag,
  mimeType,
  url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=${itag}&expire=1900000000&c=VISIONOS`,
  bitrate: 1_000_000,
  ...extra,
});
const ytSound = (lang: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ytFmt(140, 'audio/mp4; codecs="mp4a.40.2"', { bitrate: 131_000, audioTrack: { displayName: name, id: `${lang}.3`, audioIsDefault: false }, ...extra });
const ytPlayerAnswer = (id: string, formats: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  responseContext: { visitorData: 'CgtFQ0hPRUQtSUQ' },
  playabilityStatus: { status: 'OK' },
  streamingData: { expiresInSeconds: '21540', adaptiveFormats: formats, hlsManifestUrl: 'https://manifest.googlevideo.com/x.m3u8' },
  videoDetails: { videoId: id, title: `Video ${id}`, lengthSeconds: '883', channelId: 'UCcJGe_WM6xKnB_J8ynIYx2A', author: 'Jared Owen', thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480, height: 360 }] } },
  ...extra,
});
const ytRefusal = (visitorData = 'CgtFQ0hPRUQtSUQ'): Record<string, unknown> => ({ responseContext: { visitorData }, playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } });
const ytUsualFormats = (): unknown[] => [
  ytFmt(137, 'video/mp4; codecs="avc1.640028"', { width: 1920, height: 1080, fps: 30, bitrate: 5_515_824, averageBitrate: 4_100_000, qualityLabel: '1080p' }),
  ytFmt(248, 'video/webm; codecs="vp9"', { width: 1920, height: 1080, fps: 30 }),
  ytFmt(136, 'video/mp4; codecs="avc1.64001F"', { width: 1280, height: 720, fps: 30, bitrate: 3_303_531, averageBitrate: 1_817_000, qualityLabel: '720p' }),
  ytFmt(298, 'video/mp4; codecs="avc1.4D4020"', { width: 1280, height: 720, fps: 60, averageBitrate: 2_751_000 }),
  ytFmt(134, 'video/mp4; codecs="avc1.4D401E"', { width: 640, height: 360, fps: 30, averageBitrate: 355_000 }),
  { itag: 135, mimeType: 'video/mp4; codecs="avc1.4D401F"', width: 854, height: 480, signatureCipher: 's=AAA&sp=sig&url=https%3A%2F%2Fx' },
  ytFmt(133, 'video/mp4; codecs="avc1.4D4015"', { width: 426, height: 240, type: 'FORMAT_STREAM_TYPE_OTF' }),
  ytFmt(139, 'audio/mp4; codecs="mp4a.40.5"', { bitrate: 57_000 }),
  ytFmt(140, 'audio/mp4; codecs="mp4a.40.2"', { bitrate: 138_000 }),
  ytFmt(140, 'audio/mp4; codecs="mp4a.40.2"', { bitrate: 138_000, isDrc: true }),
  ytFmt(251, 'audio/webm; codecs="opus"', { bitrate: 160_000 }),
];

async function youtubePlayerOfflineChecks(): Promise<void> {
  console.log('\n== 5f. YouTube direct video lookup (offline)');
  const noLog = (): void => undefined;
  const UA = 'TestAgent/1.0';
  const info = playerAnswerToInfo(ytPlayerAnswer('aaaaaaaaaaa', ytUsualFormats()), 'aaaaaaaaaaa', UA);
  const ids = info.formats.map((f) => f.format_id).join(',');
  check('formats with a plain URL become yt-dlp-shaped entries; signed and on-the-fly ones are left out', ids === '137,248,136,298,134,139,140,140-drc,251', ids);
  const f136 = info.formats.find((f) => f.format_id === '136');
  check('a video format: codec, size, kbit/s from the average bitrate, the client user agent', f136?.vcodec === 'avc1.64001F' && f136.acodec === 'none' && f136.protocol === 'https' && f136.width === 1280 && f136.height === 720 && f136.tbr === 1817 && f136.http_headers['User-Agent'] === UA, f136);
  const f140 = info.formats.find((f) => f.format_id === '140');
  check('a sound format: codec, kbit/s, no picture', f140?.acodec === 'mp4a.40.2' && f140.vcodec === 'none' && f140.abr === 138 && f140.width === undefined, f140);
  check('title, channel, duration, the largest picture size and the thumbnails are read', info.title === 'Video aaaaaaaaaaa' && info.channel === 'Jared Owen' && info.channel_id === 'UCcJGe_WM6xKnB_J8ynIYx2A' && info.duration === 883 && info.width === 1920 && info.height === 1080 && info.thumbnails.length === 1 && info.thumbnails[0].width === 480, info);
  check('the plain AAC track is picked over the quiet (DRC) and the 48 kbit/s one', pickAudio(info.formats)?.format_id === '140');
  const dubbed = playerAnswerToInfo(ytPlayerAnswer('aaaaaaaaaaa', [ytUsualFormats()[2], ytSound('ar', 'Arabic'), ytSound('en', 'English original', { audioTrack: { displayName: 'English original', id: 'en.4', audioIsDefault: true } }), ytSound('es-419', 'Spanish (Latin America)')]), 'aaaaaaaaaaa', UA);
  const picked = pickAudio(dubbed.formats);
  check('a dubbed video: the original track is picked, tracks are told apart by language', picked?.format_id === '140-en' && picked.format_note === 'English original (default)' && dubbed.formats.map((f) => f.format_id).join(',') === '136,140-ar,140-en,140-es-419', { picked, ids: dubbed.formats.map((f) => f.format_id) });

  const failure = (json: unknown, id = 'aaaaaaaaaaa'): string => {
    try {
      playerAnswerToInfo(json, id, UA);
      return 'no error';
    } catch (e) {
      return e instanceof DirectPlayerError ? `${e.kind}|${e.message}` : `other: ${e}`;
    }
  };
  check('"made for kids" answer: unplayable, with YouTube\'s words', failure({ playabilityStatus: { status: 'UNPLAYABLE', reason: 'This video is not available' }, videoDetails: { videoId: 'aaaaaaaaaaa' } }) === 'unplayable|UNPLAYABLE: This video is not available');
  check('a refusal is told apart from an unplayable video', failure(ytRefusal()).startsWith('refused|LOGIN_REQUIRED'));
  check('an answer for another video (the placeholder YouTube serves a client it blocks) is not used', failure(ytPlayerAnswer('zzzzzzzzzzz', ytUsualFormats())).startsWith('unplayable|the answer is for another video'));
  check('a live stream is left to the fallback', failure(ytPlayerAnswer('aaaaaaaaaaa', ytUsualFormats(), { videoDetails: { videoId: 'aaaaaaaaaaa', isLive: true } })).startsWith('unplayable|a live stream'));
  check('answers this parser does not read are layout errors', failure({ responseContext: {} }).startsWith('layout|') && failure(null).startsWith('layout|') && failure({ playabilityStatus: { status: 'OK' }, streamingData: { serverAbrStreamingUrl: 'https://x' } }).startsWith('layout|no adaptiveFormats'));
  check('only signed formats (a client that needs the player JavaScript): a layout error, not an empty video', failure(ytPlayerAnswer('aaaaaaaaaaa', [ytUsualFormats()[5]])) === 'layout|1 formats, none with a plain URL (signed or SABR only)');
  check('the bot check is told apart from an age gate', isBotCheck(ytRefusal()) && !isBotCheck({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' } }) && !isBotCheck(ytPlayerAnswer('aaaaaaaaaaa', [])) && playability({ playabilityStatus: { status: 'ERROR', messages: ['Gone'] } }).reason === 'Gone');
  check('the visitor id of a youtube.com page', visitorFromPage('ytcfg.set({"VISITOR_DATA":"CgtQQUdFLVZJU0lUT1I%3D","X":1})') === 'CgtQQUdFLVZJU0lUT1I%3D' && visitorFromPage('<html></html>') === undefined);

  const reported = { name: 'visionos', id: 101, client: { clientName: 'VISIONOS', clientVersion: '1.03', userAgent: 'UA', hl: 'en' }, params: null };
  check("yt-dlp's client definition is accepted as its daemon reports it", validClient(reported)?.client.clientVersion === '1.03' && validClient(reported)?.params === undefined && validClient(BUILTIN_CLIENT) !== undefined);
  check('anything else is refused (the built-in client is used)', validClient(undefined) === undefined && validClient(null) === undefined && validClient({ name: 'x', id: 1, client: { clientName: 'X' } }) === undefined && validClient({ name: 'x', id: '1', client: reported.client }) === undefined && validClient({ name: 'x', id: 1, client: { ...reported.client, nested: {} } }) === undefined);
  const body = playerRequestBody('aaaaaaaaaaa', { ...BUILTIN_CLIENT, params: 'PP' }, 'VISITOR') as any;
  check('the request: the client context with the visitor id, the video, the content checks', body.videoId === 'aaaaaaaaaaa' && body.context.client.clientName === 'VISIONOS' && body.context.client.visitorData === 'VISITOR' && body.context.client.hl === 'en' && body.params === 'PP' && body.contentCheckOk === true && body.playbackContext.contentPlaybackContext.html5Preference === 'HTML5_PREF_WANTS' && (playerRequestBody('aaaaaaaaaaa', BUILTIN_CLIENT, undefined) as any).context.client.visitorData === undefined, body);

  // the visitor id: none at first (refused), the echoed one accepted and kept, a worn-out one replaced
  const calls: { video: string; visitor?: string }[] = [];
  let accepted = new Set(['CgtFQ0hPRUQtSUQ']);
  let pages = 0;
  const scripted: PlayerTransport = {
    async player(video, _client, visitorId) {
      calls.push({ video, visitor: visitorId });
      return visitorId && accepted.has(visitorId) ? ytPlayerAnswer(video, ytUsualFormats()) : ytRefusal('CgtFQ0hPRUQtSUQ');
    },
    async embedPage() {
      pages++;
      return 'ytcfg.set({"VISITOR_DATA":"CgtQQUdFLVZJU0lUT1I"})';
    },
    async oembed(video) {
      return { author_name: 'Jared Owen', author_url: video === 'ccccccccccc' ? 'https://www.youtube.com/channel/UCx' : 'https://www.youtube.com/@JaredOwen' };
    },
  };
  setPlayerTransport(scripted);
  try {
    const d1 = await playerInfoDirect('aaaaaaaaaaa', noLog);
    check('the first lookup: refused without a visitor id, accepted with the one the refusal carried', d1.requests === 2 && calls.length === 2 && calls[0].visitor === undefined && calls[1].visitor === 'CgtFQ0hPRUQtSUQ' && d1.info.formats.length === 9 && pages === 0, { calls, requests: d1.requests });
    check("the channel's @handle comes from oEmbed", d1.info.uploader_url === 'https://www.youtube.com/@JaredOwen', d1.info.uploader_url);
    const d2 = await playerInfoDirect('bbbbbbbbbbb', noLog);
    check('the next lookup is one request with the kept visitor id', d2.requests === 1 && calls.length === 3 && calls[2].visitor === 'CgtFQ0hPRUQtSUQ');
    accepted = new Set(['CgtQQUdFLVZJU0lUT1I']); // YouTube stops accepting the kept id, and hands back the same one
    const d3 = await playerInfoDirect('ccccccccccc', noLog);
    check("a worn-out visitor id is replaced by the embed page's", d3.requests === 2 && pages === 1 && calls[calls.length - 1].visitor === 'CgtQQUdFLVZJU0lUT1I' && d3.info.uploader_url === undefined, { calls: calls.slice(3), pages });
    const d4 = await playerInfoDirect('ddddddddddd', noLog);
    check('and the replacement is kept', d4.requests === 1 && calls[calls.length - 1].visitor === 'CgtQQUdFLVZJU0lUT1I');
    accepted = new Set();
    const refused = await playerInfoDirect('eeeeeeeeeee', noLog).catch((e) => e);
    check('a refusal no visitor id lifts is reported as refused (yt-dlp is asked)', refused instanceof DirectPlayerError && refused.kind === 'refused', String(refused));
    const sentSoFar = calls.length;
    accepted = new Set(['CgtFQ0hPRUQtSUQ']);
    const resting = await playerInfoDirect('eeeeeeeeeee', noLog).catch((e) => e);
    check('after it the direct path rests: the next video is refused without a request', resting instanceof DirectPlayerError && resting.kind === 'refused' && /next direct try in 10 min/.test(resting.message) && calls.length === sentSoFar, String(resting));
    setPlayerTransport(scripted);

    // through the resolver: the answer the feed gets, without yt-dlp
    // (a resolved video asks for its channel's picture in the background: not over the network here)
    setAvatarTransport({ browse: async () => ({}), next: async () => ({}), resolve: async () => ({}) });
    const before = youtubePlayerStatus();
    const r = await resolveYouTube('https://www.youtube.com/watch?v=fffffffffff', noLog);
    const after = youtubePlayerStatus();
    check('a resolved video: H.264 files up to 720p, best first, each with the sound file, from the proxy', r.resolver === 'native' && r.formats.map((f) => f.id).join(',') === '298,136,134' && r.formats.every((f) => f.codec === 'h264' && f.proxyUrl?.startsWith('/api/media/') && f.audioProxyUrl?.startsWith('/api/media/') && f.expiresAt === 1900000000 && f.upstreamHost === 'rr1---sn-test.googlevideo.com'), r.formats);
    check('with the channel handle, title, duration and cover', r.author === 'JaredOwen' && r.title === 'Video fffffffffff' && r.duration === 883 && r.cover === 'https://i.ytimg.com/vi/fffffffffff/hqdefault.jpg' && r.attempts.length === 1 && r.attempts[0].resolver === 'native' && r.attempts[0].ok, r);
    check('counted as a direct lookup in /api/health', after.mode === 'direct' && after.direct === before.direct + 1 && after.fallback === before.fallback && after.client.startsWith('visionos '), after);
    const asked = calls.length;
    const again = await resolveYouTube('https://youtu.be/fffffffffff', noLog);
    check('the same video asked again within the hour costs no request', again === r && calls.length === asked);

    // a lookup slower than the viewer's wait goes on, and its answer serves the next ask
    const slow: PlayerTransport = { ...scripted, player: async (video, c, v) => (await cancellableSleep(120), scripted.player(video, c, v)) };
    setPlayerTransport(slow);
    const t0 = Date.now();
    const late = await resolveYouTube('https://www.youtube.com/watch?v=ggggggggggg', noLog, undefined, 40).catch((e) => e);
    const waited = Date.now() - t0;
    check('a viewer waits only so long: a 504 that says the lookup goes on', late instanceof YouTubeError && late.status === 504 && /still running/.test(late.message) && waited < 110, { late: String(late), waited });
    await cancellableSleep(400);
    const t1 = Date.now();
    const kept = await resolveYouTube('https://www.youtube.com/watch?v=ggggggggggg', noLog, undefined, 40).catch((e) => e);
    check('the lookup finished meanwhile: asked again, the video is answered at once', !(kept instanceof Error) && kept.formats.length === 3 && Date.now() - t1 < 30, { kept: String(kept instanceof Error ? kept : kept.formats.length), ms: Date.now() - t1 });

    // the slow route (a "made for kids" video goes to yt-dlp): one lookup at a time, the viewer's video first
    const kids = new Set(['kkkkkkkkkk1', 'kkkkkkkkkk2', 'kkkkkkkkkk3', 'kkkkkkkkkk4']);
    setPlayerTransport({ ...scripted, player: async (video, c, v) => (kids.has(video) ? { playabilityStatus: { status: 'UNPLAYABLE', reason: 'This video is not available' }, videoDetails: { videoId: video } } : scripted.player(video, c, v)) });
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    setYouTubeSlowInfo(async (id) => {
      order.push(id);
      await new Promise<void>((r) => gates.set(id, r));
      const file = (itag: number): string => `https://rr1---sn-test.googlevideo.com/videoplayback?id=${id}&itag=${itag}&expire=1900000000`;
      return {
        id,
        title: `Video ${id}`,
        channel: 'Kids TV',
        duration: 60,
        formats: [
          { format_id: '136', url: file(136), vcodec: 'avc1.4d401f', acodec: 'none', protocol: 'https', width: 1280, height: 720, tbr: 1500 },
          { format_id: '140', url: file(140), vcodec: 'none', acodec: 'mp4a.40.2', protocol: 'https', abr: 128 },
        ],
      };
    });
    setYouTubeFileCheck(async () => false);
    let roomAsked = 0;
    setYouTubeRoomMaker(() => void roomAsked++);
    const yt = (id: string): string => `https://www.youtube.com/watch?v=${id}`;
    const k1 = resolveYouTube(yt('kkkkkkkkkk1'), noLog, undefined, 5000, { ahead: true });
    await cancellableSleep(20);
    const k2 = resolveYouTube(yt('kkkkkkkkkk2'), noLog, undefined, 5000, { ahead: true });
    const k3 = resolveYouTube(yt('kkkkkkkkkk3'), noLog, undefined, 5000, { ahead: true });
    await cancellableSleep(20);
    const k4 = resolveYouTube(yt('kkkkkkkkkk4'), noLog, undefined, 5000);
    await cancellableSleep(20);
    check('slow lookups run one at a time: the first runs, the others wait in line', order.join() === 'kkkkkkkkkk1' && youtubeSlowLookups().running === 1 && youtubeSlowLookups().queued === 3 && roomAsked === 1, { order, lane: youtubeSlowLookups(), roomAsked });
    gates.get('kkkkkkkkkk1')!();
    await k1;
    await cancellableSleep(20);
    check('the video a viewer is looking at goes before the ones asked ahead', order.join() === 'kkkkkkkkkk1,kkkkkkkkkk4', order);
    // the viewer scrolls on to a video that was asked ahead: asked again, it moves up
    const k3again = resolveYouTube(yt('kkkkkkkkkk3'), noLog, undefined, 5000);
    gates.get('kkkkkkkkkk4')!();
    await k4;
    await cancellableSleep(20);
    check('a video asked ahead moves up when the viewer reaches it', order.join() === 'kkkkkkkkkk1,kkkkkkkkkk4,kkkkkkkkkk3', order);
    gates.get('kkkkkkkkkk3')!();
    const [r3, r3again] = await Promise.all([k3, k3again]);
    await cancellableSleep(20);
    gates.get('kkkkkkkkkk2')!();
    const r2 = await k2;
    check('every one is answered through yt-dlp, and the lane is free again', r3 === r3again && r2.resolver === 'ytdlp' && r2.formats[0]?.id === '136' && Boolean(r2.formats[0]?.audioProxyUrl) && youtubeSlowLookups().running === 0 && youtubeSlowLookups().queued === 0, { lane: youtubeSlowLookups(), r2: r2.formats.map((f) => f.id) });

    // a video the guest's client is refused ("made for kids") is asked for as the signed-in account first (the code sign-in)
    setYouTubeSlowInfo(undefined);
    for (const id of ['kkkkkkkkkk5', 'kkkkkkkkkk6', 'kkkkkkkkkk7', 'kkkkkkkkkk9']) kids.add(id);
    setPlayerTransport({
      ...scripted,
      player: async (video, c, v) => {
        if (video === 'kkkkkkkkkk8') throw new Error('simulated outage');
        return kids.has(video) ? { playabilityStatus: { status: 'UNPLAYABLE', reason: 'This video is not available' }, videoDetails: { videoId: video } } : scripted.player(video, c, v);
      },
    });
    const sent: { id: string; auth: boolean; client?: string; skip?: string }[] = [];
    let token: string | undefined = 'TOKEN';
    let accountFails = false;
    let guestSays: string | undefined;
    const botCheck = (id: string): string => `yt-dlp failed: [youtube] ${id}: Sign in to confirm you’re not a bot. This helps protect our community. Use --cookies-from-browser or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ  for how to manually pass cookies`;
    setYouTubeLookupHooks({
      token: async () => token,
      ytdlp: async (req) => {
        const id = new URL(req.url).searchParams.get('v') || '';
        const args = req.extractorArgs?.youtube || {};
        const auth = req.headers?.Authorization;
        sent.push({ id, auth: Boolean(auth), client: args.player_client?.join(','), skip: args.player_skip?.join(',') });
        if (auth && auth !== 'Bearer TOKEN') throw new Error('the wrong token was sent');
        if (auth && accountFails) throw new Error('yt-dlp failed: HTTP Error 401: Unauthorized');
        if (!auth && guestSays) throw new Error(guestSays);
        const file = (itag: number): string => `https://rr1---sn-test.googlevideo.com/videoplayback?id=${id}&itag=${itag}&expire=1900000000`;
        return {
          id,
          // what yt-dlp makes up when the TV answer names no title
          title: auth ? `youtube video #${id}` : `Video ${id}`,
          channel: 'Kids TV',
          duration: 60,
          formats: [
            { format_id: '136', url: file(136), vcodec: 'avc1.4d401f', acodec: 'none', protocol: 'https', width: 1280, height: 720, tbr: 1500 },
            { format_id: '140', url: file(140), vcodec: 'none', acodec: 'mp4a.40.2', protocol: 'https', abr: 128 },
          ],
        };
      },
    });
    const lane0 = youtubeSlowLookups();
    const r5 = await resolveYouTube(yt('kkkkkkkkkk5'), noLog);
    check('with a code sign-in such a video is asked for as the account, and only so', sent.length === 1 && sent[0].auth && sent[0].client === 'tv_downgraded' && sent[0].skip === 'webpage,configs,initial_data' && r5.resolver === 'ytdlp' && r5.formats[0]?.id === '136' && youtubeSlowLookups().asAccount === lane0.asAccount + 1, { sent, r5: r5.formats.map((f) => f.id) });
    check("the title yt-dlp makes up for that answer is not passed on (the feed keeps its own)", r5.title === undefined, r5.title);
    accountFails = true;
    sent.length = 0;
    const r6 = await resolveYouTube(yt('kkkkkkkkkk6'), noLog);
    check('when the lookup as the account fails, the guest route is next', sent.map((a) => a.auth).join() === 'true,false' && r6.title === 'Video kkkkkkkkkk6' && Boolean(youtubeSlowLookups().lastAccountFailure?.reason.includes('401')) && youtubeSlowLookups().asGuest === lane0.asGuest + 1, { sent, status: youtubeSlowLookups() });
    accountFails = false;
    token = undefined;
    guestSays = botCheck('kkkkkkkkkk7');
    sent.length = 0;
    const r7 = await resolveYouTube(yt('kkkkkkkkkk7'), noLog).catch((e) => e);
    check('without a sign-in a bot check is the answer, and says what lifts it', sent.length === 1 && !sent[0].auth && r7 instanceof YouTubeError && r7.status === 503 && /not a bot/.test(r7.message) && /Sign in with a code/.test(r7.message) && !/--cookies/.test(r7.message), { sent, r7: String(r7) });
    token = 'TOKEN';
    guestSays = botCheck('kkkkkkkkkk8');
    sent.length = 0;
    const r8 = await resolveYouTube(yt('kkkkkkkkkk8'), noLog).catch((e) => e);
    check('an ordinary video goes to the guest route first; refused there, it is asked for as the account', !(r8 instanceof Error) && sent.map((a) => a.auth).join() === 'false,true' && sent[0].skip === undefined, { sent, r8: String(r8 instanceof Error ? r8 : r8.formats.length) });
    accountFails = true;
    guestSays = botCheck('kkkkkkkkkk9');
    sent.length = 0;
    const r9 = await resolveYouTube(yt('kkkkkkkkkk9'), noLog).catch((e) => e);
    check('refused both ways: the account is asked once, and the refusal is the answer', r9 instanceof YouTubeError && r9.status === 503 && sent.map((a) => a.auth).join() === 'true,false' && !/Sign in with a code/.test(r9.message), { sent, r9: String(r9) });
  } finally {
    setPlayerTransport(undefined);
    setYouTubeLookupHooks();
    setYouTubeSlowInfo(undefined);
    setYouTubeFileCheck(undefined);
    setYouTubeRoomMaker(undefined);
    setAvatarTransport(undefined);
  }
  const prev = process.env.YOUTUBE_PLAYER;
  process.env.YOUTUBE_PLAYER = 'ytdlp';
  const off = !directPlayerEnabled() && youtubePlayerStatus().mode === 'ytdlp';
  if (prev === undefined) delete process.env.YOUTUBE_PLAYER;
  else process.env.YOUTUBE_PLAYER = prev;
  check('YOUTUBE_PLAYER=ytdlp switches the direct lookup off', off);
}

async function youtubePlayerNetworkChecks(): Promise<void> {
  console.log('\n== 5g. YouTube video lookup, live');
  const logs: string[] = [];
  const log = (m: string): void => {
    logs.push(m);
  };
  const before = youtubePlayerStatus();
  const t0 = Date.now();
  const r = await resolveYouTube('https://www.youtube.com/watch?v=dQw4w9WgXcQ', log).catch((e) => e);
  const ms = Date.now() - t0;
  const after = youtubePlayerStatus();
  const ok = !(r instanceof Error);
  check('a real video is looked up by the direct path', ok && r.resolver === 'native' && after.direct === before.direct + 1 && after.fallback === before.fallback, { ms, r: ok ? r.formats.map((f: { id: string }) => f.id) : String(r), logs, status: after });
  check('with H.264 files, a sound file, the channel handle and the duration', ok && r.formats.length >= 3 && r.formats.every((f: { codec: string; audioProxyUrl?: string }) => f.codec === 'h264' && f.audioProxyUrl) && Boolean(r.author) && !/\s/.test(r.author) && r.duration > 200, ok ? { author: r.author, duration: r.duration } : String(r));
  check('in under 3 s', ms < 3000, ms);
  if (ok) {
    const first = await upstreamStatus(r.formats[0].mediaId);
    check('and YouTube delivers the file it names (a ranged request answers 206)', first === 206, first);
  }

  if (!(await detectYtDlp()).available) {
    console.log('(fallback check skipped: no yt-dlp on this machine)');
    return;
  }
  setPlayerTransport({
    player: async () => {
      throw new Error('simulated: YouTube changed something');
    },
    embedPage: async () => '',
    oembed: async () => ({}),
  });
  const fb0 = youtubePlayerStatus().fallback;
  const t1 = Date.now();
  const rf = await resolveYouTube('https://www.youtube.com/watch?v=jNQXAC9IVRw', log, undefined, 60_000).catch((e) => e);
  setPlayerTransport(undefined);
  const st = youtubePlayerStatus();
  const okf = !(rf instanceof Error);
  check('when the direct lookup fails, yt-dlp still answers the video', okf && rf.resolver === 'ytdlp' && rf.formats.length >= 1 && rf.attempts.length === 2 && !rf.attempts[0].ok && st.fallback === fb0 + 1 && Boolean(st.lastFallback?.reason.includes('simulated')), { ms: Date.now() - t1, r: okf ? rf.formats.length : String(rf), status: st, logs: logs.slice(-3) });
}

/** The upstream status of a registered media file for a small ranged request (what the proxy would get). */
async function upstreamStatus(mediaId: string | undefined): Promise<number | string> {
  const rec = mediaId ? getMedia(mediaId) : undefined;
  if (!rec) return 'no such media record';
  try {
    const { res, status } = await openUpstream(rec.url, { headers: { ...rec.headers, range: 'bytes=0-65535' }, allowlist: ['*.googlevideo.com'], timeoutMs: 10_000 });
    res.destroy();
    return status;
  } catch (e) {
    return (e as Error).message;
  }
}

async function ytdlpChecks(): Promise<void> {
  console.log('\n== 5. yt-dlp lookups at the same time');
  if (!(await detectYtDlp()).available) {
    console.log('(skipped: no yt-dlp on this machine)');
    return;
  }
  const ids = ['dQw4w9WgXcQ', 'jNQXAC9IVRw', '9bZkp7q19f0', 'kJQP7kiw5Fk'];
  const t0 = Date.now();
  const settled = await Promise.race([
    Promise.allSettled(ids.map((id) => ytdlpInfo({ url: `https://www.youtube.com/watch?v=${id}`, noplaylist: true }, 30_000))),
    new Promise<undefined>((r) => setTimeout(() => r(undefined), 45_000)),
  ]);
  check('every concurrent lookup settles within its limit', Boolean(settled), { ms: Date.now() - t0, daemons: daemonStatus() });
  const ok = (settled || []).map((r, i) => (r.status === 'fulfilled' && r.value?.id === ids[i] ? 'ok' : r.status === 'rejected' ? String(r.reason?.message).slice(0, 80) : 'wrong id'));
  check('each lookup got its own video', ok.length === ids.length && ok.every((x) => x === 'ok'), ok);
  // A wait for a turn counts against the limit: a queue behind busy daemons fails in time.
  const t1 = Date.now();
  const quick = await Promise.allSettled(ids.concat(ids).map((id) => ytdlpInfo({ url: `https://www.youtube.com/watch?v=${id}`, noplaylist: true }, 1_500)));
  check('a short limit holds while waiting in line', Date.now() - t1 < 4_000 && quick.some((r) => r.status === 'rejected'), { ms: Date.now() - t1 });
  shutdownYtDlp();
}

/** Messages reads can be cancelled: by the viewer's request going away, and by POST /api/inbox/cancel (cancelInboxReads). */
async function inboxCancelChecks(): Promise<void> {
  console.log('\n== messages: cancellable reads');
  // sleep: the plain wait resolves; an aborted signal rejects at once with CancelledError
  const t0 = Date.now();
  await cancellableSleep(20);
  check('sleep without a signal waits', Date.now() - t0 >= 15);
  const ctl = new AbortController();
  const t1 = Date.now();
  const p = cancellableSleep(5_000, ctl.signal).then(
    () => 'resolved',
    (e) => (e instanceof CancelledError ? `cancelled ${e.status}` : `other: ${(e as Error).message}`),
  );
  setTimeout(() => ctl.abort(), 30);
  const slept = await p;
  check('sleep rejects with CancelledError (499) as soon as the signal aborts', slept === 'cancelled 499' && Date.now() - t1 < 1_000, { slept, ms: Date.now() - t1 });
  const already = new AbortController();
  already.abort();
  check('sleep on an aborted signal rejects at once', (await cancellableSleep(5_000, already.signal).then(() => 'resolved', (e) => (e instanceof CancelledError ? 'cancelled' : 'other'))) === 'cancelled');

  // tracked: the read's own signal fires on cancelInboxReads and when the request's signal aborts; the registry empties either way
  check('no read in flight to begin with', inboxReadsInFlight() === 0);
  const seen: string[] = [];
  const read1 = trackedRead('inbox', undefined, async (sig) => {
    await cancellableSleep(5_000, sig).catch((e) => seen.push(e instanceof CancelledError ? 'read1 cancelled' : 'read1 other'));
    return 'done';
  });
  const req = new AbortController();
  const read2 = trackedRead('inbox', req.signal, async (sig) => {
    await cancellableSleep(5_000, sig).catch((e) => seen.push(e instanceof CancelledError ? 'read2 cancelled' : 'read2 other'));
    return 'done';
  });
  await cancellableSleep(10);
  check('two reads registered while they run', inboxReadsInFlight() === 2, inboxReadsInFlight());
  req.abort();
  await read2;
  check("the request's own abort cancels its read only", seen.join(',') === 'read2 cancelled' && inboxReadsInFlight() === 1, { seen, inFlight: inboxReadsInFlight() });
  const n = cancelInboxReads();
  await read1;
  check('cancelInboxReads stops every read in flight and empties the registry', n === 1 && seen.includes('read1 cancelled') && inboxReadsInFlight() === 0, { n, seen, inFlight: inboxReadsInFlight() });
  const r3 = await trackedRead('inbox', already.signal, async (sig) => (sig.aborted ? 'aborted from the start' : 'live'));
  check('a read whose request is already gone starts aborted (hands the work page on without touching it)', r3 === 'aborted from the start' && inboxReadsInFlight() === 0, r3);
  check('cancelInboxReads with nothing in flight answers 0', cancelInboxReads() === 0);
  // kinds are apart: cancelling the comments reads leaves a messages read running
  const seen2: string[] = [];
  const c1 = trackedRead('comments', undefined, async (sig) => cancellableSleep(5_000, sig).catch(() => seen2.push('comments cancelled')));
  const m1 = trackedRead('inbox', undefined, async (sig) => cancellableSleep(300, sig).then(() => seen2.push('inbox finished')));
  await cancellableSleep(10);
  check('comments and messages reads are counted apart', readsInFlight('comments') === 1 && readsInFlight('inbox') === 1);
  const nc = cancelReads('comments');
  await Promise.all([c1, m1]);
  check('cancelReads("comments") stops the comments read only', nc === 1 && seen2.includes('comments cancelled') && seen2.includes('inbox finished') && readsInFlight('inbox') === 0, { nc, seen2 });
  check('"1.2K" / "45" / "3M" / "" as counts', countOf('1.2K') === 1200 && countOf('45') === 45 && countOf('3M') === 3_000_000 && countOf('') === undefined && countOf('4d ago') === undefined);
}

/** Home-screen top-ups (homeTopUps.ts): one at a time, only with room, dropped when the server stays busy. */
async function homeTopUpChecks(): Promise<void> {
  console.log('\n== Home-screen top-ups ==');
  let clock = 0;
  const sleep = async (ms: number): Promise<void> => {
    clock += ms;
    await Promise.resolve();
  };
  const seen: string[] = [];
  let busyUntil = 0;
  const running = new Map<string, number>();
  const q = createTopUpQueue({ noRoom: (job) => (clock < busyUntil ? 'a viewer is watching' : job.uses !== 'tiktok' && running.has('tiktok') ? 'TikTok open' : undefined), sleep, now: () => clock, patienceMs: 60_000, runMs: 30_000, pollMs: 1000, settleMs: 1000 });
  const job = (what: string, runFor: number, wanted = true, uses?: 'tiktok' | 'instagram') => ({
    key: what,
    what,
    uses,
    log: (m: string) => seen.push(m),
    start: () => {
      if (!wanted) return false;
      seen.push(`start ${what} @${clock} with ${[...running.keys()].join(',') || 'nothing'} running`);
      running.set(what, clock + runFor);
      return true;
    },
    running: () => {
      if ((running.get(what) ?? 0) > clock) return true;
      running.delete(what);
      return false;
    },
  });
  check('a top-up is queued', q.add(job('a', 5000)) === true);
  check('the same feed is not queued twice', q.add(job('a', 5000)) === false);
  q.add(job('b', 5000));
  q.add(job('nothing-to-do', 5000, false));
  q.add(job('c', 5000));
  await q.idle();
  const starts = seen.filter((m) => m.startsWith('start '));
  check('three top-ups ran, the one with nothing to do did not', starts.length === 3 && q.stats().started === 3, starts);
  check('each started alone, after the one before it had finished', starts.every((m) => m.endsWith('with nothing running')), starts);

  seen.length = 0;
  busyUntil = clock + 20_000;
  q.add(job('waits', 1000));
  await q.idle();
  check('a top-up waits while the server is busy and starts when there is room', seen.some((m) => m.includes('waits (a viewer is watching)')) && seen.some((m) => m.startsWith('start waits')) && clock >= busyUntil, seen);

  seen.length = 0;
  busyUntil = clock + 10 * 60_000;
  q.add(job('dropped', 1000));
  q.add(job('after', 1000));
  await q.idle();
  check('a top-up is dropped when the server stays busy past its patience', seen.some((m) => m.includes('dropped: home') || m.includes('home screen top-up dropped')) && !seen.some((m) => m.startsWith('start dropped')) && q.stats().dropped >= 1, seen);
  busyUntil = 0;
  const st = q.stats();
  check('the queue is empty afterwards', st.queued.length === 0 && st.running === undefined, st);

  // the headless browsers' low-priority wrapper (session.ts)
  const script = niceWrapperScript('/usr/bin/chromium', 15);
  check('the browser wrapper execs nice with the browser and its arguments', script.split(String.fromCharCode(10))[0] === '#!/bin/sh' && script.includes('exec nice -n 15 "/usr/bin/chromium" "$@"'), script);
  check('a path with shell characters is escaped in the wrapper', niceWrapperScript('/opt/my "odd" $dir/chrome', 10).includes('"/opt/my ' + String.fromCharCode(92) + '"odd' + String.fromCharCode(92) + '" ' + String.fromCharCode(92) + '$dir/chrome"'));
  check('other systems launch the browser itself', process.platform === 'linux' || headlessExecutable('C:/x/chrome.exe') === 'C:/x/chrome.exe');
}

(async () => {
  await offline();
  await youtubeSearchOfflineChecks();
  await youtubePlayerOfflineChecks();
  await activityChecks(check);
  await youtubeAvatarChecks(check);
  await setupReportsChecks(check);
  await tiktokGuestChecks(check);
  await tiktokAccountsChecks(check);
  await kidsChecks(check);
  await youtubeTvOfflineChecks();
  await inboxCancelChecks();
  await homeTopUpChecks();
  await liveTvChecks();
  await downloaderChecks();
  if (skipNetwork) console.log('\n(network checks skipped: SKIP_NETWORK=1)');
  else {
    await network();
    await youtubeSearchNetworkChecks();
    await youtubePlayerNetworkChecks();
    await ytdlpChecks();
    await tiktokGuestNetworkChecks(check, parseTikTokUrl(TIKTOK_URL).videoId || '7693184538704416031');
  }
  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('test runner crashed:', e);
  process.exit(1);
});
