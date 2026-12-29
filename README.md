# StreamAnywhere – experimental browser-side video pipeline

A research prototype that plays TikTok videos (and ordinary MP4 URLs) in a desktop Chromium
browser through a **custom rendering pipeline**, instead of the native `<video>` display:

```
TikTok URL ─► POST /api/resolve ─► cookie-free CDN URL ─► browser fetch() (Range)
                                                           │
                                            mp4box.js demuxer (streaming)
                                                           │
                                 VideoDecoder (WebCodecs)   AudioDecoder (WebCodecs)
                                       │                          │
                                Canvas 2D drawImage         Web Audio (master clock)
```

Everything after `/api/resolve` happens in the browser. The server only resolves metadata and
offers an opt-in, allowlisted streaming proxy for the cases where direct access is impossible.
The same pipeline now plays every app of the site (the four feeds, the Video Library, Live TV):
**[How it works at a glance](#how-it-works-at-a-glance)** has the whole picture on one page.

Status on 2026-10-08, tested in the Chromium 152 build embedded in the Claude desktop app on
Windows 10 (see **Test results** for exactly what was measured):

| Goal | Status |
|---|---|
| MP4 URL → fetch → demux → WebCodecs → Canvas, real-time, with audio, seek, cleanup | **Working** (test MP4 and TikTok) |
| TikTok URL → metadata + media URLs | **Working** (native scraper; yt-dlp fallback) |
| TikTok media fetched **directly** from the CDN by the browser (no proxy) | **Working** via TikTok's cookie-free `/aweme/v1/play` redirect → `tiktokcdn-us.com` (`Access-Control-Allow-Origin: *`) |
| TikTok primary `playAddr` URLs fetched by the browser | **Impossible** – session-cookie-bound and `Access-Control-Allow-Origin: https://www.tiktok.com` (measured) |
| Proxy fallback with Range/seek, CORS, host allowlist, SSRF guard | **Working** |
| Mode A `<video>` → Canvas, Mode C official iframe | **Working** (comparison modes) |
| H.265 TikTok variants through WebCodecs | **Browser-dependent** – fails cleanly where `VideoDecoder.isConfigSupported` says no |
| **Feed page** (`feed.html`): TikTok-style vertical stream, Explore feed without sign-in | **Working** (Node server and IIS handler) |
| Feed page: personal **For You** feed after signing in to TikTok (QR code or window) | **Working**, in use signed in on the VM (`session.ts` notes the first sign-in there, with TikTok's e-mail code, on 2026-10-11); needs the Node server + Chrome/Edge/Chromium on that machine – see **Feed** |
| **YouTube sign-in**: a code approved on a phone or computer (QR code / google.com/device), or the cookies of a signed-in browser; **For You** = the account's recommendations | **Working** with a code (2026-11-20, real account on the dev PC: account named, home feed listed, sign-out withdrawn at Google). Cookies: working mechanism (built 2026-10-13; verified signed-out only) – see **YouTube** |
| **Mirror** (built 2026-10-21): an iPhone's screen (ReplayKit broadcast extension) on the Tesla's browser, three ways: the phone's own page on its hotspot, a WebRTC direct link, the server's relay; WebCodecs or MSE on the viewer; a desktop sender page too | **Working** on the PC (relay, direct link, both decoders, with the desktop sender; 26 relay checks). The phone app exists twice: **.NET MAUI** (`mobileapp/`, compiles for iOS on Windows, hotspot + relay paths) and Swift (`mirror/ios/`, adds the WebRTC direct link); neither has **run on a phone yet** (needs a Mac to deploy) – see [mobileapp/README.md](mobileapp/README.md) |
| **Launcher** (`home.html`, the landing page): iPad-style icons that open each platform like an app | **Working** |
| **YouTube, guest mode**: Shorts by hashtag, search, channels; picture + sound as two files played in sync | **Working** (Node server with yt-dlp) – see **YouTube** |
| **Facebook** (built 2026-10-15): **Reels** = the latest reels of a rotation of public Pages, read from facebook.com's own pages over plain HTTPS (no browser, no yt-dlp, no sign-in); pasted reel links; **For You** = the account's Reels feed after a cookie sign-in; two progressive MP4s per reel (HD 720p, SD 360p), fetched by the viewer itself (CORS `*`) | **Working** on the VM: Reels (Page tabs) signed out, For You with a real account's cookies (2026-10-27: the feed read through facebook.com's own GraphQL query) – see **Facebook** |
| **Instagram** (built 2026-10-13): **requires a sign-in** (Instagram serves nobody who is signed out): "Sign in here" shows Instagram's own sign-in page live in the app (2026-12-06; Instagram has no QR code), or paste/upload the cookies of a signed-in browser. **Reels** = the latest Reels of a rotation of big public accounts, **For You** = the account's Reels page, `@handle`/link/account search, profiles; one muxed MP4 per Reel | **Working** signed in on the VM (2026-10-14: the Reels tab served 12 videos 22 s after a restart; 2026-10-20: For You filled from the account's Reels page). Follow (built 2026-11-22) has not been run with a session yet – see **Instagram** |
| **Live TV** (built 2026-10-28): M3U / M3U8 playlists and Xtream Codes accounts managed in the app's Settings (credentials encrypted on the server), free community playlists built in (iptv-org, Free-TV), a channel browser with provider / group filters, search, logos, favorites and the last channel, a programme guide (XMLTV: the playlist's own, the panel's, or any URL), playback through the server (HLS relayed with the upstream hidden behind encrypted segment tokens; raw MPEG-TS remuxed to HLS with ffmpeg) with clear *loading* / *unavailable* / *unsupported* states | **Working** on the PC (iptv-org US and UK lists, CNN live, the UK guide, a raw MPEG-TS stream through the remux, a DASH channel refused with the reason); an Xtream panel is implemented against the standard API but not yet tried against a real account – see **Live TV** |

## How it works at a glance

*This section is the first place to look up how playback and retrieval work. A change to how video
renders or to how an app gets its videos updates it, and the app's own section below, in the same
commit. Numbers here are the constants in the code (checked 2026-11-23).*

### How a video gets on screen

Every app plays through one player, `FeedPlayer` ([`client/src/feed/player.ts`](client/src/feed/player.ts)),
which draws on a `<canvas>`. No `<video>` element is on screen, in the feeds, the Video Library or
Live TV. (One exception: fullscreen in the Library on an iPhone hands the stored file to the
system player and returns to the canvas afterwards.)

**Kids mode is the other exception** (`kids.html`, for TVs and iPads; built 2026-12-07): it does
not use `FeedPlayer` at all. A plain `<video>` element is on screen, fed through Media Source
Extensions by [`client/src/kids/msePlayer.ts`](client/src/kids/msePlayer.ts): YouTube's
picture-only H.264 file and its AAC sound file each get a `SourceBuffer`; the player reads each
file's head (`moov` + `sidx`) through the relay, then appends media segments by `Range` requests,
30 s ahead of the playhead, and drops what lies well behind it (20 to 40 s are kept). A seek goes through the
`sidx` index. Safari's `ManagedMediaSource` is used where `MediaSource` does not exist (iPhone).
The TV's own decoder does the work, which is what a television is good at; see
[Kids mode](#kids-mode-parental-controls-youtube-only).

| Step | What happens | Where |
|---|---|---|
| Bytes | `Mp4Demuxer` reads an MP4 from `fetch()` with `Range` (a URL), from `Blob.slice()` (a Library file), or from the media cache's copy of the file's head and then the network. mp4box.js parses it; fragmented files (YouTube) seek through their `sidx` index. Reading pauses above 600 queued video or 1,500 audio samples | `client/src/media/demuxer.ts` |
| Decode | WebCodecs. `VideoDecoder`: 12 frames kept decoded ahead, at most 8 chunks in flight. `AudioDecoder`: sound decoded 6 s ahead, at most 32 chunks in flight. A sound file of its own (YouTube) gets a second demuxer | `client/src/renderers/webcodecsRenderer.ts` |
| Clock | The `AudioContext` is the master clock. A wall clock runs the picture when there is no sound, when autoplay holds the sound back (until a tap, or the context resuming by itself), or when the context's clock stands still for 2 s | `client/src/media/audioOutput.ts` |
| Speed | 0.5× to 2× (the feed's Speed action). The clock runs that much faster, and the sound keeps its pitch: at any speed but 1× the decoded sound goes through a time-stretcher (WSOLA, the method browsers use for a `<video>` at another rate: 20 ms pieces laid half over each other, each taken where the waveform best continues the one before) and the stretched buffers play as they are. A buffer is never played faster, which is what made voices sound like chipmunks before 2026-12-04. A change of speed stretches again, from the playhead on, the sound already decoded ahead. The `<video>` fallback keeps the pitch by itself (`preservesPitch`) | `client/src/media/timeStretch.ts`, `audioOutput.ts` |
| Paint | Canvas 2D `drawImage(VideoFrame)` of the newest frame at or before the clock, on every animation frame; a 100 ms timer takes over when the browser throttles animation frames. No WebGL | `webcodecsRenderer.ts` |
| Buffering | Starts when the clock is 250 ms past the last painted frame with none ready, or when under 150 ms of sound is left with chunks still at the decoder. Ends with 3 frames ready and, when sound drives the clock, 1.5 s of sound. At the end of a file neither can come any more: the last frames are enough once the video decoder has been flushed, and once the sound decoder has given back everything of a finished file (its flush) the end of the sound is not waited for. (Before 2026-11-25 the last 150 ms of every video counted as "sound about to run out", for 8 s after the last chunk went to the decoder: a pause of about 2 s right before the end of each video, and one that never ended when fewer than 3 frames were left) | `webcodecsRenderer.ts` |
| Without WebCodecs | A hidden `<video>` decodes and each frame is copied into the same canvas (`FeedPlayer` mode `video-canvas`). It plays one file, so YouTube is silent there | `client/src/renderers/videoElementRenderer.ts` |

What the feed page adds ([`client/src/feed/feed.ts`](client/src/feed/feed.ts)):

- **Which file**: the first H.264 format, else any format with a URL (`pickFormat`).
- **Which address**: the direct CDN URL when the item has one, else the server's relay
  (`/api/media/:id`). A player error on the direct URL starts over through the relay; a video from
  the saved feed that fails again gets fresh play URLs from its page once; after that the video
  shows its error and, with auto-scroll on, the feed moves on 1.5 s later.
- **What moves the feed on by itself**: with auto-scroll on, the end of the video in view, and the
  1.5 s skip of a video that cannot play. Neither happens while the comments sheet is on screen
  (from the tap that opens it until it has slid away): the video repeats instead of ending, and an
  advance that was already on its way is dropped (`holdForComments`). The auto-scroll choice
  itself is not touched, so it applies again as soon as the sheet is gone.
- **Which videos hold a player**: the one in view and one on each side. The two after those get
  their play URLs looked up and their first 1 MB fetched into the media cache (not when the
  browser asks to save data).
- **Media cache** (`client/src/feed/mediaCache.ts`, IndexedDB): what a player downloaded, up to
  32 MB per file, so a video seen again starts from disk. Budget: 400 MB or 20 % of the browser's
  quota, whichever is less, never under 40 MB; unprotected files leave after 24 h, then the least
  recently used while over budget, 12 files a sweep.

### How each app gets its videos

"Direct" means the viewer's browser fetches the file from the platform's CDN itself; "relay" means
through the server's `/api/media/:id` (`server/src/proxy.ts`).

| App | The list of videos | The playable file | To the viewer |
|---|---|---|---|
| **TikTok** | **Explore**: TikTok's unsigned `api/explore/item_list` over a Chrome-like connection (`tlsBridge.ts`); when that fails, the same request over plain HTTPS, then from inside the server's headless browser, which then stays preferred for 15 min. **For You**: a signed-in headless Chrome on `tiktok.com/foryou`; the server reads the `api/recommend/item_list` answers that page receives and keeps 20 videos ready while someone watches; while that browser starts, a viewer gets the account's own earlier videos, never Explore (an account other than the main one can be switched to asking TikTok directly instead, without the browser: a test, see "For You, search and follow without the browser"). **Profiles, comments, replies**: no browser - requests as a signed-out visitor, carrying the signature TikTok's page script would add (`tiktokSign.ts`) over the Chrome-like connection (`tiktokGuest.ts`); the headless browser when TikTok does not answer those. **Search**: the headless browser; for an account in that test, asked directly with the account's cookies (a guest gets no search answer). **Follow**: the headless browser presses the button; for an account in that test, TikTok's own follow request, signed. **Messages**: the headless browser | Each variant's cookie-free `/aweme/v1/play` address (direct) and its cookie-bound `playAddr` (relay only). Items come with their formats; a pasted link or a search result without them goes through `POST /api/resolve` (TikTok's `item/detail` call as a guest first, the video's page behind it) | Direct, relay as fallback |
| **YouTube** | **Shorts**: a hashtag's Shorts tab, listed by yt-dlp. **Search**: `youtubei/v1/search` (yt-dlp as fallback). **For You**: the TV API's home feed after the code sign-in; with cookies only, yt-dlp's `feed/recommended`. Channels: yt-dlp | `youtubei/v1/player` asked by the server (about 0.2 s); yt-dlp when that fails, with Deno for "made for kids" videos (one at a time, the video in view first). The answer is an H.264 picture-only file (up to 720p) and an AAC sound file, kept 1 h | Always the relay (the addresses are bound to the server's IP), in 4 MB pieces; two demuxers in step |
| **Instagram** | Sign-in required. **Reels**: a rotation of public accounts whose profile pages are listed into a catalog. **For You**: the post codes of the account's `/reels/` page. All in one headless Chrome page | The post's embed page, fetched from inside that page: one MP4 with picture and sound | Direct, relay as fallback |
| **Facebook** | **Reels**: public Pages' `/reels/` tabs over plain HTTPS, kept in a catalog. **For You**: the `FBUnifiedVideoContainerQuery` GraphQL query with the saved cookies. No browser | Progressive MP4s named in the same data: HD (720p) and SD (360p) | Direct, relay as fallback |
| **Live TV** | Channel lists from M3U playlists and Xtream accounts, kept (encrypted) on the server | The server opens the stream; an ffmpeg recorder copies the picture, re-encodes the sound to AAC and writes fragmented MP4 segments, the last 30 minutes of them | `/api/livetv/live/:key/stream.mp4`: the recording as one endless MP4 |
| **Video Library** | Saved links in the server's `library.json` | The device's own copy in IndexedDB (8 MB parts), or the server's copy converted to MP4 | Read from the device, or `/api/library/file/:id` |
| **Kids mode** (YouTube only) | The newest 24 videos of every channel a parent approved (yt-dlp's flat listing), and, when the parent chose "plus screened videos", YouTube's search results for the parent's search words. With the switch "Everything that is in YouTube Kids": YouTube Kids' home screen (Shows, Music, Learning, Explore; `youtubekids.com/youtubei/v1/browse`, about 35 videos each) and, for the child's search, YouTube Kids' own search (`server/src/youtubeKids.ts`). Each list is kept 3 h. Every video then passes the rules (`server/src/kids.ts`); what the rules cannot settle waits for the AI (`kidsScreen.ts`) and is hidden until then | The same YouTube lookup as the YouTube app (`POST /api/kids/play`, which checks the rules again and adds the parts to skip) | Always the relay, into a plain `<video>` through Media Source Extensions |

On the server, a feed is filled into a stock (`server/src/reservoir.ts`) rather than inside a
request, and an item leaves the stock once all its play URLs are within 2 minutes of expiring. Search results,
account pages and TikTok resolves are shared jobs whose answers are kept (`server/src/jobs.ts`).

## Repository layout

Three products share this repository: the **web platform** (the npm workspace at the root: the
server, the browser client, the deploy scripts - every deploy path points here, so it stays at the
root), the **mobile app** (`mobileapp/`, .NET MAUI, Visual Studio: its first feature is **Mirror**, the
iPhone's screen on the Tesla, with a .NET broadcast extension; see [mobileapp/README.md](mobileapp/README.md))
and **Mirror's** web side plus a Swift twin of the phone app (`mirror/`; see [mirror/README.md](mirror/README.md)).

```
mobileapp/StreamAnywhere/         .NET MAUI app (iOS / Android / Windows / Mac Catalyst): the Mirror page
mobileapp/StreamAnywhere.Broadcast/  the iOS broadcast extension in C# (the mirroring itself)
mirror/README.md                  Mirror: how the three paths work, the protocol, the pieces
mirror/ios/                       the same phone app in Swift (XcodeGen project.yml), with the WebRTC direct link
client/   Vite 4 + TypeScript front end (no framework)
  src/media/demuxer.ts            streaming fetch (or Blob, or the media cache's head) → mp4box.js, Range and sidx seeking, backpressure, the recording for the media cache
  src/media/codecConfig.ts        avcC/hvcC/esds → VideoDecoderConfig / AudioDecoderConfig
  src/media/audioOutput.ts        Web Audio sink that doubles as the playback clock (+ wall clock)
  src/media/timeStretch.ts        sound faster or slower at its own pitch (WSOLA), for the playback speed
  src/media/downmix.ts            7.1 / 6.1 / other layouts → stereo (Web Audio folds only 1/2/4/6 channels)
  src/renderers/types.ts          the Renderer interface, LoadSource (URL / Blob / cache head / live / second sound file), player states and stats
  src/renderers/webcodecsRenderer.ts   the renderer every app uses (lab: Mode B): WebCodecs → Canvas
  src/renderers/videoElementRenderer.ts the fallback without WebCodecs (lab: Mode A): hidden <video> → rVFC → Canvas
  src/renderers/embedRenderer.ts        lab Mode C: official TikTok player iframe
  src/cors-test.ts                browser-side fetch()/<video> access tests
  src/diagnostics.ts              the six experiments (measured, with explanations)
  index.html + src/main.ts        the lab page: UI, source/renderer selection, direct-vs-proxy decision (src/testSources.ts: the public test MP4s)
  home.html + src/home/home.ts    the launcher: one app icon per platform (src/platforms.ts), zoom-open animation
  mirror.html + src/mirror/       the Mirror viewer (relay + WebRTC direct link; WebCodecs or MSE decoding), mirror-send.html = a desktop sender, mirror-local.html = the page the phone serves on its hotspot
  feed.html + src/feed/feed.ts    the feed page (feed.html?platform=tiktok|youtube|instagram|facebook): stream that follows the finger / mouse and snaps one video at a time (TikTok-like drag; the action icons travel with their video, the next video's come in with it), tap-to-pause, auto-scroll, playback speed, save; which videos hold a player, direct-vs-relay, the saved feed
  src/feed/player.ts              FeedPlayer: the canvas player of the feeds, the Library and Live TV (WebCodecs, or the hidden-<video> fallback)
  src/feed/mediaCache.ts          the feed's media cache (IndexedDB): downloaded bytes of recent videos, budget and sweeps
  src/accountVideos.ts            what a device keeps of an app's videos belongs to one server account: dropped when another becomes the active one
  src/feed/social.ts              the feed's panels: search, account pages with follow, messages
  library.html + src/library/     the Video Library: the page (library.ts), the IndexedDB store (db.ts), downloads (downloads.ts), what this browser can save (capabilities.ts), the player (player.ts: FeedPlayer fed from a Blob); download.html redirects here
  livetv.html + src/livetv/       Live TV: the channel browser + Settings (livetv.ts), the canvas player (player.ts: FeedPlayer on the server's endless MP4; no <video>, no hls.js), which codecs this browser decodes (codecs.ts)
  src/api.ts                      the API client (every slow request is registered in pending.ts)
  src/activity.ts / pending.ts    the one-line status at the bottom of a page that waits, and the list of what it waits for
  src/serverStatus.ts             watches /api/health and words the server's state for the waiting screens
  src/appUpdate.ts + public/sw.js the installed app: pages from the device's copy, updates in the background
  src/platforms.ts / ui.ts / busy.ts   the platforms (names, colours, categories); DOM and log helpers; button feedback while work runs
server/   Fastify 4 + TypeScript (Node 16 compatible)
  src/index.ts                    the entry point: the feed / resolve / search / session routes, the feeds' stocks
  src/config.ts / auth.ts         settings from the environment (the relay's built-in host allowlist); the site password and its cookie
  src/tiktok.ts                   native TikTok resolver (item/detail as a guest, the page JSON behind it) + server-side CORS probe
  src/feed.ts                     Explore feed (unsigned TikTok API: Chrome-like connection first, plain HTTPS behind it) + itemStruct → FeedItem conversion
  src/session.ts                  TikTok sign-in through a real Chrome/Edge (puppeteer-core), the For You capture and its pump, Explore from inside the browser, idle close
  src/social.ts                   TikTok profiles, comments and replies (guest requests first, the headless work page behind them); search, follow and messages through the work page
  src/tiktokGuest.ts              TikTok asked as a signed-out visitor without a browser: the guest visit, signed calls and pages, a pause per kind of read when TikTok stops answering
  src/tiktokSign.ts               the request signature TikTok's page script adds (X-Dynosaur / X-Gnarly), in plain TypeScript (third-party, MIT)
  src/tlsBridge.ts                HTTPS with Chrome's TLS handshake through a warm Python helper (scripts/tls-bridge.py, curl_cffi)
  src/tiktokWire.ts               what the signed-in For You page's own requests carry, names and sizes only (GET /api/session/wire)
  src/tiktokAccounts.ts           several TikTok sign-ins: the index, a profile folder per account, the pasted-cookie reader
  src/reservoir.ts / lastBatch.ts a feed's stock, filled in the background; the stock and the last batch kept on disk
  src/jobs.ts                     shared jobs: work that outlives its request, answers kept for the retry
  src/homeTopUps.ts / pressure.ts the home screen's top-ups, one at a time; how starved the machine is (memory, swap, load, late timers)
  src/youtube.ts                  YouTube: hashtag Shorts and channels through yt-dlp, the two-file resolve (direct lookup, yt-dlp behind it, the slow lane, the ad wait)
  src/youtubePlayer.ts            a video's play URLs straight from YouTube's player API (no yt-dlp)
  src/youtubeSearch.ts            search through youtubei/v1/search
  src/youtubeTv.ts                the code sign-in (Google's sign-in for TVs) and the home feed from the TV API
  src/youtubeSession.ts           YouTube sign-in, both kinds (code / cookies), the account check
  src/youtubeAvatar.ts            channel profile pictures: one small request per channel, kept 30 days
  src/instagram.ts                Instagram through a headless Chrome page: account catalog, embed-page resolver, explore/search/profile/For You, follow
  src/instagramSession.ts         Instagram sign-in (its own page shown live in the app / cookies / window), account check
  src/facebook.ts                 Facebook over plain HTTPS: Page listings (catalog), reel pages, explore/profile/search/For You
  src/facebookSession.ts          Facebook sign-in (cookies / window), settings-page account check
  src/ytdlp.ts                    yt-dlp: the warm helper processes (scripts/ytdlp-daemon.py), the CLI, the TikTok fallback resolver
  src/mirror.ts                   Mirror relay + signalling: /api/mirror/ws (WebSocket), rooms, ICE servers
  src/proxy.ts                    the relay: GET/HEAD /api/media/:id with Range support, 4 MB pieces for YouTube, ?dl= for a file download
  src/mediaStore.ts / http.ts     the relay's media ids (in memory, expire with the upstream URL); the HTTPS opener with cookies and the per-hop address check
  src/library.ts                  the Video Library: saved links, details, categories, thumbnails, the qualities a browser can get
  src/libraryFiles.ts             "Download to library": the server's own copy of a video, converted to MP4
  src/downloader.ts / ffmpeg.ts   yt-dlp download jobs (picture + sound merged); finding ffmpeg, probing a file, planning and running a conversion
  src/livetv.ts                   Live TV: providers (encrypted credentials), cached channel lists, favorites, tuning, the routes
  src/livetvM3u.ts / livetvXtream.ts / livetvEpg.ts   playlist parsing, the Xtream Codes API, XMLTV guides (streamed, windowed)
  src/livetvStream.ts             opening and classifying a stream, the ffmpeg recorder (fragmented MP4, last 30 min), the endless-MP4 route; the older HLS relay with encrypted segment tokens (kept, unused by the page)
  src/livetvCrypto.ts / livetvHttp.ts / livetvPresets.ts   AES-256-GCM at rest + tokens, http(s) opener with the private-address check, the community playlists
  src/activity.ts / activityRoutes.ts   what the server is doing, in words (say / track), and GET /api/activity
  src/progress.ts / logbuf.ts     per-platform progress text of slow jobs; the log tail behind /api/log
  src/setupReports.ts             the setup-report inbox: an installer elsewhere (deploy/windows/install.ps1) posts how its run went; read back by code
  src/ssrf.ts                     https-only, host allowlist, private-IP rejection
  src/tests/run.ts                executable checks (offline + live network); activity.ts, mirror.ts, youtubeAvatar.ts, setupReports.ts are its offline parts
shared/types.ts                   API types shared by both sides (FeedItem, MediaFormat, the platforms' categories)
shared/kids.ts                    kids mode: the rules, verdicts and the kids / parent API
shared/livetvHealth.ts            a Live TV stream's last tries and its good / weak / bad rating
shared/mirror.ts                  the Mirror wire protocol (mirror/1), shared with the viewer, the sender page and (as Swift) the iPhone app
deploy/gcp/                       the Google Cloud VM: setup-vm.sh (everything, on every boot) and its two updaters
deploy/windows/install.ps1        a Windows computer at home: one file that installs, updates, manages and removes the server
deploy/iis/                       the IIS copy of the app (built client + api.ashx)
research/                         the Python probes used to measure TikTok CDN behaviour (+ redacted results)
docs/RESEARCH.md                  detailed findings: cookies, CORS, Referer, expiry, signatures, Range
```

## Setup

Requirements: Node.js **16.17+** (tested on 16.17.0; 18/20 also fine), npm 8+. Optional:
Python 3 with `yt-dlp` (`pip install yt-dlp`) for the fallback resolver, and with `curl_cffi`
(`pip install curl_cffi`) for TikTok comments without a browser.

```bash
npm install
```

Configuration is optional. Copy `.env.example` to `server/.env` (or repo-root `.env`) and adjust:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | resolver/proxy port |
| `CLIENT_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | origins allowed to call `/api` |
| `PROXY_ALLOWED_HOSTS` | *(empty)* | extra upstream hosts the proxy may relay (`host` or `*.suffix`); TikTok CDN hosts and the bundled test-MP4 hosts are always allowed |
| `RESOLVER` | `auto` | `auto` (native, then yt-dlp), `native`, or `ytdlp` |
| `YTDLP_PATH` | *(auto-detect)* | explicit path to `yt-dlp` |
| `SERVE_CLIENT` | `false` | serve `client/dist` from the server (production) |
| `BROWSER_PATH` | *(auto-detect)* | Chrome/Edge executable used for TikTok sign-in / For You (feed page) |
| `TIKTOK_PROFILE_DIR` | `~/.streamanywhere/tiktok-profile` | browser profile that keeps the TikTok session (treat like a password) |
| `YOUTUBE_COOKIES_FILE` | `~/.streamanywhere/youtube-cookies.txt` | the YouTube cookie sign-in: a Netscape cookies.txt yt-dlp reads and refreshes (treat like a password) |
| `YOUTUBE_OAUTH_FILE` | `~/.streamanywhere/youtube-oauth.json` | the YouTube code sign-in ("Sign in with a code"): Google's sign-in for TVs, renewed by the server (treat like a password) |
| `YOUTUBE_PROFILE_DIR` | `~/.streamanywhere/youtube-profile` | browser profile of the YouTube sign-in *window* (deleted at sign-out) |
| `INSTAGRAM_COOKIES_FILE` | `~/.streamanywhere/instagram-cookies.txt` | the Instagram sign-in (Netscape cookies.txt; treat like a password); `…cookies.meta.json` next to it keeps the User-Agent the cookies came from |
| `INSTAGRAM_PROFILE_DIR` / `INSTAGRAM_LOGIN_PROFILE_DIR` | `~/.streamanywhere/instagram-profile` / `…-login-profile` | profile of the headless Instagram browser / of the sign-in page and *window* (both deleted at sign-out) |
| `FACEBOOK_COOKIES_FILE` | `~/.streamanywhere/facebook-cookies.txt` | the Facebook sign-in (Netscape cookies.txt; treat like a password); `…cookies.meta.json` next to it keeps the paste's User-Agent |
| `FACEBOOK_CATALOG_FILE` | `~/.streamanywhere/facebook-catalog.json` | each Page's last listed reels (a cache; deleting it is harmless) |
| `INSTAGRAM_CATALOG_FILE` | `~/.streamanywhere/instagram-catalog.json` | each account's last listed Reels (a cache; deleting it is harmless) |
| `INSTAGRAM_FOLLOWS_FILE` | `~/.streamanywhere/instagram-follows.json` | which accounts the signed-in Instagram account is known to follow (decides the follow "+"; deleted at sign-out, deleting it is harmless) |
| `LIVETV_DIR` | `<dir of TIKTOK_PROFILE_DIR>/livetv` | Live TV providers (`providers.json`, credentials encrypted), preferences, the encrypted channel caches and the parsed guides |
| `LIVETV_KEY_FILE` / `LIVETV_KEY` | `<dir of TIKTOK_PROFILE_DIR>/livetv-key` | the AES-256 key that encrypts Live TV credentials and channel caches (generated on first use, 0600; `LIVETV_KEY` = 64 hex digits overrides it; losing it loses the saved providers) |
| `LIVETV_USER_AGENT` | *(the upstream User-Agent)* | the User-Agent sent to IPTV providers |
| `ENABLE_BROWSER_SESSION` | `1` | set `0` to disable the sign-in feature entirely |
| `LOG_LEVEL` | `info` | `debug` adds per-request logs |

### Run (development)

```bash
npm run dev
```

Starts the server on http://127.0.0.1:8787 and Vite on http://localhost:5173 (Vite proxies `/api`).
Open http://localhost:5173 in Chrome/Chromium/Edge.

### Run (production build)

```bash
npm run build
SERVE_CLIENT=true npm start      # PowerShell: $env:SERVE_CLIENT='true'; npm start
```

### Site password

Every page and API call of the Node server needs a password (open are only `/login`,
`/api/health`, the Mirror pairing of a phone, and `/api/setup-report`, where an installer leaves
its report and the report is read back with its code). The login page sets an HttpOnly cookie that is valid for a year and renewed while the site
is used, so each browser types the password once. The repository holds only a salted scrypt hash
of it (`server/src/auth.ts`); `APP_PASSWORD_HASH` replaces it (the command to make a hash is in
that file, and a new password signs every browser out). `APP_PASSWORD_HASH=off` turns the
password off. The cookie is signed with a secret the server generates on first start and keeps in
`cookie-secret` next to the TikTok profile directory (`APP_COOKIE_SECRET` or
`APP_COOKIE_SECRET_FILE` override it); the hash alone, which is public, cannot mint a cookie.
A second password, the **kids password**, is set on the Parental controls page (its scrypt hash is
kept in `kids.json`, not in the repository). Typed on the same login page, it signs the device in
as a child: the cookie then carries a kids token, and the server lets that device reach only the
kids page, its scripts, `/api/kids/…` and the media relay. Everything else answers 403 or leads
back to the kids page (the list of what a child may reach is in `auth.ts`; a route added later is
closed to a child by default). The site password on the login page turns the device back into a
parent's. A new kids password signs every kids device out. See
[Kids mode](#kids-mode-parental-controls-youtube-only).

Behind a reverse proxy on the same host (Caddy) the per-visitor limits use `X-Forwarded-For`
(`TRUST_PROXY`, default `loopback`). The cookie goes to the same origin only, so a client on
another origin (GitHub Pages, `?api=`) cannot use a password-protected server. The IIS handler
has no password.

### Public copies

- Source: https://github.com/delucatech/StreamAnywhere
- Client on GitHub Pages (static, always on): https://delucatech.github.io/StreamAnywhere/
  Pages cannot run the resolver, so there the TikTok modes need an API: deploy the server (below)
  and open `https://delucatech.github.io/StreamAnywhere/?api=https://<your-app>.onrender.com`
  (the value is remembered; the header field shows the API status). Test MP4 and local-file modes
  work on Pages without any server because they never touch the API.

### Deploy to an existing IIS / ASP.NET site (no Node on the server)

`deploy/iis/player/` is a self-contained copy of the app for IIS: the built client plus
`api.ashx`, a single-file ASP.NET generic handler that re-implements the resolver and the
streaming proxy (C# 3 / .NET 3.5 syntax, so it compiles inside an ASP.NET 2.0/3.5 application;
verified against Windows Server 2016 / IIS 10 / .NET 2.0.50727 at https://delucatech.com/player/).

- Upload the folder (or unzip `deploy/iis/player.zip`) to `<site root>\player\`. No IIS
  application, app pool or server setting is needed; the handler routes by path info
  (`/player/api.ashx/api/resolve`, `/player/api.ashx/api/media/<id>`).
- Rebuild the client for another path with `VITE_BASE=/other/ VITE_API_BASE=/other/api.ashx npm run build -w client`.
- Differences from the Node server: no yt-dlp fallback; **no TikTok sign-in / For You feed**
  (the handler cannot run a browser; `/player/feed.html` serves the Explore feed and reports
  this in the sign-in panel); media ids live in the app domain and are lost on app-pool recycle
  (the client simply re-resolves); CORS origins and limits are constants at the top of `api.ashx`.
- The feed batch JSON is far above the MS11-100 member cap of `JavaScriptSerializer`, so the
  handler slices the response text itself (`ExtractArrayObjects` / `ShallowMembers`) and only
  deserialises each item's `video`, `author`, `stats` and `music` objects.
- `deploy/iis/probe.aspx` is a diagnostic page that reports the runtime, TLS and TikTok
  reachability from the server. Delete it after use.

### Deploy to a free Google Cloud VM (For You included)

The For You feed needs a browser on the server, which the container hosts below cannot provide.
Google Cloud's *Always Free* `e2-micro` (us-west1 / us-central1 / us-east1, 30 GB disk) can:

1. Console → Compute Engine → *Create instance*: name `streamanywhere`, region `us-central1`,
   machine `e2-micro`, boot disk Debian 12 (standard persistent disk, 30 GB), firewall: allow
   HTTP and HTTPS. Keep the default ephemeral external IP (a reserved static IP is billed).
2. Instance → *Edit* → *Automation* → *Startup script*:

```bash
#!/bin/bash
curl -fsSL https://raw.githubusercontent.com/delucatech/StreamAnywhere/main/deploy/gcp/setup-vm.sh | bash > /var/log/streamanywhere-setup.log 2>&1
```

   Save, then *Reset* the VM. [`deploy/gcp/setup-vm.sh`](deploy/gcp/setup-vm.sh) adds 2 GB swap,
   installs Node 20, Chromium and Caddy, builds the app into `/opt/streamanywhere`, runs it as a
   systemd service (`journalctl -u streamanywhere -f`), and serves it over HTTPS at
   `https://<external-ip-with-dashes>.sslip.io` (Let's Encrypt, no DNS needed). The first run
   takes about 10 minutes on an e2-micro; it runs again on every boot, so a *Reset* redeploys the
   latest `main`. (The same command also works once over SSH with `sudo`.)
3. Open `https://<that host>/feed.html` → Sign in → Sign in with QR code → scan with the app.

**Updates without a Reset** (step 6 of the script, added 2026-11-20). Two systemd timers. Both run
at `Nice=19` with idle I/O. Both wait until `/api/health` reports no `server.pressure` and an empty
`server.busy`, and they share one lock (`/run/lock/streamanywhere-deploy.lock`) with each other and
with the boot-time setup, so only one deploy or upgrade runs at a time on the e2-micro:

- `streamanywhere-ytdlp-update.timer` is always on. Daily at 09:30 UTC (03:30 US Central, plus up
  to 30 min random delay), it upgrades yt-dlp in the venv (`/opt/ytdlp`) and the zipapp
  (`/usr/local/bin/yt-dlp`). It skips the run when the venv already has the latest GitHub release,
  and waits up to 2 h for an idle server. It restarts `streamanywhere` only when a version changed,
  and logs `old -> new` (`journalctl -u streamanywhere-ytdlp-update`).
- `streamanywhere-autodeploy.timer` is opt-in. It checks `origin/<branch>` with `git ls-remote`
  30 min after boot, then every 30 min. When the branch moved, it reruns the app part of the deploy
  (fetch/reset, `npm ci`, build, restart) and nothing else. If `npm ci` or the build fails, it does
  not restart and does not retry that commit; the next push or a Reset will. A change to
  `setup-vm.sh` itself still needs a Reset, and the journal says so
  (`journalctl -u streamanywhere-autodeploy`). To turn it on, set the instance metadata key
  `auto-deploy` = `1` and Reset. Or put `AUTO_DEPLOY=1` in `/etc/streamanywhere.env`, then run
  `sudo systemctl enable --now streamanywhere-autodeploy.timer`; that value is kept when the script
  rewrites the file on the next boot. `auto-deploy` = `0` turns it off.

The scripts are [`deploy/gcp/ytdlp-update.sh`](deploy/gcp/ytdlp-update.sh),
[`deploy/gcp/auto-deploy.sh`](deploy/gcp/auto-deploy.sh) and [`deploy/gcp/lib.sh`](deploy/gcp/lib.sh).
They are copied to `/usr/local/lib/streamanywhere/`, so a `git reset` cannot rewrite a script while
it runs. `systemctl list-timers 'streamanywhere-*'` shows the next runs.

**Stable address without a paid static IP:** the ephemeral IP changes when the VM is stopped and
started. Create a free [DuckDNS](https://www.duckdns.org) subdomain, then add two instance
metadata keys (*Edit → Metadata*): `duckdns-domain` = `yourname` and `duckdns-token` = your token,
and Reset. The VM then keeps `yourname.duckdns.org` pointed at itself (cron, every 5 minutes) and
Caddy serves `https://yourname.duckdns.org`. Your own domain can CNAME to it (`feed.delucatech.com
→ yourname.duckdns.org`; then set metadata `public-host` = `feed.delucatech.com`). The IIS and
GitHub Pages copies of the client cannot use this server: it requires the site password cookie,
which only its own origin receives (see *Site password*). Untested from
my side: whether TikTok treats Google's IP range like a datacenter (captcha at sign-in or an
empty For You feed); the Explore feed and the resolver are unaffected by that.

### Deploy to a Windows computer at home (one command)

The same server as the VM, on a computer in the house: a home internet address instead of a
datacenter's (Instagram and YouTube treat the two differently), and far more memory than the
e2-micro's 1 GB. It needs Windows 10 or 11 (64-bit), about 3 GB of disk, a computer that stays on,
and a router you can reach. On that computer, open PowerShell and paste:

```powershell
irm https://raw.githubusercontent.com/delucatech/StreamAnywhere/main/deploy/windows/install.ps1 | iex
```

[`deploy/windows/install.ps1`](deploy/windows/install.ps1) asks for administrator rights (the
Windows "Yes / No" question), then asks three things, each with a default: the address (a free
[DuckDNS](https://www.duckdns.org) name and its token; it opens that page, and Enter alone skips
it for a server that only this computer can open), the site password (Enter keeps the one the
site already uses, see *Site password*), and whether new versions install themselves. About ten
minutes later it prints a checklist and the address. Running it again is safe: it keeps the
answers, the sign-ins and the library.

What it sets up, all inside one folder (`C:\StreamAnywhere`; `-InstallDir` names another):

| Folder / file | What |
|---|---|
| `tools\` | Private copies of Node.js 22, Python 3.13 (with yt-dlp and curl_cffi, each in its own environment), Deno, Caddy and the WinSW service wrapper. Nothing is installed system-wide, and a Node or Python already on the computer is neither used nor changed. ffmpeg is the build the server's own packages bring (`ffmpeg-static`), the one the development PC runs. The browser is the Edge (or Chrome) that Windows already has. |
| `app\` | The app, downloaded from GitHub as a zip (no git needed) and built there. `app\.version` holds its commit. |
| `.env` | The server's settings. The installer owns the lines it writes; a line added by hand (for example `GEMINI_API_KEY=`) is kept. |
| `data\` | The sign-ins, the library, Live TV's lists and Caddy's certificates: the only part worth backing up. The service runs with `USERPROFILE` set to this folder, so everything the server keeps under `~/.streamanywhere` lands in `data\.streamanywhere` rather than in the system account's profile inside `C:\Windows`. |
| `service\`, `logs\` | The two Windows services' definitions; their output (`StreamAnywhere.out.log`, `.err.log`, rolled at 10 MB) and the installer's own records (`setup-*.log`, `update.log`, `ytdlp-update.log`, `address.log`). |
| `scripts\streamanywhere.ps1` | A copy of the installer: the scheduled tasks and the desktop icon run this one, because `app\` is replaced on every update. |

- **Two services**, both starting with the computer and restarting when they stop:
  `StreamAnywhere` (Node, on `127.0.0.1:8787`) and, when an address was given,
  `StreamAnywhereCaddy` (HTTPS on 443 for the name, certificate from Let's Encrypt by itself).
- **The network.** The Windows firewall is opened for ports 80 and 443 (for Caddy only), the
  DuckDNS name is pointed at the home (and again every 5 minutes, since a home's address
  changes), and the router is asked through UPnP to send ports 80 and 443 to this computer
  (again once an hour: routers forget, and the computer's address in the home can change). A port
  the router already sends to another device is left alone. When the router has no UPnP, the
  checklist says so and gives the four steps of a manual port forward with this computer's
  address in them; the certificate then arrives by itself. `-NoUpnp` leaves the router untouched.
  A provider that shares one public address between homes (CGNAT) cannot be port-forwarded: the
  checklist says so when the router's own address is a private one.
- **Upkeep** (scheduled tasks under `\StreamAnywhere\`, running as SYSTEM): yt-dlp every night at
  03:30, and, if chosen, a check for a new version of the app every 30 minutes. Both wait until
  `/api/health` reports no `server.pressure` and an empty `server.busy`, the same test the VM's
  timers use, and share one lock with the installer. The computer is told not to sleep while
  plugged in.
- **Permissions.** Only administrators and SYSTEM can change the folder (the services run as
  SYSTEM out of it, and a folder made under `C:\` is otherwise writable by every user of the
  computer); `data\`, `logs\`, `.env` and `install.json` (the DuckDNS token) cannot be read by
  the computer's other users either.
- **"StreamAnywhere Manager"** on the desktop: status (the same checklist), open the site, update
  now, restart, change the answers, edit `.env`, the end of the server's log, send a report,
  uninstall. Uninstall asks whether to keep `data\` and `.env` for a later install.
- **The report: the installer writes back.** A home computer cannot be reached from outside until
  the install has worked, which is exactly when help is needed. So every install ends, well or
  badly, by sending a report of the run to the site that already exists
  (`https://teslavplayer.duckdns.org`, the [setup-report inbox](#diagnostics-without-a-shell)) and
  shows a **report code** (`K7QMD-3XHPW`); whoever helps reads the report with that code, from
  anywhere, without the computer's owner copying a log. The installer says so before it starts.
  What is in it: the error with its place in the script; Windows (edition, build, memory, disks,
  Smart App Control, a pending restart), virus protection and what it stopped in the last three
  days; the answers and `.env` with every secret value replaced by "set, N characters"; each
  tool with its version or MISSING; the folder and who may write to it; both services (state,
  exit codes, what the wrapper says) and the processes started from the folder; `/api/health`;
  the network (addresses in the home, the router, the public address, what the name resolves
  to, DuckDNS's answer, who listens on 80/443, the firewall rule, what the router forwards
  through UPnP, an HTTPS request with curl's full handshake output); the scheduled tasks and
  their last results; Windows' event log about the services, crashes and Smart App Control
  blocks; and the logs (this run line by line, the server's, Caddy's, the upkeep tasks').
  **Never** the site password or its hash, the DuckDNS token, the Gemini key or a sign-in: the
  values this install knows are removed by value, and anything shaped like `token=…`,
  `password: …` or a `scrypt:` hash by pattern, before the text leaves the computer. The same
  text is kept in `logs\report-<time>.txt` (the last ten). A failed update or yt-dlp upgrade by
  the scheduled tasks sends one too, at most one in six hours. `-NoReport` (or `-ReportTo off`)
  sends nothing and keeps only the file; `-ReportTo https://another.site` names another
  StreamAnywhere server; the choice is remembered in `install.json`. `-Mode report`, or "Send a
  report" in the Manager, sends one at any time.

How an update differs from the VM's: the new version is downloaded and built in `app.new\` while
the running server carries on; the switch is two folder renames with the service stopped for a
few seconds; and when the new version does not answer `/api/health` within 150 s the previous
folder is put back and started (the failed one stays in `app.bad\`). The last two weeks of built
scripts and styles are copied along, for pages cached on a device. The yt-dlp upgrade stops the
server for its half minute, because Windows does not replace files that the server's yt-dlp
processes hold open.

Other modes of the same file (`-Mode`): `update`, `ytdlp`, `ddns`, `status`, `report`, `menu`,
`uninstall`, and `run` (the server in a window, with the service's settings). `-NoSystem` installs the files
only, without administrator rights, services or network changes. Answers can be given up front:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/delucatech/StreamAnywhere/main/deploy/windows/install.ps1))) -DuckDnsDomain yourname -DuckDnsToken <token> -Unattended
```

**Windows 11's Smart App Control.** A fresh Windows 11 starts with it "evaluating", which blocks
nothing. If Windows has switched it on, it refuses programs it does not know, and several of the
tools are unsigned open-source builds (Caddy, the service wrapper, ffmpeg, Python's add-ons). The
installer reads the setting and says so at the start and next to a failure. Not observed: no
Windows 11 computer has run this yet.

Sign-ins do not move between servers: sign in to TikTok, YouTube and Instagram again on the new
one. The library's saved links are `library\library.json` under the data folder on either server.

**What was run, and what was not (2026-12-29).** On the development PC (Windows 10, Windows
PowerShell 5.1, not elevated) a `-NoSystem` install into an empty folder took 4.5 minutes: the
tools in 2, `npm ci` in 84 s, the build in 37 s. The server it built (Node 22.24, started with
`-Mode run`) answered `/api/health` with the private yt-dlp, its warm Python helper, Deno and the
bundled ffmpeg, kept its files under `data\.streamanywhere`, and served real guest requests:
TikTok Explore through the curl_cffi helper (5.7 s), a YouTube search (0.8 s), a video through the
player API (0.2 s) and a Shorts feed through yt-dlp (2.3 s). A forced update rebuilt in `app.new\`
and switched folders in 113 s with the previous build's scripts carried over. The generated
service definitions were read by WinSW (`status`), the Caddyfile passed `caddy validate`, and the
scheduled-task settings were registered once as a throwaway task. **Not run anywhere yet**,
because they need administrator rights on the real computer: the two services, the server's
browser (Edge) under the SYSTEM account, Caddy obtaining a certificate, the firewall rule, the
UPnP request (the development PC's router has no UPnP), the tasks as SYSTEM, and the Manager's
restart / uninstall. A first install that stops there writes what failed to
`logs\setup-<date>.log` and sends its report. The report itself was run the same day against a
copy of the server on the development PC: a full `-NoSystem` install posted its report (16 KB)
and the code read it back byte for byte; an install made to fail in step 1 sent the error with
its line in the script and the call stack; `-Mode report`, `-NoReport` and a report server that
does not answer (the text stays in `logs\`, the installer says so) behaved as described; the
report is put together in about 20 s. The parts of it that describe services, Caddy, the
firewall rule and the tasks have only ever said "not installed" / "none".

### Deploy to a free host (no PC required)

Because playback goes straight from the viewer's browser to TikTok's CDN, the server only
resolves metadata and (rarely) relays through the proxy, so a free tier is enough.

**Render (one click, runs the Dockerfile):**

1. Push this repository to GitHub.
2. In Render choose *New → Blueprint*, pick the repo; `render.yaml` creates a free web service
   (Docker, Node 20, yt-dlp included, `SERVE_CLIENT=true`, health check on `/api/health`).
3. Open `https://<service>.onrender.com`. Share that link; viewers need any internet connection.

Free-tier behaviour: the service sleeps after 15 minutes without traffic and takes 30 to 60 s to
wake. Koyeb's free tier works the same way with the same Dockerfile. Any Docker host works:
`docker build -t streamanywhere . && docker run -p 8787:8787 streamanywhere`.

Hosted deployments default to `HOST=0.0.0.0`, serve the built client same-origin (no CORS
setup), rate-limit `/api/resolve` and `/api/probe` to 20 requests per minute per IP and
`/api/media` to 120 (`RATE_LIMIT_RESOLVE`, `RATE_LIMIT_MEDIA`), and the client tries TikTok's
cookie-free redirect URL first so the CDN location is resolved from the *viewer's* IP rather than
the server's datacenter IP.

Things only a real deployment can tell you: whether TikTok serves its bot-check page to that
host's egress IP (then `/api/resolve` fails with "No embedded video JSON" and yt-dlp is tried),
and whether the free tier's bandwidth cap matters when the proxy fallback is used a lot.

### Tests
The offline checks include Live TV's: M3U parsing, the XMLTV scanner and guide matching, encryption and segment tokens, playlist rewriting, URL redaction, Xtream URL building.

```bash
npm test                 # offline checks + live network checks (public MP4 + public TikTok video)
SKIP_NETWORK=1 npm test  # offline only
TIKTOK_TEST_URL=https://www.tiktok.com/@user/video/123 npm test   # another public video
npm run typecheck
```

## Feed (TikTok-style stream)

Open **`/feed.html`** (from the launcher; `?platform=youtube` for YouTube). It is a full-window vertical stream like the app:

- One video per screen, scroll-snap. The video that fills the viewport plays; the others pause.
  Mouse wheel, touch, ↑/↓, J/K, PageUp/PageDown move between videos.
- **Tap/click the video to pause and resume** (Space does the same). **M** mutes, **D** downloads.
- **Full screen** (the Full action / **F** / **W**): the video fills the whole window (bars, rail and Up next
  hidden; the browser's fullscreen too where it allows it). **Exit full screen** (top right), **F** or Esc leaves it.
- **Auto-scroll** (checkbox / **A**): when on, a finished video advances to the next one; when off,
  videos loop.
- **Comments and the account, beside the video** (the bubble / **C**, the avatar / **P**; TikTok).
  **On wide screens (2026-11-25) a panel takes the Up next column**, top to bottom, the way
  tiktok.com lays a video out: at its top the account that posted the video (picture, name,
  followers / likes / videos once known, Follow), under it two tabs - **Comments** (the count, the
  comments and their replies) and **Videos** (the account's videos, three a row; a tap plays them
  from there, with the account's videos as the Up next list). The bubble opens it on Comments, the
  avatar on Videos; each tab reads what it holds the first time it is shown. It slides up as the
  sheet does, the line under the tabs slides across and the tab that comes on show slides in from
  its side. The video beside it stays whole and is still tapped, paused, liked and swiped
  (`commentsSide` in `feed.ts`; the layer lets everything outside the panel through), and the list
  of next videos is back when it closes (✕, Esc / **C**, or moving to another video). **It takes
  the width the window can spare**: while it is open its column grows from the list's 230-300 px
  up to 480 px (`fitStage`: only the empty air beside the video goes - the video keeps its size
  and slides a little to the left with the header, on the panel's own curve), and goes back when
  it closes. The name
  opens the account's full page (bio, messages, the big grid), which also stays what a search
  result or a phone opens. A column narrower than 220 px (a nearly square window), a window
  without that column, and full-window mode use the sheet instead (comments only; the avatar
  opens the account's page there). **While the comments are read, the notice
  is in the list itself** - spinner, "Loading the comments…", the step the server is on and a
  clock - where the first comment is about to be (under the ones on show for "More comments"),
  not on the status line above the sheet (`showCommentsLoading` in `social.ts`). **On phones** a
  white sheet slides up over the lower two thirds of the video (on a wide screen without the Up
  next column: of the video's own card). The video goes on playing above it, or stays paused if it was, and its picture is
  fitted into the room the sheet leaves: made smaller and moved up, whole, so nothing of it is
  hidden behind the comments (`fitVideoAbove`: a transform on the canvas, the cover and the pause
  mark, following the sheet as it slides or is dragged; on phones the top bar and the action
  column step aside meanwhile). The list scrolls by itself. Close it with a tap anywhere beside it
  (that tap does nothing else: the video is not paused by it), the ✕, Esc / **C**, or by dragging
  the handle down; dragging the handle up makes the sheet taller, down to a 120 px strip for the
  picture. While it is open the feed stays on this video: with auto-scroll on, the video
  repeats instead of moving on, and auto-scroll carries on as set once the sheet is closed. Comments
  are read-only (there is no box to write one).
- **⬇ Save** (the Save action / **D**) asks where the video goes. **Save to library** adds the link
  and its details (title, author, cover, length) to the Video Library, as *Save link* does there
  (see **Video Library**): the server keeps the link and details, never the video. The video is
  then kept in the library's store on this device: when it comes as one file (TikTok, Instagram,
  Facebook) the bytes this page already has (the media cache, else a fresh fetch) are written there
  at once; YouTube's sound is a separate file, so the library's *Download for in-app playback* runs
  instead (a server job merges picture and sound into a temporary file this device fetches). Any
  other device sees the entry in its library and downloads its own copy from there, as with every
  saved link. **Download to this device** fetches the cookie-free CDN URL as a blob (progress on the
  button) and saves it as `@author_<id>.mp4`; if the direct fetch fails it goes through the server
  proxy. The car's browser cannot save files, so only the library choice is shown there.
- Sources: **Explore** (TikTok's public explore feed, with the same categories as tiktok.com/explore;
  no sign-in; works with both the Node server and the IIS handler) and **For You** (your own feed
  after signing in; Node server only). On YouTube the two are **Shorts** (hashtag Shorts, guest)
  and **For You** (the signed-in account's recommendations, see **YouTube**).
- Playback is the WebCodecs pipeline on each video's `<canvas>` (`FeedPlayer`, the same renderer as
  the lab page's Mode B); no `<video>` element is on the page. Only a browser without WebCodecs
  gets a hidden `<video>` whose frames are copied into that canvas. The video in view and one on
  each side hold a player, the H.264 variant is preferred, and an error on the direct URL starts
  over through the relay - see [How a video gets on screen](#how-a-video-gets-on-screen).

**Signing in to TikTok (For You)** – `Sign in` offers two ways; both use the Chrome/Edge/Chromium
installed on the machine that runs the Node server, with a private profile, and StreamAnywhere never
handles the password:

- **Sign in with QR code** (default, works on a server without a display): a headless page opens
  TikTok's own `login/qrcode` page. The QR picture is read from the answer that page gets from
  TikTok (`passport/web/get_qrcode`, a base64 PNG; copying the page's canvas is the fallback) and
  shown in the feed page; scan it with the TikTok app on the phone and confirm. An expired code
  is renewed by the server: a click on the QR area, a reload of the login page, or as a last
  resort a new `get_qrcode` call made from inside the page (so TikTok's own script signs it).
  When TikTok asks for a verification after the phone confirmed (its error 2135: an e-mailed
  code), the feed page shows that page live and passes on what the user types; the server never
  enters a code by itself, and the attempt is held for 48 h so the code can be typed later.
- **Open sign-in window on server**: a visible browser window on TikTok's login page, for a PC
  where you can see the screen (any sign-in method).

When TikTok reports a session the status shows `@username` and the feed switches to For You. From
then on a *headless* instance of that profile opens `tiktok.com/foryou`: TikTok's web app
does its own request signing (msToken / X-Bogus / X-Gnarly), and the server only reads the
`recommend/item_list` responses that page receives (ads left out). While someone watches, a pump
keeps 20 videos ready by nudging the page (scroll to the end + ArrowDown, then 2.5 s) and stops
3 minutes after the last request; a request waits up to 12 s for its videos and, when none come,
checks the account and reloads the page once. The browser is not kept for good: it closes after
10 minutes without a TikTok request (`TIKTOK_BROWSER_IDLE_MIN`; the 1 GB VM needs the memory), and
sooner, when nothing is using it, to make room for Instagram's browser or a slow YouTube lookup;
the next request starts it
again with the profile and the videos already captured. That start takes up to a minute on the VM,
and nobody waits for it with videos at hand: the ones captured on the last visit and not yet shown
go out at once (the browser starts behind that answer), and a viewer with an empty screen gets the
account's last batch meanwhile. TikTok's play addresses last about an hour, so after a longer pause
a few of those go out without them and the page looks each one up as it comes up (`item/detail`
as a guest, no browser).

**A signed-in account is never shown the guest feed.** (Until 2026-12-17 it was, in three ways: the
server topped a For You answer up with Explore videos while the browser started; the home screen,
finding nothing ready for For You, saved Explore videos as the app's feed; and the app began with
Explore whenever its sign-in check was slow, failed or unanswered, sometimes for the whole visit.)
Now a For You answer holds this account's videos only. The app asks for For You straight away on a
device that has seen the account signed in (the home screen's sign-in badge counts), whatever tab an
earlier visit left behind, and does not bring back a saved Explore feed there; a device that knows of
no account asks the server first and waits up to 2.5 s for that answer before its first batch. A
sign-in check that got no answer is not a sign-out: the server says "still checking"
(`checkFailed`, feed code `tiktok_session_pending`), tries again by itself (six tries 30 s apart, the
next round 5 minutes later, "Check again" at once), and the app keeps asking for the account's feed;
when the server does not answer at all, the app asks again until it does and then switches a guest
feed over. Explore shows only for a guest, when the viewer picked it, or after TikTok itself said the
session has ended. `Sign out` closes the browsers and deletes the profile directory.

### Several TikTok accounts, and signing in with a browser's cookies

Built 2026-11-25. The server can keep more than one TikTok sign-in and switch between them
([`server/src/tiktokAccounts.ts`](server/src/tiktokAccounts.ts), the "Accounts on this server" list
in the sign-in panel):

- **The first account is the "main" one and stays where it always was** (`TIKTOK_PROFILE_DIR`).
  Nothing about accounts moves, renames or deletes that folder. Every other account gets a browser
  profile of its own under `tiktok-accounts/<id>/profile` beside it, and `tiktok-accounts.json`
  says which one is active and who each was when last seen (up to 8).
- **One account is active at a time**: the small server cannot run two browsers. **Switch** closes
  the server's TikTok browser and points it at the other profile; the other account's saved
  sign-in is checked on first use, exactly as after a restart. Nothing is deleted by a switch. What
  was read as the previous account (its For You stock, who it follows, its "last batch" for an
  empty screen) is dropped or kept apart per account.
- **Add another account** makes an empty account and switches to it; it starts signed out and is
  signed in like any other (QR code, a window on the server, or cookies).
- **"Use browser cookies instead"** signs the active account in with the cookies of a browser that
  is signed in to tiktok.com: for an account that lives in a desktop browser only and cannot scan
  the QR code. A cookies.txt export, a cookie extension's JSON or a `Cookie:` header is accepted
  (host names that a chat turned into links are repaired). Only tiktok.com cookies are kept, a
  `sessionid` is required, and four cookies that describe the exporting browser, not the account,
  are left out. The cookies are put into the account's browser profile and TikTok is asked who
  that is. **It is refused while the active account is signed in**, so another account's cookies
  can never land on top of it: add an account first.
- **Sign out** of the main account empties its profile, as before. Sign out of another account
  removes that account and makes the main one active again. **Remove** works on an account that is
  neither the main nor the active one.
- **Adding an account to a screen that cannot paste** (the car): run
  [`deploy/add-tiktok-account.ps1`](deploy/add-tiktok-account.ps1) once from a Windows computer
  that has the cookies file. It sends the cookies from that computer to the server over HTTPS, adds
  an account, signs it in and (with `-Test`) switches on "For You without the browser"; then every
  device picks the account from the profile icon. It prompts for the site password and keeps
  nothing. Example:
  ```powershell
  powershell -ExecutionPolicy Bypass -File deploy\add-tiktok-account.ps1 `
    -Server https://your-site -Cookies "$env:USERPROFILE\.streamanywhere\tiktok-cookies.txt" `
    -Label Spare -Test -BackToMain
  ```
  (It builds the JSON body by hand and talks to the server with .NET's `HttpClient`, because
  Windows PowerShell 5.1's `ConvertTo-Json` inflates a tab-heavy cookies file to tens of MB and its
  web cmdlet drops the slow sign-in request.)
- `GET /api/session/accounts` lists them; `POST /api/session/accounts` takes
  `{action: "add" | "switch" | "remove" | "direct", id?, label?, on?}`; a cookie sign-in is
  `POST /api/session/login` with `{platform: "tiktok", mode: "cookies", cookies}`.
- Checked on the PC with a spare account: signed in from pasted cookies in 4 s, its For You
  loaded, main ↔ spare switched three times (3 s each to the saved sign-in), a third account added
  and removed, and the helper script above added and signed in an account end to end; the main
  profile's folder was never touched.

**Picking an account from the profile icon.** With more than one account on the server, the
profile icon (left rail, or the bottom bar on a phone) opens a short list, "Use TikTok as": tap an
account to switch to it, or "Accounts and sign-in…" for the full panel. The accounts and the
choice live on the server, so every browser that opens the site (the car, a phone, another
computer) shows the same list and needs no TikTok sign-in of its own; the one account that is
active is active for all of them. A picked account that turns out to be signed out opens the
panel to sign it in.

**What a switch does on the screen (2026-11-25).** The page answers the tap before the server
does: the tapped row spins and says "Switching…" (the other rows wait, a second tap does
nothing), the profile icon says "Switching…", the playing video stops and the previous account's
videos leave the screen, and the middle of the screen says who is being switched to with a
running clock. The status line under it carries the server's step ("step 2 of 3 · closing the
previous account's browser"). When the server has answered (0.1-0.3 s when no browser has to be
closed, a few seconds when one does) the picker closes and that account's For You loads; its
first videos come with a line saying whose they are and which way they were read.

**Nothing of the previous account is kept on the device.** Its videos on screen, the saved feed
(the one that plays on when the page reopens) and its position, the kept search results and the
app's files in the media cache are dropped at the switch ([`accountVideos.ts`](client/src/accountVideos.ts),
`dropAccountVideos` in `feed.ts`); the phrases searched stay. The server forgets its side too:
the account's stock of captured videos, the search answers and account pages kept for every
device (`invalidateJobs`), and a For You answer that never reached the viewer is not put back
into another account's stock. A device that did not make the switch (the phone, while the car
switched) notices by itself: the session status, the accounts list and every For You answer name
the server's active account, each page remembers which account its videos were loaded as
(`localStorage`), and on a difference it drops them and loads the new account's. The home screen
does the same for the feed it keeps ready.

#### For You, search and follow without the browser (a test, per account, never the main one)

Built 2026-11-25. The personalised For You is the last thing that needs the headless browser, and
the browser is the heaviest thing on the small server. It can be asked from TikTok directly - the
account's own cookies, the copied signer, the Chrome-like connection (`accountForYou` in
[`tiktokGuest.ts`](server/src/tiktokGuest.ts)) - but that puts the account behind an **imitated**
signature, which TikTok could hold against it. So it is a switch per account, off by default:

- **The main account cannot be switched to it.** The server refuses (`setAccountDirect` in
  `tiktokAccounts.ts`: HTTP 409), whatever the page or a hand-made request asks; an index file
  edited by hand is read back without the flag; and the main account's cookies are never copied
  out of its browser profile, so there is nothing such a request could be made with. Its For You
  goes through the browser, as always.
- **Another account**: "Turn on" in its row of the account list (two taps; the row says what is
  at stake). From then on its For You is fetched without starting the browser: TikTok's `/foryou`
  page over the Chrome-like connection says who the cookies belong to (that is also the check of
  the saved sign-in), then `api/recommend/item_list` is asked, signed, about 6 videos and 2 s a
  request; the stock is filled behind the viewer's answer. The account's cookies are kept in
  `tiktok-accounts/<id>/cookies.json` (written when it signs in with cookies, or when the browser
  opens its feed) and updated as TikTok rotates them.
- **Search too (2026-11-25).** With the account's cookies TikTok answers the search without a
  browser, which it does for no guest: `api/search/general/full` (videos, 10-12 a page with their
  files, the next pages by `offset` + `search_id`) and `api/search/user/full` (accounts), signed
  (`searchTikTokDirect` in [`social.ts`](server/src/social.ts), `directGet` in `session.ts`). The
  JSON parameter the page adds (`web_search_code`) must be left out: with it the answer is an
  empty 200 within 80 ms. Measured on the PC: a search 1.9 s (6.5 s when it queued behind a For
  You fill: the helper sends one request at a time), the next page 0.4-0.5 s, no browser started.
- **Which way a read went is shown.** While waiting, the status line says "asking TikTok directly
  (no browser)" or "opening For You in the server's browser" / "searching in the server's
  browser", and the loading notice says the same; a batch that arrives while watching adds "asked
  directly, no browser" or "read in the server's browser" to its "+N new videos" line, and the
  search panel's result line ends the same way. `FeedResponse.via` / `SearchResponse.via` carry it
  (`direct` | `browser`), and the picker marks such an account "asks TikTok directly, no browser".
- **Follow and unfollow too (2026-11-25).** The account page as the account sees it names the
  account (id, secUid) and says whether it is followed; then the page's own request, `POST
  api/commit/follow/user/` (`type` / `action_type` 1 or 0), signed, with the page's csrf token in
  `tt-csrf-token` and an empty body (`followDirect` in [`social.ts`](server/src/social.ts)). TikTok
  took both from the PC: follow 1.0 s through the server's route, `follow_status` 1, the account
  page agreeing afterwards; unfollow the same, back to 0. An account in the test also reads
  account pages as itself, so the panel's Follow button shows the real state (a guest's page says
  "not followed" for everyone). The probe: `research/tiktok_follow_direct_probe.ts`.
- **Likes cannot be made this way (tried 2026-11-25).** `POST api/commit/item/digg/` signed the
  same way is answered `status_code 0` - and thrown away: the answer carries
  `tt-ticket-guard-result: 1101`, `is_digg` stays 1, the video still reads `digged: false` and the
  account's Liked list does not get it (with and without `verifyFp`, the page's csrf token, the
  write token of the HEAD request, a form body). TikTok's "ticket guard" wants the request signed
  by a key the browser generated and keeps (imported cookies carry none), which a follow is not
  asked for. So the heart stays a read-only count; a like would have to be pressed in the
  server's browser. Probe: `research/tiktok_like_direct_probe.ts`.
- **Still through the browser for every account**: messages (the inbox, a conversation, sending),
  the QR-code and window sign-ins, and the fallbacks behind the guest reads (comments on the
  signed-in work page, the profile page). The main account also follows, unfollows and searches
  through the browser. Profiles, comments,
  replies, Explore and video lookups are asked as a guest without a browser for every account,
  the main one included (next section).
- **Fallback**: a refusal, an empty answer or "signed out" sends that request through the browser
  as before; three failures in a row pause the direct path for 10 minutes, For You and search each
  on its own (`tiktokGuest.paths.foryou` / `.search` in `/api/health`).
- **The record**: every direct request is counted in the account's entry (`directCalls`,
  `directOk`, the last refusal and when), across restarts, and shown in its row ("Since Nov 25: 20
  of 20 requests answered"). That, and whether the account still signs in, is the evidence for
  ever offering it to the main account.
- `TIKTOK_DIRECT=0` switches the test off for every account.
- **Measured** with a spare account on the PC: after a restart its feed loaded with the browser
  never started - first request 4.5 s (the account page 1.4 s + the first list), later ones 0-2 s;
  36 different videos in six requests; 20 of 20 direct requests answered; the relay delivered a
  video's file with the account's cookies (206); the main account's feed request did not touch the
  direct path.

### TikTok without a browser (comments, replies, profiles, Explore, video lookups)

Built 2026-11-25. Much of what the server reads from TikTok needed the headless browser: the
comment bubble opened the video's page in it (10-60 s on the small VM, and a TikTok sign-in), a
profile opened the account's page, Explore fell back to it. Now the server asks TikTok itself, as
a signed-out visitor, in about a second. Every one of these keeps its earlier way as the fallback:

| Read | Without a browser (first) | Fallback (the original) |
|---|---|---|
| Comments | `api/comment/list`, signed | the signed-in browser's video page |
| Replies under a comment (new: "View 3 replies") | `api/comment/list/reply`, signed | none: the panel had no replies before |
| A profile | the account page's data block (details) + `api/post/item_list`, signed (30 videos a page, with their files) | the account page in the browser, yt-dlp's listing behind it |
| Explore | `api/explore/item_list`, unsigned, over the Chrome-like connection | the same request over Node's connection, then inside the browser |
| One video's files (`POST /api/resolve`) | `api/item/detail`, signed | the video's page over Node's connection, then yt-dlp |

**Still the browser:** search and account search (`api/search/general/full`, `api/search/user/full`)
and the profile-details call (`api/user/detail`) answer a guest with an empty body whatever is sent:
tried signed and unsigned, with the page's own parameters, and with the connection imitating
Chrome 124, 131 and the newest - which is why a profile's details come from the account page
instead. Follow, messages, sign-in and the personalised For You need the signed-in session.

How it works:

- **Two things make TikTok answer, and each alone gets an empty reply** (measured from the PC and
  from the VM's Google address): the **signature** TikTok's own page script (`webmssdk.js`) adds to
  every data request (`X-Dynosaur`, `X-Gnarly`, `msToken`), and a connection **opened the way Chrome
  opens it** (the TLS handshake). Node cannot change its handshake.
- **The signature** is computed by [`server/src/tiktokSign.ts`](server/src/tiktokSign.ts): about 500
  lines of arithmetic, copied unchanged from
  [sangzun-han/Tiktok-Api](https://github.com/sangzun-han/Tiktok-Api) (MIT, notice in the file). Its
  author worked the maths out from TikTok's public script. Every request gets a fresh one (it
  covers the request's address and the time); nothing secret is involved. It imitates **one build**
  of that script (2.0.0.561): TikTok served 2.0.0.569 on the day this was built and still accepted
  it, but a change to the maths will break it.
- **The connection** goes through one warm Python process
  ([`server/scripts/tls-bridge.py`](server/scripts/tls-bridge.py), the `curl_cffi` package;
  [`tlsBridge.ts`](server/src/tlsBridge.ts) starts it on the first request and stops it after 10
  idle minutes, `TIKTOK_TLS_IDLE_MIN`). It keeps no cookies and follows no redirects.
- **A guest visit** ([`tiktokGuest.ts`](server/src/tiktokGuest.ts)) is three requests: a device
  registration (the `ttwid` cookie), the Explore page (the device id and region TikTok gave this
  visitor) and one list call whose answer sets `msToken`. It is kept for 20 minutes or 150 calls
  and replaced as soon as TikTok answers it with an empty body (TikTok throttles per visit). Calls
  are spaced 0.6 s apart (`TIKTOK_GUEST_GAP_MS`). The user's TikTok session is never used here.
- **When TikTok does not answer** (the kept visit, then a new visit, then - when TikTok's page now
  loads another script build, at most once an hour - once more signed as that build): the read's
  fallback from the table runs. For comments a signed-in server reads the video page as before
  (`how` in the answer says which: `guest`, `page`, `fetch`, `dom`); a server without a TikTok
  sign-in says so. After 3 such failures in a row **that kind of read** is skipped for 10
  minutes - each kind (comments, replies, explore, profile, posts, video) counts by itself, so
  TikTok refusing one does not send the others back to the browser. A "no" from TikTok itself (no
  such account, comments off) is an answer, not a failure.
- **Explore does not depend on the signer**: TikTok answers that list unsigned, so it only needs the
  Chrome-like connection, and keeps working when the signature maths changes.
- **Who is followed** is something only the signed-in browser knows: a profile served this way
  shows what the browser learned earlier (a follow pressed, a profile it opened) and plain
  "Follow" otherwise; pressing it goes through the browser and corrects the button.
- **Checking it**: `/api/health` has `tiktokGuest` (`state` ok / failing / paused / unavailable,
  `paths` with the same per kind of read, the script build seen, counts, the helper);
  `GET /api/comments/check?id=<video id>` (site password) runs the guest path alone on one video
  and says what came back.
- **Needs** Python 3 with `curl_cffi` (`pip install curl_cffi`; `TIKTOK_TLS_PYTHON` names the
  interpreter). The GCP script installs it in its own venv (`/opt/tiktoktls`, so it cannot disturb
  yt-dlp's). Without it, or with `TIKTOK_GUEST=0`, everything works as before (and there are no replies).
- **Measured** (2026-11-25). PC: first open 2.5-4 s (helper start 0.7 s, guest visit 1.5-2.9 s),
  further pages 0.3-0.6 s. The VM after the deploy, 10 requests, all answered, no retries: the
  first one 4.6 s (helper start 1.0 s, guest visit 2.4 s), then 0.4-0.8 s on the server and about
  1 s in the panel (once 3.8 s, while the For You browser was loading the feed). The headless
  browser is not started for comments. The other reads, on the PC through the server's routes: a
  profile 3.8 s cold and 1.3 s warm in the panel (the 380 KB account page is most of it), its next
  24 videos 0.7 s, an account that does not exist 0.4 s; replies 0.3-0.6 s; an Explore batch
  1.0-1.1 s; a pasted link 1.3-1.6 s (the lookup itself 0.26 s, the rest is following each file's
  redirect); the relay delivered the files of guest answers (206, video/mp4).
  The VM after the second deploy (16:09-16:12 UTC), from the feed page in Chrome: 23 requests over
  six kinds of read, all answered, none retried. Comments 0.4-0.9 s (the first 5.3 s: helper
  start 1.0 s + guest visit 2.7 s); replies 0.5 s on the server, 1.0 s in the panel ("View 54
  replies" listed 20); a profile 6.7 s for the first 24 videos (the For You browser was starting
  beside it) and 1.5-2.9 s for the next 24; Explore batches of 26-29 videos in 1.7-2.0 s each,
  four in a row; a pasted link's lookup 0.5 s (the whole resolve 14 s: the redirect and CORS
  checks of its four files, as before).
- **Also answered, not used**: the signed-out For You list (11-12 generic videos, not anyone's
  feed), related videos, hashtag details and search suggestions.
- **With an account's own session** (a For You and a search without the browser): tried on
  2026-11-25 with a spare account and built as a per-account test that the main account cannot be
  switched to - see "For You, search and follow without the browser" under "Several TikTok accounts"
  above. Search is refused for a guest and answered for an account.
- **Looking before trying** ([`server/src/tiktokWire.ts`](server/src/tiktokWire.ts), built
  2026-11-25): whether that is possible at all can be read off the signed-in browser without
  sending TikTok anything. The server listens to what its own For You page sends by itself and
  keeps, for the last six such requests, the names and sizes of the parameters, headers and
  cookies (values only for version numbers and fixed words); `GET /api/session/wire` (site
  password) shows them, and `?storage=1` adds the names and shapes of what the page keeps in its
  storage - a key object is reported with its type, uses and whether it can be exported. A proof
  made with a key that cannot leave the browser would close the question.
  **What it showed** (the main account on the VM, 2026-11-25 16:52 UTC): `POST
  /api/recommend/item_list/` with the same 59 parameters a guest page sends, ending in
  `X-Dynosaur` (412 characters), `msToken`, `X-Bogus=1`, `X-Gnarly` (332); ordinary browser
  headers only - no `tt-ticket-guard-*` and no CSRF header, in the request or the answer; the
  account is in the cookies (`sessionid`, `sid_guard`, `sid_tt`, `uid_tt` and relatives); the body
  is gzipped JSON with one block, `realTimeClientInfo.consumption_data` (what was watched). So no
  key proof stands in the way; what remains is that the copied signer writes blanks where the real
  signatures carry fingerprint values (392 / 324 characters against 412 / 332). A spare account
  signed in from cookies on the PC got `tt-ticket-guard-result: 0` on every answer and was served
  all the same.

**Explore** is three paths. Since 2026-11-25 the request goes over the Chrome-like connection
first (`fetchExploreAsGuest` in `server/src/feed.ts`, see the section above): the same unsigned
call, answered every time in the tests from the VM. Behind it is the plain HTTPS request it
replaced as first choice (`fetchExploreDirect`: a cookie jar from one visit to `/explore`, reused
30 minutes; four tries), which TikTok refused from the VM's datacenter address two times out of
three. When both fail, the same request is made from inside the headless page on `/explore`, where
TikTok's script signs it (`fetchExploreViaBrowser` in `session.ts`); that path is then preferred
for 15 minutes, and `EXPLORE_VIA_BROWSER=1` makes it the first choice always. A top-up while nobody watches never
starts the browser. TikTok Explore is the one feed whose stock is kept filled around the clock
once used (`keepStocked`: target 60 videos, refilled under 40, 30 a call), because its play URLs
last about an hour.

Why this design: measured on 2026-10-08, `/api/recommend/item_list/` answers `{"status_code":0}`
without items unless the request carries the signatures minted by TikTok's `webmssdk.js` from a
browser fingerprint, even when replayed from the same machine; the Explore endpoint has no such
requirement from a residential address. The QR-login passport endpoints refuse the web app id
("Application has no permissions") when called from outside, so the server never calls them
directly: it reads the page's own calls, and makes its own only from inside the page. Headless
Chrome is served an error page unless it hides automation (user agent without `HeadlessChrome`,
`--disable-blink-features=AutomationControlled`, no `--enable-automation`) – `session.ts` does that.
The capture was first verified signed out (TikTok's guest feed: small batches of 1–6 items,
then a login wall); the signed-in path uses exactly the same capture and has run on the VM since.
Hosted containers (Render, Docker) have no Chrome: the feed page then offers Explore only and says so.

### How long a video stays playable (caches and expiry)

Nothing is kept past its play URL. An item's `formats[].expiresAt` is read from the CDN URL
(`expire=` on TikTok feed items and YouTube, `oe=` hex seconds on Instagram and Facebook) and
decides every cache. A format whose URL names no expiry has none: it never counts as expired in
the stock, and only its relay id ends, after 6 h (`mediaTtlMs`). The resolver (`POST /api/resolve`)
also reads `x-expires=` and the hex path segment of `tiktokcdn-us.com` URLs.

| Where | What | Lifetime |
|---|---|---|
| TikTok play URL | `expire=` on the feed's URLs; hex path segment on a resolved tiktokcdn-us URL | Explore batches from the plain request: ≈ 1 h (measured 2026-10-27; why that stock is kept filled). From the browser path: up to 48 h. A resolved video (2026-10-08): `expire=` ≈ 48 h, hex segment ≈ 60 h |
| YouTube play URL | googlevideo `expire=` | ≈ 6 h |
| TikTok cover | `x-expires=` | ≈ 3 days (measured 2026-11-28) |
| Instagram play URL / cover | `oe=` | ≈ 1 day (covers somewhat longer) |
| Facebook play URL / cover | `oe=` | ≈ 1 day |
| Server stock (`~/.streamanywhere/last-feed/<feed>.stock.json`) | the reservoir's ready items, reloaded after a restart | until each item's URL expires (2 min margin); file ignored after 14 days |
| Server last batch (`<feed>.json`, 30 items) | shown at once to a viewer with an empty screen while the fill runs | **only items whose play URLs are still valid**; a cover whose CDN URL expired is dropped; none left → the request waits for the fill |
| Car: saved feed (`localStorage`) | the videos around the one in view, restored at boot | 7 days, but **only videos whose URLs are still valid** (unknown expiry: 2 h); none left → a fresh batch is loaded |
| Car: media cache (IndexedDB) | downloaded bytes of recent videos | 24 h, saved feeds protected, LRU over the budget |

An expired video is therefore never put on screen (2026-10-26: expired Instagram covers showed as
broken images, and each expired item cost a resolve that waited 100 s behind the fill on a starved
VM).

**A cover that fails to load is asked for again** (2026-11-28, `client/src/feed/pictures.ts`; before
that one failed request left the row of the Up next list, NOW PLAYING included, without a picture
for good). The same rules serve the rows of the Up next list and the posters behind the canvases:

- A failed load is tried again after 1.5 s, 5 s and 15 s; a load that hangs (no answer for 20 s) is
  started again. While the device is offline no try is used up, and everything is asked for again
  the moment the connection is back.
- After those tries the picture is given up for now and gets a new round by itself after 20 s, then
  1, 2 and 4 minutes (five rounds, so an address that is dead for good is not asked for as long as
  the page is open).
- An address that says it has expired (`oe=`, `x-expires=`) is not asked for at all. On YouTube the
  plain thumbnail every video has (`i.ytimg.com/vi/<id>/hqdefault.jpg`) is the second address.
  A cover address that comes with a video lookup (`/api/resolve`) replaces a dead one.
- **While a row has no cover it shows a frame of the video itself**: a small copy of what the
  player painted (the first frame, then one from a second in). The video in view and the next one
  always have a player, so NOW PLAYING never stays empty. A row further down whose cover is dead
  keeps the placeholder until its video is next.
- The rows' pictures are lazy; the feed loads the ones on screen (and four rows around) itself,
  because an older Chromium loads a lazy picture inside a scrolling list only once it is fully in view.

A picture without a cover is transparent, never a broken-image mark.

### A request outlives its connection (`server/src/jobs.ts`)

The car's link drops often (tunnels, parking garages). Nothing the server was asked for is
cancelled when the request that asked goes away, and every answer is kept for the request that
comes next:

- **Feeds**: a fill runs in the reservoir, not in the request; its videos land in the stock. An
  answer that was already taken from the stock but never reached the car (the connection closed
  before the reply was written) goes **back to the front of the stock**, so the retry gets exactly
  those videos at once (`Reservoir.putBack`, TikTok For You `forYouPutBack`).
- **Search, account pages, TikTok resolves** run as *shared jobs*: an identical request while
  one is running **joins it** (no second browser trip); the answer is **kept** – search and account
  pages for 24 h on disk (`~/.streamanywhere/jobs/`, so a restart keeps them), resolves 30 min in
  memory. A kept answer younger than 10 min (resolves: 5 min) is final. An older one still goes out
  **at once** and the job **runs again in the background** (one at a time, 2 s apart). For search
  and account pages the old answer is marked `cachedAgeSec`, its expired play URLs and covers are
  stripped on the way out (the video's page gives fresh ones when it is played), and the client
  asks again 20 s later (up to 3 times): the fresh answer takes over the list, newer videos first.
  An old resolve goes out as it is. Failures are never kept.
- **The car** retries a search or account page that failed for lack of a connection (not one the
  platform refused) four times, 3 → 12 s apart, while the panel is open and the query unchanged;
  the feed already retried. Its own search memory still shows the last results of a phrase
  instantly while the server is asked.

`/api/stats` → `jobs`: hits, stale answers served, joined requests, runs, background refreshes.

## Launcher and platforms

**`/`** (`home.html`) is an iPad-style home screen: one icon per platform (TikTok, YouTube, Instagram, Facebook) plus the
Video Library, Kids (the Parental controls of [kids mode](#kids-mode-parental-controls-youtube-only)) and the lab player, a dock, and a zoom-from-icon animation into `feed.html?platform=…`; the feed's Home
button (top left) zooms back. A green badge on an icon means that platform is signed in on the
server (for Instagram after a server start: a sign-in is *saved* there; Instagram itself is only
asked once the app is opened, see [Instagram](#instagram)). The page has a web-app manifest, so it can be added to a phone's or tablet's home screen
and runs full screen. Platforms are declared once in `client/src/platforms.ts` (name, colours, icon,
categories); the feed page reads `?platform=` and labels, colours and routes itself accordingly.

## Installed app (PWA): opens from the device, updates in the background

Since 2026-11-19 the app is installed on the device like a downloaded app (`client/public/sw.js`,
`client/src/appUpdate.ts`, the `app-version` plugin in `client/vite.config.ts`). Before that the
pages came from the network first and the device's copy was only a fallback.

- **The build writes `/app-version.json`**: a version (a hash of the pages, the content-hashed
  script and style names and the public files) and the list of every file of that build.
- **The device holds one whole version** in one cache (`sa-app-v5`): the five app pages (home,
  feed, library, livetv, mirror), all scripts and styles, the icons, and the version file it came
  from. A page is answered from that copy **at once, without asking the network**, so opening the
  app does not wait for the server and works with no connection at all.
- **Every opening checks for a newer version.** "Opened" is a page load, a return from the
  browser's back/forward cache, or the page becoming visible again (the installed app brought back
  to the front, the car's screen woken). The worker fetches `/app-version.json`; a different
  version is downloaded in the background — scripts first, then all pages together, the version
  file last — and only then does the device switch to it. A download that fails half way leaves
  the version in use untouched. The scripts of the previous version stay (a page still open may
  need them); older ones are removed.
- **A page whose newer copy is ready reloads into it**, unless something would be lost: the feed
  after playback started, Live TV while a channel is open, the library while a video plays or a
  download runs, Mirror under a live picture. Those say "A new version of the app is ready" and
  get it at the next opening.
- **No answer from the server**: the page (opened from the device's copy) shows
  "Could not reach the server. Reconnecting…" while it tries again after 5, 10 and 20 s, then
  "Could not connect to the server…" for a few seconds, and keeps trying quietly every 30 s (and at
  once when the browser reports a connection). "Connected again." when the server is back.
- **What an update never touches**: saved videos and the feed's media cache (IndexedDB), settings
  (localStorage), the sign-in cookie. Channels, favorites and the library list live on the server.
- **What still needs the server**: feeds, Live TV, sign-ins, comments, messages. Only the Video
  Library's downloaded videos play with no connection.
- **Site password**: a signed-out device still opens its saved copy of the page; the check (or
  the first API call) then sends it to `/login`.
- **Development**: the Vite dev server has no version file, so the worker keeps and answers
  nothing there. To try the installed behaviour locally, build the client and run the server with
  `SERVE_CLIENT=1` (launch configuration `app-alt-noauth`, port 8790).
- Cache lookups ignore `Vary`: the server's CORS plugin answers everything with `Vary: Origin`,
  and module scripts are requested with an `Origin` header while the worker's downloads are not —
  a plain `match()` missed every script and an offline page stayed empty.

## Video Library

The **Library** icon on the home screen opens `library.html` (the Video Downloader grew into it;
`download.html` redirects there). One library of saved links is shared by every browser of the site;
videos are downloaded where you want them, on the device you are using:

1. **Save link** stores the URL in the library at once and looks its details up in the background
   (title, author, length, thumbnail; YouTube through yt-dlp, the others through the feed's resolvers).
   Duplicates are recognised by the video's canonical form (YouTube `watch?v=ID`, TikTok `video/ID`
   without the account, Instagram `reel/CODE`, Facebook `reel/ID`).
   A failed lookup keeps the entry with a placeholder title that can be edited. Nothing is downloaded.
2. **Download for in-app playback** stores the video in *this* browser (IndexedDB, in 8 MB parts
   written while the download streams) and the built-in player plays it, offline too.
3. **Save to device** writes a regular file: the destination picker on desktop Chromium / Edge
   (`showSaveFilePicker`), the downloads folder or the Files app elsewhere. The car's browser cannot
   save files, so the action is not shown there. A file saved this way is not an in-app copy.

Categories (create, rename, delete, assign several per video), search, a category filter and an
"On this browser" filter organise the list. Each card says where the video stands: *Saved to library*,
*Looking up details…*, *Downloading…* (with progress), *On this browser · 720p*, *Download failed*,
*Unavailable at the source*, *Downloading to the library…* / *Converting to MP4 on the server…* (with
progress), *In the library on the server · 1.2 GB*.

**Server** (`server/src/library.ts`): the library is one JSON file (`LIBRARY_DIR/library.json`,
default `<dir of TIKTOK_PROFILE_DIR>/library`, i.e. `/var/lib/streamanywhere/library` on the VM),
written atomically, with a `rev` that grows on every change so the pages can poll cheaply
(`GET /api/library?rev=N` answers `unchanged`). Thumbnails are copied once into `LIBRARY_DIR/thumbs`
(the platforms' cover URLs expire within days) and served from `/api/library/thumb/:id`.
`GET /api/library/entries/:id/options` lists the qualities a browser can get right now: YouTube =
the downloader's options (a server job that merges picture and sound with ffmpeg, then
`/api/download/jobs/:id/file`); TikTok / Instagram / Facebook / plain files = ready MP4s the browser
fetches itself, from the cookie-free CDN URL or through the proxy (`?dl=<name>` on a relay makes it
a file download). A source that says the video is gone marks the entry *unavailable*: the link is
not a backup of the video.

**Download to library** (`server/src/libraryFiles.ts`) is the exception to "links only": the server
fetches the video once into `LIBRARY_DIR/files/<id>.mp4` and every browser downloads its in-app copy
from `/api/library/file/:id` (Range requests served; `?dl=<name>` makes it a file download). A plain
file link is downloaded as it is (http or https, redirects followed, every hop checked to be a public
address; web pages refused); a platform video goes through `entryOptions()` like a browser would (the
recommended quality: YouTube through the downloader's server job, the others' ready MP4). The file
is then inspected with ffmpeg (`probeMedia` / `planConversion` in `ffmpeg.ts`, parsed from `ffmpeg -i`:
the ffmpeg-static package has no ffprobe). An MP4 with one picture track and at most one
sound track, all of which the browsers decode, is kept as it is; anything else becomes one. Picture
and sound are decided separately: the picture is **copied** when it is 8-bit H.264 / H.265 / VP9 /
AV1, else **re-encoded** (libx264 veryfast, ≤ 1920 px wide), which is slow on the e2-micro and said
so on the page; the sound is copied when it is AAC, else re-encoded to stereo AAC (160 kbps). So an
MKV / WebM / AVI with H.264 + AAC is a remux of seconds, and H.264 + AC-3 re-encodes the sound only. The default sound track is kept
when there are several; subtitles and attachments are dropped. A thumbnail is grabbed from the file
when the source gave none. Progress (`entry.file`: queued → downloading → converting → ready / error,
percent and a line of text) reaches the pages through the usual poll; one import runs at a time, a
server restart re-queues what was running (three attempts), `POST …/import/cancel` stops it, `POST
…/file/delete` removes the copy (the link stays), removing the entry removes the file. Limits:
`DOWNLOAD_MAX_BYTES` per file (2 GB), `LIBRARY_FILES_MAX_BYTES` for all of them (15 GB).

**MKV in the player.** The WebCodecs pipeline reads MP4 only (mp4box.js), so an MKV saved as a plain
link and downloaded to a browser as it is does not play there; the options list greys it (*won't play
here*) and points to "Download to library". As a last resort the library player hands a Matroska /
WebM blob to the hidden-`<video>` renderer, where Chromium's own demuxer may play it (H.264 + AAC
inside); Safari cannot. The reliable path is the server's conversion.

**Browser** (`client/src/library/`): `db.ts` is the IndexedDB store (library mirror, video records,
blob parts); a video counts as present only when its record and all its parts are there with the
recorded size (`verifyVideos`, run on every load), so a store the browser evicted shows *Download
again*, never a stale "available". `downloads.ts` runs the tasks (progress, cancel, retry, quota
check before a download, `QuotaExceededError` cleaned up). `capabilities.ts` decides per browser
which actions are offered (Tesla: no file saving; iPhone: Files app and the share sheet; Chromium:
destination picker). The service worker keeps the page and its scripts on the device, so the library
opens offline (see *Installed app* below).

**Player** (`client/src/library/player.ts`): the feed's `FeedPlayer` on a canvas, unchanged — WebCodecs
(mp4box demux → `VideoDecoder` / `AudioDecoder` → canvas 2D + Web Audio) or the hidden-`<video>`
fallback. The only addition to the pipeline is a Blob source in `Mp4Demuxer`: the stored file is read
with `Blob.slice()` where a URL would be fetched with a `Range` header (the `<video>` fallback gets an
object URL). The pipeline has no other network dependency, so local videos play with the network off.
Around it: tap to pause, a seekable bar, previous / next by button, vertical swipe, wheel or arrow
keys, mute, fullscreen, auto-advance. On an iPhone (only a `<video>` can go fullscreen there) the
fullscreen button hands the stored file to a plain `<video>` in the system player and returns to the canvas
afterwards: the one place a `<video>` is shown. Qualities whose codec the browser cannot decode
(`VideoDecoder.isConfigSupported`) are greyed for in-app downloads and still offered as files.

Browser notes: Safari on iPhone may clear site data (the local videos) after 7 days without a visit
unless the app is on the Home Screen; the page asks for persistent storage where the API exists and
says in its footer what the browser granted. Removing a library entry deletes the local copies on
every browser the next time they open the library; deleting a local copy keeps the entry.

## Live TV

The **Live TV** icon on the home screen opens `livetv.html`: the channels of the providers set up
in its **Settings** (the gear), played in the browser. Providers are shared by every browser of the
site (the site has one account, its password) and kept on the server.

**Providers** (`server/src/livetv.ts`): two kinds. An **M3U / M3U8 playlist** needs a name and the
playlist URL; an **Xtream Codes** account needs a name, the panel's URL, a username and a password.
Both take an optional XMLTV guide URL. Settings lists them with their state (*1,496 channels in 74
groups · refreshed 5 min ago · guide: 53 channels, 3,028 programmes*), an on / off switch, **Test**
(fetches the playlist or asks the panel about the account and counts the channels, without saving),
**Refresh channels**, **Edit** and **Delete**; the add / edit form has the same **Test connection**.
The **community playlists** section offers the free lists in one tap (`server/src/livetvPresets.ts`:
iptv-org – the full list, by country, by category – and Free-TV; checked 2026-10-28, the full
iptv-org list had 11,300 channels; the Pluto TV / Samsung TV Plus / Plex lists of i.mjh.nz are gone,
their channels are in iptv-org's lists). Whether a channel in such a list is up, allowed from the
server's country, and in a format the browser plays changes by the hour: the page says so, and the
player says what it found per channel.

*Storage.* `LIVETV_DIR/providers.json` holds the public fields in the clear and each provider's
credentials (the playlist URL, which often embeds a token; the panel address, username and password)
as one AES-256-GCM blob (`server/src/livetvCrypto.ts`; the key is generated on first use into
`livetv-key` next to the cookie secret, 0600). The cached channel lists (`LIVETV_DIR/channels/<id>.enc`)
are encrypted too, since Xtream stream URLs embed the account. The page gets a provider's playlist
URL and username back for the edit form, never the password (`hasPassword`; an empty password on
save keeps the saved one). The log sees providers by name and URLs redacted (`redactUrl`: the
`/live/<user>/<password>/` path segments, `username=`/`password=`/`token=` query values, and the
account's strings themselves are masked). Favorites, hidden channels, which channels did not
play last time, and the last channel watched are in `LIVETV_DIR/prefs.json` – shared by every
device, mirrored in the browser's localStorage for an instant first paint. The logos that failed
to load are per device (localStorage only).

*Channel lists.* A refresh fetches the playlist (up to 64 MB; `livetvM3u.ts` reads `#EXTINF`
attributes, `#EXTGRP`, `#EXTVLCOPT` / `#KODIPROP` / `#EXTHTTP` request headers, DRM license props
– such a channel is listed but marked *DRM* and refused with the reason – and the `url-tvg` guide
URL) or asks the Xtream panel (`livetvXtream.ts`: `player_api.php` for the account, the live
categories and the live streams; `xmltv.php` for the guide). Channel ids are stable across refreshes
(the guide id + name, else the URL, hashed), so favorites survive. A group-title with semicolons
(iptv-org writes a channel's categories as `Animation;Kids`) is split: the channel is in each group.
Enabled providers whose list is older than 12 h are refreshed when the page asks for the state
and on a 30 min timer (so the lists, and the guides loaded after them, are fresh before the
page opens); the refresh button at the top and **Refresh channels** in Settings do it now. `GET /api/livetv` (providers,
preferences; `?rev=N` answers `unchanged`) and `GET /api/livetv/channels` (`?rev=N` likewise) feed
the page, which polls them.

*One tile per channel, its streams as backups.* The community lists overlap: the user's eight
iptv-org lists (a country and seven categories) name the same channels over and over, mostly with
the very same stream, sometimes with another ("CNN" and "CNN HD"), so the channel browser showed
one channel three or four times. `GET /api/livetv/channels` folds them (`mergeChannels` in
`livetvM3u.ts`, pure and tested): entries with the same stream URL, the same guide id in full, or
the same name (`channelNameKey`: lower-case, quality words dropped, punctuation gone but for "+")
within one country (the guide id's `.us`) or, without a guide id, within one provider are one
channel. Affiliates with different names ("CBS KUTV", "CBS KIRO-TV") and same-named channels of
different countries stay apart. The merged channel carries `sources` (one per distinct URL, in list
order, DRM streams last; each with its provider, the list's own name and the quality tag) and
`keys` (every entry's key, so favorites, hidden and "did not play" lists match whichever of them
they were made with); the tile says *N streams*. The player tries the sources in order, the ones
that did not play last time last: a tune the server refuses, a stream that will not decode or that
stops sending video moves to the next with a toast (*Stream 1 did not play (…). Trying stream 2 of
3…*) and the opening overlay says which stream is on; the last one's failure is the message shown.
Favorites are kept under the channel's first key (taking one off clears every key), hiding hides
every key, and Settings' hidden list shows one row per channel.

*How a stream has been playing.* The lists carry no ratings or uptime (iptv-org's own checker only
tags a name `[Not 24/7]` / `[Geo-blocked]` and drops streams that stay dead), so the server keeps
its own: the last ten tries of every stream within 14 days (`prefs.health`, `shared/livetvHealth.ts`),
each with whether the tune opened and, from the page's report on the first picture
(`POST /api/livetv/health`), the milliseconds from the tap to it; a stream that stops or will not
decode after it opened is reported as a failed try. `rateStream` turns them into **good** (the last
try opened and at least 4 of 5 did, not slow to start), **weak** (the last try opened but others
failed, or the first picture takes over 25 s; or the last try failed but half of them opened) or
**bad** (the last try failed and most did), each with a line for the tooltip (*Good: played 9 of the
last 10 times, starts in about 8 s*). The tile shows the best stream's rating as a green / yellow /
red dot before the name (none until tried); a channel whose best stream is bad is dimmed and sorted
last, good ones first, untried before weak; the player tries a channel's streams in that order
too, and says *has been shaky* / *did not play last time* in the subtitle. The old `prefs.broken`
mark stays in step (set by a failed try, cleared by one that opened).

*Guide* (`server/src/livetvEpg.ts`). XMLTV files run to hundreds of MB uncompressed, so a guide is
parsed as it streams in (gunzipped on the fly) and only the programmes of the provider's own
channels from 4 h ago to 40 h ahead are kept, in memory and in `LIVETV_DIR/epg/<id>.epg.json`;
reloaded after 6 h when asked for. Channels are matched by id (`tvg-id` / `epg_channel_id`, also
without the `@region` suffix), else by name (lower-cased, quality tags dropped), else by the first
words of the name (a regional variant such as *BBC One East Midlands* gets the *BBC One Lon HD*
listing). `GET /api/livetv/guide?keys=…` gives now / next for the channels on screen (the tiles show
the programme and its progress), `GET /api/livetv/guide/:key` a channel's listing (the player's Guide
panel). Presets whose epgshare01 guide exists carry it (UK, IT, DE, FR, ES, MX, IN); the US one is gone.

*Playback* (`server/src/livetvStream.ts`, `client/src/livetv/player.ts`). A channel's stream is
opened by the server, never the browser: IPTV streams are mostly plain http (unloadable from an
https page), few allow cross-origin requests, and Xtream URLs carry the password. `POST /api/livetv/tune`
opens the stream once (`openLive`: http or https, any public host – the private-address check of
`ssrf.ts` on every hop – redirects followed, 15 s) and classifies it by status, Content-Type and
first bytes:

- every **live stream** (an HLS playlist or a raw MPEG-TS) goes through the ffmpeg **recorder**:
  the picture copied (`-c:v copy`; for HLS one variant – `pickVariant`: a codec this browser
  decodes first – the page tests `VideoDecoder.isConfigSupported` (`client/src/livetv/codecs.ts`)
  and sends the list with the tune; H.264 before HEVC when it sent none – then the best at or
  under 1080p / 12 Mbps and the Video quality setting; with the master and `-map p:N` when the sound is a separate
  rendition; `-http_persistent 0`, since a CDN closing its keep-alive connection mid-segment
  otherwise cost the rest of that segment), the sound re-encoded to stereo AAC-LC (ADTS AAC out
  of MPEG-TS cannot be copied into MP4; MP2 / AC-3 the page cannot decode), written as
  **fragmented MP4** (`init.mp4` + `segNNNNN.m4s`, 3 s target, keyframe-aligned) into a playlist
  that keeps the **last 30 minutes** (600 segments, deleted as they age; disk, not memory: ~400 MB
  at 1.7 Mbps; `LIVETV_DIR/cache`, emptied at start, never a RAM-backed /tmp). Ready after the
  first segment (it was two until the slow-start fix below; 5–12 s was measured on CNN with two).
  Without ffmpeg a live channel is *unsupported* with that said;
- the page plays the recording as **one endless MP4**: `GET /api/livetv/live/:key/stream.mp4?from=live`
  (or `from=<seconds of the recording>`) sends the init segment, then every segment from that point
  on, then each new one as ffmpeg finishes it (an async generator behind `Readable.from`, so a
  paused reader stops it at its next yield; a segment the window dropped meanwhile is skipped to the
  oldest kept). `GET …/window` says what the recording reaches back to (`start`, `end`, and `edge`,
  where `from=live` starts: three segments before the end; each segment's start is its first
  fragment's `tfdt`, parsed from the file's head and cached). **No `<video>` element anywhere**:
  the theater is a `<canvas>` drawn by the feed's WebCodecs pipeline (fetch → mp4box → VideoDecoder
  / AudioDecoder → canvas 2D + Web Audio), the way TikTok videos play, through `FeedPlayer` with
  `LoadSource.live` (no duration, no in-file seeking, the clock follows a jump in the timestamps;
  the stream ending is a lost connection the player reconnects from, see *A dropped connection*
  below) and `startAt` (frames before the seek target are decoded and dropped). A media file (MP4) a playlist
  links to goes through the same pipeline as a file;
- **pause and rewind**: pausing freezes the renderer's clock (its download pauses with it, the
  recorder keeps going); resuming continues from the pause point (from the oldest point kept when
  paused longer than the window); ← → skip 10 s and the seek bar (shown once the recording reaches
  back 20 s) reload the stream from that point; **L** or the amber badge (*−2:35*, with the clock
  time that was) jumps to live. The player sends a viewer id with the tune and `POST /api/livetv/leave`
  when it switches channel, closes, or the page goes away (a beacon), so a left channel's recorder
  stops 8 s later and its files go with it; at most `LIVETV_MAX_RECORDERS` (2) run at once – a third
  channel stops the one nobody asked for the longest – and 3 min without any request stops one
  anyway. Lossy feeds exist: iptv-org's CNN carries 6 real seconds in every 12 s segment (a
  timestamp hole for the rest – what froze the picture on a `<video>` while the sound went on); the
  canvas renderer jumps across such holes, and a stall under 1.2 s shows no overlay. The server
  remembers each stream's codec and refuses the tune early for a browser that said it does not
  decode it; on a codec failure the player moves to the channel's next stream, and the channel is
  *unsupported* with that said only when none is left;
- a **media file** (MP4 / WebM) is relayed as it is (`/api/livetv/file/:key`, Range forwarded);
- the older **HLS relay** is still in the server but the page does not use it: an HLS playlist
  rewritten so that every URI (variant and media playlists, segments, keys, init maps) is a
  same-origin path whose token is the upstream URL AES-GCM-encrypted
  (`GET /api/livetv/hls/:key/index.m3u8`, `…/p/:token.m3u8`, `/api/livetv/seg/:key/:token`;
  Fastify's `maxParamLength` is raised for the tokens), and the recorder's own files
  (`/api/livetv/remux/:key/:file`);
- **MPEG-DASH**, a **web page** (a YouTube / Twitch link in a playlist), **DRM** and unknown formats are
  *unsupported* with the reason; an HTTP error, nothing, or a timeout is *unavailable* with the
  status (403 = geo-blocked or refused from the server, 404 = gone…).

The verdict is kept for 5 min per channel. The player (`client/src/livetv/player.ts`) is a canvas:
states *tuning* → *loading* → playing (controls hide after 3 s; LIVE badge; now / next with
progress) or paused, or *unavailable* / *unsupported* with the message, **Try again**, **Next
channel**, **Hide channel**, **Close**; a fetch / HTTP failure maps to *unavailable*, a decoder
or codec failure to *unsupported*. Previous / next channel follow the browser's current list
(buttons, ↑ ↓, a vertical swipe), **F** favorite, **H** hide the channel (also a button in the
error message), **G** the guide panel, **M** mute, fullscreen (the theater). There are no closed
captions on the canvas path (nothing draws text tracks; CEA-608 would need its own parser), and
no `<video>` fallback is wanted: on a browser without WebCodecs the feed's hidden-video-to-canvas
renderer (`FeedPlayer` mode `video-canvas`) is what runs, as it does for the feed.

*A slow start is continued, not thrown away.* On the free VM under load (the channel lists
refreshing, a headless browser) ffmpeg took over 30 s to its first segment for channels that play
fine, so the tune gave up ("no video from the provider in 30 s") and the user had to open the
channel again. A tune now waits 60 s for the first segment (one is enough: the live stream route
starts from it), and a tune that gives up leaves the recorder running (`waitReady` in
`livetvStream.ts`): the next open of the channel, by the user or by the player's move to the next
stream and back, waits on the same recorder, which by then usually has its segment; the idle reaper
stops one nobody comes back for. Stale channel lists are refreshed one at a time with 20 s between
them, and not while a channel is being opened (`keepFresh`): the eight lists parsing together was
the load that starved the recorder.

*A dropped connection continues where it stopped.* The car's connection comes and goes. When the
live stream breaks off at the network (a fetch failure, the proxy's 502 / 503 / 504, the endless
recording ending), the player keeps its position and goes *reconnecting*: the overlay counts
("Connection lost (…). Reconnecting… 12 s · attempt 4 · it continues where it stopped"), the
recording's window is asked for every 2 s for the first 15 tries, then every 5 s, for up to ten
minutes, at once when the browser says it is back online or the viewer taps play. The server keeps
the recording for minutes without a viewer, so when the window answers the stream is loaded again
from the kept position (or live when that fell out of the window) with a toast saying how far
behind live it is; a 404 means the recording is gone (the server restarted, the reaper took it) and
the channel is tuned again from live. A stream that ends within 20 s of its first picture three
times in a row is the channel's fault and moves on to the next stream instead. None of this counts
as a failed try in the stream's history.

*The sound decoder falling behind.* From the car: "Sound stopped for 2.1 s (decoder queue 15, 119
chunks waiting, 364 dropped …); restarting it", over and over. The car's AudioDecoder answered
seconds late (its computer busy with a 1080p picture), the chunks came back behind the clock and
were dropped, and the watchdog restarted a decoder that was merely slow. Three changes: sound is
now decoded and placed 6 s ahead of the clock instead of 2.5 (a late answer still lands in the
future; up to 32 chunks with the decoder); when the sound timeline is about to run dry while chunks
are still with the decoder, playback *buffers* (the clock pauses, as it does for missing frames)
until 1.5 s of sound is back, instead of dropping what comes late (`audioStarved` / `audioReady`,
counted as *Audio waits*); and the watchdog restarts the decoder only when the timeline has really
run dry for 2 s with chunks waiting, never while seconds of sound are still queued (a restart drops
what the decoder holds). The watchdog's line now also names the picture's side (fps, frames
dropped, decode queue, sound waits), since a starved sound decoder usually means a starved video
decoder. And **Settings › Video quality** (per device, `streamanywhere.livetv.quality`, default *up
to 720p*) sends `maxHeight` with the tune: `pickVariant` picks the best HLS variant under it (less
decoding for the car's computer, less data on its connection); a tune asking for another variant
restarts the recorder when nobody else is watching it.

Nothing waits silently: while a channel opens, the overlay ticks every second with what the server
is doing and for how long (*Checking the stream with the provider…*, *Starting the recorder…*,
*Recording started, waiting for the first picture (1 of 2 segments)… 7 s*, *Downloading and decoding
the first frames…*), from `GET /api/livetv/tune/status?key=` (the phase of the tune in flight, the
recorder's segment count and last ffmpeg line, and the server's load per CPU: above 1.5 the overlay
adds *The server is busy; this takes longer than usual*). The page start does the same: the home
screen's splash and the channel area say *Connecting to the server… N s* / *Loading the channel
list… N s* (after 10 s: the server is slow, still waiting), the first requests time out (45 s state,
90 s channels), and a failed start shows the reason with **Try again** (the splash itself is tappable);
the poll retries anyway. The HLS relay
routes (`/api/livetv/hls/…`, `/api/livetv/seg/…`) stay for an HLS player that wants them; the
page does not use them.

Key frames that are not (seen in the car 2026-10-29: "An EncodedVideoChunk was marked as type `key`
but wasn't a key frame"): some live streams flag frames as sync samples that hold no IDR picture
(open GOP, recovery-point SEI), and Chrome's decoder refuses such a chunk. The renderer now walks
each sync sample's NAL units (`isKeyFrame`, length prefix from avcC/hvcC) and treats one without an
IDR / IRAP picture as a delta frame (counted as *Fake key frames* in the stats), so decoding waits
for a real key frame. Should the decoder still refuse a chunk, it is reset and configured again and
fed from the next key frame (*Decoder restarts*; three within a minute = the stream fails as before),
and the Live TV player answers a decoder failure by opening the same stream once more before it shows
anything.

Sound that stops while the picture goes on (seen in the car: "audio works for about a second, then
nothing") has a watchdog in the WebCodecs renderer (`audioWatch`, every frame step while playing with
sound): the sound timeline run dry for 2 s (the clock past the last placed chunk) although there is
sound to decode means the decoder stopped answering or the timestamps left the clock, and the sound
is restarted where the
picture is (the AudioDecoder reset and configured again, the clock re-based; up to three times in a
row, then the picture gets a wall clock and the reason is said); an AudioContext whose clock stands
still for 2 s although it says it runs (the device handed the speakers to something else) gets the
wall clock without the three restarts, since a frozen master clock would freeze the picture too; a context found suspended
is resumed. Two things that could cause exactly that silent picture are also fixed: the sink's
`pause()` / `resume()` now keep the last wish and apply it until the context agrees (a resume issued
while a suspend was still in flight used to see *running*, do nothing, and leave the context
suspended for good), and a live stream whose timestamps fall more than 3 s behind the clock (a
backward jump at an ad break the recorder stitched, or a device decoding slower than the clock
runs) is followed by re-basing the clock, where before every late frame and every late chunk of
sound was dropped forever. A context that resumes after the 400 ms the start waited (a slow
device, not the autoplay policy) hands the clock over then, not at the next tap. Each restart and
each switch to the wall clock is one line in the player's toast (`FeedPlayerEvents.onNotice`, the
renderer's warnings and errors) and in the console; `streamAnywhereLiveTv.stats()` in the console
gives the renderer's counters (audio chunks scheduled / dropped, context state, restarts).

**Browser** (`client/src/livetv/livetv.ts`): search, a provider dropdown (shown with two or more),
an **All / Favorites** switch (the favorites count on it; the group chips follow the choice), group
chips with counts (scrollable; a channel in several groups counts in each), tiles with logo
(initials when none), number, DRM mark, star, groups · provider, and what is on now; the grid
renders 120 tiles at a time (*Show more*, and as the page scrolls), with now / next asked for the
tiles on screen only. The **All** view is ranked: channels with a working logo first, then those
without one (or whose logo failed to load in this browser before), then those that **did not play
last time** (dimmed; the server notes every tune's outcome) – Favorites keep the provider's order.
**Hidden channels** (the eye button in the player, **H**, or *Hide channel* in the error message)
leave every view and search on every device; Settings lists them with *Show* / *Show all again*.
Hiding removes the channel from the favorites and vice versa. *Continue watching* offers the last
channel. Settings opens by itself on a first visit without providers.

Not done: Xtream VOD / series (live channels only), catch-up / timeshift, DASH playback (dash.js
would add it), recording.

## Kids mode (parental controls, YouTube only)

Built 2026-12-07. Two pages: **`kids.html`**, the screen a child uses on a TV or an iPad, and
**`parent.html`**, the Parental controls, opened from the home screen's **Kids** icon. YouTube is
the only source. The server decides what a child may see; the kids page only shows what it is given.

**What was tried, and where.** On the PC, in a desktop browser, against a test server with its own
passwords: approving a channel, its row on the kids screen, playback (720p with sound), seeking,
the remote's keys sent from a keyboard, the AI check of one video and of a search word's results
with the real Gemini key, the jump over the marked parts, the kids sign-in and what a kids device
is refused; the YouTube Kids switch (its four rows, the child's search, playing what it found).
**Not tried: a real Samsung TV, an iPad, the VM** (the VM has no `GEMINI_API_KEY` yet).

### Signing a device in as a child

Set a kids password on the Parental controls page. On the child's device open the site and type
that password instead of your own: the device lands on `kids.html` and stays there (see
[Site password](#site-password)). "Parents" on the kids screen asks for your password. Without a
site password (`APP_PASSWORD_HASH=off`) there is no kids sign-in: every device is a parent's.

### What decides whether a video is shown

In this order, cheapest first (`decide()` in `server/src/kids.ts`); the first rule that applies wins:

| # | Rule | Costs |
|---|---|---|
| 1 | The parent approved or blocked this one video | nothing |
| 2 | Its channel is blocked; or a blocked word is in its title, description, tags or channel name (whole words, any case); or it is longer than the longest video allowed | nothing |
| 3 | Its channel is approved (the whitelist): shown without a check. If a parent had the AI check that very video and it found something, that finding stands | nothing |
| 4 | "Everything that is in YouTube Kids" is switched on and YouTube Kids named this video (on its home screen or in a search): shown without a check, in "Approved channels only" too. A finding of the AI on that very video stands, as in rule 3 | nothing |
| 5 | "Approved channels only" is chosen: everything else is hidden | nothing |
| 6 | The AI has already judged it under the current list of things to check | nothing (kept in `kids.json`) |
| 7 | Its channel earned trust: its last 10 checked videos were all fine. Then only 1 in 5 of its videos is checked (which ones is fixed by the video id). One flagged video ends the trust | nothing for 4 in 5 |
| 8 | Otherwise it waits for the AI and is hidden until it has a verdict | one AI check |

A video that cannot be checked (the AI is not set up, Google's limit is reached, three failed tries)
stays hidden: the design fails closed. `POST /api/kids/play` runs the same decision again at the
moment of playing, and answers only for videos the server itself listed or a parent approved.

### Everything that is in YouTube Kids (`server/src/youtubeKids.ts`)

A switch on the Parental controls page, off by default (built 2026-12-07). With it on, a child may
watch whatever YouTube Kids itself offers, with no AI check and no waiting:

- **Rows.** YouTube Kids' home screen becomes rows on the kids screen: Shows, Music, Learning,
  Explore (about 35 videos each, a different pick each time the list is read).
- **Search.** When "The child may search" is on too, the child's search is sent to YouTube Kids'
  own search instead of YouTube's; its results (about 20) are shown at once.
- **Age.** The child's age picks YouTube Kids' age group: 4 and under (Preschool), 5 to 8
  (Younger), 9 to 12 (Older); no age given means Younger. The groups give different results.
- **What still applies:** the parent's block of one video, blocked channels, blocked words and the
  longest video (rules 1 and 2). The AI is not asked for these videos.

How it works: YouTube Kids' web page talks to `POST https://www.youtubekids.com/youtubei/v1/search`
and `/browse` as the client `WEB_KIDS` (client name 76), as a guest, with the age group and
`kidsNoSearchMode` off in `context.client.kidsAppInfo`. The server asks the same (no browser, no
sign-in, under 1 s). Home is `browseId: FEkids_home`; the first answer holds the first category,
the others are asked for through each anchor's own `browseEndpoint`.

**"In YouTube Kids" means "YouTube Kids named it to this server".** YouTube Kids' player endpoint
refuses every video for the server ("The page needs to be reloaded"), so one video cannot be asked
about. The server keeps the ids it was given (`catalog` in `kids.json`, up to 8000, forgotten after
60 days); a video YouTube Kids never named stays under the other rules.

**What this switch gives up.** YouTube Kids' choice is made by YouTube's machines, and it is known
to let things through. With the switch on, the list of things the child should not see is not
applied to these videos. Blocked words and blocked channels are.

**Playing.** Most YouTube Kids videos are marked "made for kids", which is the slow route of the
YouTube lookup (see [Videos marked "made for kids"](#youtube-guest-mode)): 7 to 12 s on the VM, one
at a time. On the development PC (no Deno) they do not play at all; the videos of YouTube Kids
that are not marked that way played there at 720p within 0.2 s. When a video cannot be played, the
kids screen says "This video cannot be played right now" and the reason goes to the server's log.

### The AI check (`server/src/kidsScreen.ts`, `kidsGemini.ts`)

Google Gemini on the free tier, the same setup as FitnessPro: `GEMINI_API_KEY` in the environment
(the git-ignored `.env`), models tried in order `gemini-3.5-flash`, `gemini-3.1-flash-lite`,
`gemini-3.8-flash` (`GEMINI_MODELS` replaces the list), JSON answers by schema, temperature 0.
On the Google VM the key comes from the instance metadata key `gemini-api-key` (*Edit → Metadata*,
then Reset), or from a `GEMINI_API_KEY=` line added by hand to `/etc/streamanywhere.env`;
`deploy/gcp/setup-vm.sh` keeps either across redeploys. The key is never in the repository.

- **Captions first.** The server reads the video's captions (the player answer's caption track,
  `fmt=json3`) and sends the timed lines of up to 6 videos in one request, with the parent's
  sentences ("Things my child should not see"), the child's age and, if switched on, a baseline
  (sexual content, graphic violence, drugs, heavy swearing). The answer per video: allow, block,
  or allow with parts to skip (start and end in seconds, and why).
- **Watching, when captions are not enough.** A video without usable captions is given to Gemini
  as its YouTube address, one per request; Gemini then looks at the picture and the sound. This is
  the case for every video YouTube marks "made for kids" (they come without captions for the
  server), and for music. Google's free tier allows 8 hours of video a day; `KIDS_VIDEO_MINUTES`
  (default 420) is where the server stops for the day.
- **Skips** are widened by 1.5 s on each side and joined when they touch. A video with more than
  40 % skipped is blocked instead.
- **Limits.** A 429 from Google pauses the queue for the time Google names, or until midnight
  Pacific for a daily limit; the Parental controls page says so.
- Changing the list of things to check (or the age, or the baseline) makes every earlier AI verdict
  stale: videos are checked again when they come up.

Measured on the PC (2026-12-07): a captions request took 10 to 20 s (one video, or three
together); watching a 2 to 4 minute video took 8 to 22 s, once 80 s when the first model did not
answer and the next one took over. With videos over 6 minutes left out, the 10 remaining results
of one search word were settled in about 3 minutes: 8 requests, 14 minutes of video watched.

**The AI is not a guarantee.** In a probe it allowed a music video against the rule "people
dancing in a bar". It reads and watches well, and it also misses things. The whitelist and the
blocked words are the reliable part; "Approved channels only" uses nothing else.

### The kids screen (`client/kids.html`, `client/src/kids/`)

Rows of large tiles: "For you" (a mix), "Watch again", one row per approved channel, one per search
word, YouTube Kids' categories when that switch is on, "Picked for you" (single videos a parent
approved). Everything works with a remote's arrows,
OK and Back (Samsung's key codes for Back, Play, Pause, Rewind and Forward are handled), with touch
and with a mouse. At the end of a video the next one of its row plays. Search appears only when the
parent allows it, and shows only allowed videos.

**The player's controls** are laid out like Apple TV's player (2026-12-07): a round Back button at
the top left; skip back 10 s, play / pause and skip forward 10 s as round frosted-glass buttons
with pictures in the middle; at the bottom the title and the channel over a thin white time line,
the time gone on its left and the time left on its right, and above its right end "Block channel"
and "Next". The three groups are what a remote's Up and Down move between, Left and Right move
inside one. With a remote or a keyboard the focused button is white, larger and lifted (`body.keys`,
set by a key press and taken away by a tap or a click, so a finger does not leave a button white).
With the controls away, Left and Right skip 10 s and OK pauses. The parts to skip are dark on the
time line and "Skipped a part" shows when one is jumped.

**Block channel** (on the kids screen itself): asks once more ("Block NASA?", Cancel has the
focus), then `POST /api/kids/block-channel` puts the channel of the playing video on the blocked
list. Its videos leave the rows at once. A kids device may do this without the parent's password
because it can only take videos away; the Parental controls show such a channel as "blocked on the
kids screen", and only a parent can bring it back.

**Every wait shows.** A ring over the video while it is fetched or has run out of what it loaded,
a spinner on a pressed button (Go, Block), and one line that says what is being waited for and for
how many seconds: at the bottom of the rows, under the ring in the player.

The page's script is written in old syntax (no `?.`, no `??`) and its CSS avoids newer features,
because TV browsers are old. It still needs a browser with JavaScript modules and Media Source
Extensions: Samsung TVs from about 2019 on (Tizen 5.0). A 2017 or 2018 model will show an empty page.

### The Parental controls (`client/parent.html`, `client/src/parent/`)

Five sections, one on screen at a time (rebuilt 2026-12-07; before that everything was one long
page). On a phone they are a bar at the bottom, inside the safe area; from 900 px on (a desktop,
an iPad on its side, the car) a column on the left. The section, and the list shown inside
Channels and Videos, is in the address (`#rules`, `#videos/failed`): Back moves between sections
and a reload stays where it was.

| Section | What is there |
|---|---|
| **Overview** | "At a glance": one line each for what is shown, the channels, the videos and what was watched, each leading to its section (the Videos line goes to "Could not be checked" while there are any). The kids password. The AI's state (requests and minutes of video today, what is waiting, a pause and its reason) |
| **Rules** | What is shown (approved channels only, or plus screened videos), the child's age, the longest video; switches (everything in YouTube Kids, search, the baseline, earned trust); the things the child should not see; blocked words; search words |
| **Channels** | Add a channel (typed as `@name`, a channel's address, or the address of one of its videos) to approve or block; then one list at a time: Approved, Blocked (a block made on the kids screen says so), Checked by the AI (each channel's record) |
| **Videos** | One video to approve, block or have checked now; then one list at a time: Blocked or shortened (with the reason and the parts), Approved by you, Could not be checked, Waiting for the AI |
| **Watched** | What was played, for how long, how often |

A video's row has "Approve", "Block" ("Undo" when the decision is the parent's own) and "More",
which opens a sheet with everything that can be done with the video and its channel, each with a
line that says what it means, and "Open on YouTube". The row names the list its channel is on
("Channel approved" / "Channel blocked"); the sheet offers only what can still be done ("Remove
the approval of ...", "Unblock ...").

**A video a parent approved is not a blocked video.** The server's review list
(`kidsReview()`) holds every decision a parent made, approvals included, because the kids screen's
"Picked for you" row is read from it. Until 2026-12-07 the page showed that whole list under
"Blocked and shortened videos", so approving a video made it appear there. The page now splits
the list: blocked or with parts skipped on one side, approved by the parent on the other.

A pressed button (or switch) turns into a spinner and cannot be pressed twice until the server has
answered; the line above the bar names the wait, then says what was saved, read from the saved
state ("NASA is approved: its videos are shown without a check"). A red dot sits on "Videos" while
some could not be checked. A channel taken from a video is saved at once (the video proves it
exists); only a channel typed by hand is read from YouTube first, which takes yt-dlp several
seconds.

For a phone: text fields are 16 px (iOS does not zoom into them), buttons are at least 40 px tall
and a video's three buttons share the row's width, a field and its buttons stack below 620 px,
the lists inside a section are pills that scroll sideways. Tried in a desktop browser at 375 x 812
and at 1280 x 800; not on a real iPhone.

### Server pieces

`server/src/kids.ts` (rules, verdicts, history, the kids password: one JSON file, `kids.json`
beside the other data, `KIDS_FILE` overrides the path), `kidsScreen.ts` (captions, the queue, the
prompts), `kidsGemini.ts` (the Gemini calls, the daily counts), `youtubeKids.ts` (YouTube Kids'
home screen and search), `kidsRoutes.ts` (the lists and the
routes `/api/kids/…` and `/api/parent/kids…`), `shared/kids.ts` (types). Checks: section 2k of
`npm test` (offline).

Not built: time limits and bedtimes, more than one child profile, the Library or other apps in
kids mode, a packaged Samsung (Tizen) app (the TV's browser is used), YouTube's own age labels as
a rule.

## YouTube (guest mode)

Measured 2026-10-12 (dev machine and the GCP VM; the VM's IP is not bot-checked for guests):

- **Explore** = the Shorts tab of a hashtag page (`youtube.com/hashtag/<tag>/shorts`, 30 vertical
  videos in under 3 s); the chips are hashtags and "All" rotates through them. YouTube's Trending
  page no longer exists (it redirects home).
- **Search** = YouTube's own web API (`youtubei/v1/search`, the call youtube.com's search page
  makes) straight from the server: under a second a page of 20, no Python or browser involved
  ([`server/src/youtubeSearch.ts`](server/src/youtubeSearch.ts)). When that fails (an error, or a
  layout the parser no longer reads) the same search goes to `yt-dlp "ytsearchN:…"` (3–4 s a page
  of 20) and `/api/health` → `youtubeSearch` counts it (`fallback`, `lastFallback`).
  `YOUTUBE_SEARCH=ytdlp` sends every search to yt-dlp. Channels (`@handle/videos`) back the
  Profile button (`@handle/shorts` when that tab is empty); both listings are yt-dlp's. All of
  this is guest access; the sign-in and the personal feed are in *YouTube sign-in* below.
- **Playback**: YouTube gives guests no muxed format (the 360p one needs a PO token and answers
  403), so each video is resolved (cached an hour) to H.264 picture-only files plus an AAC sound
  file. The rule for the picture is "every `avc1` format without sound, plain https, at most
  720p", highest first (in practice itags 160/133/134/135/136/298), and the feed plays the first;
  a lookup that finds no H.264 picture goes to yt-dlp. The sound is itag 140 when there is one
  (original language, 128 kbps). Both are fragmented MP4 and both always go through the proxy: `googlevideo.com` URLs are
  bound to the server's IP and carry no CORS header. The WebCodecs renderer runs a second demuxer
  for the sound file and syncs the picture to its audio clock (`LoadSource.audioUrl`).
- **Video lookup** = YouTube's player API (`youtubei/v1/player`) straight from the server
  ([`server/src/youtubePlayer.ts`](server/src/youtubePlayer.ts)): the one request yt-dlp's
  JS-less client (`visionos`) sends, 0.15–0.3 s and 16–32 KB per video (measured 2026-11-22),
  plus YouTube's oEmbed endpoint for the channel's @handle. `yt-dlp -j` did the same in 2 s on a
  PC but 7–25 s on the e2-micro (it also downloads and parses the 1 MB watch page and an HLS
  manifest), and lookups that ran past the viewer's 30 s were the "yt-dlp timed out after 30 s"
  on regular videos. The request needs a visitor id (without one YouTube answers "Sign in to
  confirm you're not a bot"): the id that refusal hands back is accepted, kept, and replaced when
  it wears out. The client definition is the one the installed yt-dlp reports, so the daily yt-dlp
  upgrade renews it. Any failure (a refusal, an unplayable answer, a layout the parser does not
  read, no answer within 8 s) sends the video to yt-dlp as before, and `/api/health` →
  `youtubePlayer` counts it (`fallback`, `lastFallback`); after a refusal no visitor id lifts, the
  direct lookup rests 10 minutes. `YOUTUBE_PLAYER=ytdlp` sends every video to yt-dlp. A viewer
  waits 60 s for a video; a lookup slower than that goes on (up to 120 s from the moment its
  yt-dlp run starts) and its answer is kept. The server then answers 504 "still running" and the
  feed asks once more by itself, so the video plays without being opened again.
- **The slow lane** (2026-11-23). yt-dlp lookups run **one at a time** (`YOUTUBE_SLOW_LOOKUPS`
  gives a bigger server more lanes), the video on screen before the ones the feed asks for ahead
  of time (`ahead` on `/api/resolve`; asked again when it comes into view, a video moves up).
  Before that, a kids' feed ran two 10 s lookups side by side in 42 s each while the video in view
  waited behind them, past the viewer's 60 s ("HTTP 504"). A headless browser nothing is using is
  closed when a slow lookup starts, and the home screen's top-ups wait for slow lookups.
- **Videos marked "made for kids"** (Blippi and the like) take the slow route. YouTube answers
  "This video is not available" to the only client that works without the player's JavaScript
  (measured 2026-11-22: `visionos` and `android_vr` refuse, `android` / `ios` answer with SABR
  streams only, the TV clients hand out signed URLs). With **Deno** on the server (yt-dlp wants
  2.3 or newer; Node 20 does not count) and the `yt-dlp-ejs` package (`pip install
  "yt-dlp[default]"`), yt-dlp runs YouTube's player script and picks its own client (`tv_samsung`
  in its debug log, 2026-11-22; the code names none): the direct lookup's "unplayable" answer sends
  the video there with `player_client=default,-<the client that refused>` (`-visionos` unless the
  installed yt-dlp reports another), so that client is not asked again. The lookup takes about 5 s on a PC and 5-25 s
  on the e2-micro (7 s of it Deno when the machine is quiet; a minute or more while a headless
  Chromium runs). **The ad wait**: the TV client is shown an ad before the video, and YouTube's
  file server answers 403 for every byte range of the video's files until that ad's time is
  over - "30s ad": the files opened 21 s after a 7 s lookup; "23s ad skippable after 5s": open at
  once (measured 2026-11-22 on the PC and the VM; yt-dlp's debug log names the ad). The same
  address opens by itself, and a new lookup would start the clock again, so the server asks the
  first file for two bytes until it answers (every 2.5 s, 75 s at most, inside the lookup's 120 s)
  before it hands the video out, and the status line says what the wait is. A made-for-kids video
  therefore opens in 10-40 s the first time (then from the kept answer, for an hour); the feed
  looks the next videos up ahead while the one in view plays (the neighbours, and the two after
  them), in the slow lane behind the video in view. The same route is the second way for every video should
  YouTube close the JS-less client. `/api/health` → `ytdlpDaemon.jsRuntime` names the Deno in
  use (missing = none, and those videos answer "not available"). The VM gets Deno and the
  package from `deploy/gcp/setup-vm.sh` (step 2c).
- **Proxy chunking**: googlevideo throttles an open-ended request to ~50 KB/s but serves a bounded
  Range at full speed (10 MB in 0.3 s), so `chunked` media records are relayed in 4 MB chunks
  (each tried once more after a 403 / 5xx or a failed connection).
- **Channel pictures** (2026-11-23, [`server/src/youtubeAvatar.ts`](server/src/youtubeAvatar.ts)):
  no YouTube listing carries the channel's picture (search results do), so the server asks for
  it with one small request per channel (`youtubei/v1/browse` with a `fields=` mask, about half
  a kilobyte) and keeps it 30 days on disk; one older than a day is looked up again behind the
  answer. Feed, search and channel answers carry the pictures the server has, and the page keeps
  them 30 days and fetches those of the next four videos ahead.
- **Seeking in fragmented files**: mp4box only knows the fragments it has parsed, so a seek beyond
  the downloaded part uses the `sidx` index (`demuxer.ts`: fragment byte offset → restart the fetch
  there, point mp4box's parser at it, and let the fragment's `tfdt` set the time).
- Needs `yt-dlp` on the server (`YTDLP_PATH`, auto-detected on PATH / pip user installs; the GCP
  script installs it in a venv and upgrades it on every deploy). The server keeps `YTDLP_DAEMONS`
  (2) Python processes with `yt_dlp` imported (`server/scripts/ytdlp-daemon.py`) and sends them
  extraction requests as JSON lines: importing yt_dlp costs ~11 s of CPU on the free e2-micro
  (measured 2026-10-12), which made every CLI call 25–120 s there; warm, a listing or a resolve
  takes the extraction time only. `YTDLP_PYTHON` names the interpreter; `YTDLP_DAEMON=0` forces the
  CLI. The `<video>` fallback renderer cannot play two files and stays silent for YouTube; the
  download button saves the picture only.

### YouTube sign-in (For You)

Two kinds of sign-in; either one makes the server "signed in". Profile → the panel offers:

- **Sign in with a code** (the main button, built 2026-11-20): Google's sign-in for TVs. The server
  asks Google for a code and the panel shows it with a QR code; scan it with a phone (Google opens
  on "does this code match?") or open `google.com/device` on any device and type it, choose the
  YouTube account, press Allow. The page updates by itself; a code is good for 30 minutes. Nothing
  is exported from a browser and it works on the VM. **For You** is then the account's home feed
  from YouTube's TV API (`youtubei/v1/browse`, plain HTTPS, about 0.4 s a request - see
  `server/src/youtubeTv.ts` for the measured shapes). The sign-in lives in
  `~/.streamanywhere/youtube-oauth.json` (`YOUTUBE_OAUTH_FILE`; treat like a password), renews
  itself, and **Sign out** deletes it and withdraws it at Google. The Google account lists it under
  "Third-party apps & services" as YouTube on TV. Limit: yt-dlp cannot use this sign-in (it dropped
  it in 2024), so a video YouTube refuses to a guest (age gate) still needs the cookies below.
- **Use browser cookies instead**: the cookies of a browser that is signed in - the way yt-dlp
  documents (Google refuses sign-ins from automated browsers, and the VM has no display for a
  Google window):

- **Paste / choose cookies.txt**: on a computer, sign in at youtube.com in a *private window*,
  export the cookies with a cookie-export extension ("Get cookies.txt LOCALLY" for Chrome/Edge,
  "cookies.txt" for Firefox) while on youtube.com, close the private window (an open tab would
  rotate the cookies behind the server's back), then paste the text or pick the file. A JSON
  export of a cookie-editor extension and a copied `Cookie:` header are accepted too.
- **Open sign-in window on server** (a desktop running the server, not the VM): a visible
  Chrome/Edge with its own profile opens Google's sign-in; once youtube.com holds the account
  cookies they are exported to the same file and the window closes.

The server keeps only youtube.com / google.com cookies, checks them at once with YouTube's own
account menu (`youtubei/v1/account/account_menu` with the site's `SAPISIDHASH` authorisation) and
shows the account name, handle and avatar. The file (`YOUTUBE_COOKIES_FILE`) *is* the sign-in:
yt-dlp reads it for the feed and writes rotated cookies back, a saved file is re-checked at start,
and **Sign out** deletes it. With cookies alone, **For You** is yt-dlp's listing of
`youtube.com/feed/recommended` (the account's home feed; a signed-out visitor gets an empty list,
which triggers the account check). **When both kinds are saved the code sign-in is the one the
feed uses** (the TV API's home feed); the cookies take over only if Google drops the code sign-in.
Playback stays the guest two-file path either way; the cookies are used for a video only when
yt-dlp's guest lookup is refused (age gate, private video, bot check), and the direct lookup never
sends them. `/api/session/log?platform=youtube` shows the steps.

## Instagram

Same idea as the other two platforms, but Instagram **requires a sign-in**: the feed page opens the
sign-in panel instead of a feed, and the server answers every Instagram request with 401 until the
saved cookies check out.

**Instagram is contacted only while Instagram is open.** Everything the server does there is a
headless browser acting as your account from the server's address, which is exactly what
Instagram's abuse checks look for, so nothing starts it on its own: the home screen's badge reports
what the server knows from its files (a saved sign-in, the account Instagram last confirmed for it),
and the home screen's warm-ups and prefetches hand out at most what is already in stock - no
sign-in check, no top-up, no browser start. The check of a saved sign-in runs when the feed or the
Profile panel of Instagram is opened; fills go on for a short while after the last request of a
viewer, as for every stock, and then stop. (Until 2026-12-06 the home screen queued a sign-in check
after every server start. The VM's journal for twelve days: six such checks, two of them reaching
the account settings page, against one real visit of the app - then Instagram ended the session and
asked the account for a new password.)

Why there is no guest mode, measured 2026-10-13 from the dev machine:

- **Every Instagram API refuses guests** (`/api/v1/...`, `web_profile_info`, tags, search, clips all
  answer 401 `require_login`, also when called from inside a real instagram.com page) and yt-dlp's
  Instagram extractors are marked broken. The Explore page, `/reels/` and hashtag pages redirect to
  the login page. What a guest *can* see: a public profile page (`/<handle>/reels/` renders its 12
  latest Reels, no paging) and the **embed page of any post** (`/p/<code>/embed/captioned/`).
- **Reels tab** is a rotation over big public accounts (Instagram has no global feed to list): each chip is a list of
  accounts (`INSTAGRAM_CATEGORIES` in `shared/types.ts`, all verified to list 8+ Reels to a guest),
  "All" alternates between the categories, and the Reels of the next few accounts are interleaved so
  the stream never shows a dozen from one account in a row.
- **Playback** is the easy part: the embed page, fetched from inside an instagram.com page (a plain
  HTTPS client gets a generic shell), carries the post's JSON with a **progressive, muxed H.264 + AAC
  MP4** (`video_url`: moov first, Range, `Access-Control-Allow-Origin: *`), caption, counts, owner and
  cover. About 0.9 s each, 8 in parallel inside one page. The viewer fetches the CDN URL itself
  (`directUrl`) and falls back to the proxy (`*.cdninstagram.com` is on the allowlist).
- **Profile pages are rate limited per IP**: about 100 profile loads in 4 minutes made every profile
  redirect to `/accounts/login` for over 30 minutes (a fresh browser profile did not help), while embed
  pages kept working. So the server keeps a **catalog** (`INSTAGRAM_CATALOG_FILE`): one listing per
  account every 6 hours, at most 40 profile loads an hour, 3 s between loads, a back-off of 10 min
  (doubling to 1 h) after a redirect, and stale listings are served rather than an error. While
  profiles are blocked, only accounts already in the catalog feed the stream. Every profile
  load is made with the signed-in session, and the budget, the 3 s gap and the back-off apply all
  the same (the code has no separate rule for a signed-in load). While someone uses the Reels tab,
  one stale listing is renewed in the background every 45 s, until 3 minutes after the last request. `/api/stats` shows `instagram.blockedForSec` and the catalog size.
- **Search**: the account search (`/web/search/topsearch/`) finds accounts; an `@handle` (or profile
  link) opens the account and its Reels, a pasted post/reel link plays it. **Profile** = the
  account's Reels (a signed-in account keeps paging on scroll; a guest would get 12).
- **Follow** (like TikTok's): the "+" on a video's avatar and the Follow / Following button of the
  account panel. TikTok's requests must be signed by its page, so there the server clicks the
  profile's button; Instagram's web app has plain calls for it, sent from inside the instagram.com
  page with the session's cookies and CSRF token: `GET /api/v1/friendships/show/<id>/` (is it
  followed), `POST /api/v1/friendships/create/<id>/` and `…/destroy/<id>/` (a private account gets a
  follow request: "Requested"). The account id comes from the embed pages (each video names its
  owner). Who is followed is remembered (`INSTAGRAM_FOLLOWS_FILE`, deleted at sign-out) and written
  over the videos on their way out, since they were read long before they are shown; the Reels
  feed's own data says it for the authors of For You. Instagram's refusals are passed on as they
  are: its action block after many follows in a short time, a checkpoint, the address being
  limited. Measured 2026-11-22 only as a guest (those calls want a login, a made-up call next to
  them answers 404); with a session it is the web app's documented behaviour, and
  `/api/session/log?platform=instagram` shows what Instagram answered at each step.
- All of it runs in **one headless Chrome/Edge page** (`src/instagram.ts`, its own profile), one job at
  a time, closed after 5 idle minutes (the 1 GB VM needs the memory); no yt-dlp involved.

### Instagram sign-in

Instagram has no QR code and no approval code for the web (checked again 2026-12-06: its web
sign-in is the username and password form; only its TV apps are approved from a phone), so the
sign-in is always **a browser's cookies in a file** - and there are three ways to get them:

- **"Sign in here"** (the panel's main button, built 2026-12-06): the server opens Instagram's own
  sign-in page in a headless browser of its own and the app shows it **live** - a picture of the
  page (480 x 780, taken when the panel asks, every 2 s) on which taps land where they were made
  (`POST /api/session/input {platform:'instagram', type:'click', x, y}`), and a typing box above
  it whose text goes into the field that has the focus on the page (`type`, plus `key`, `clear`,
  `scroll`). The box names that field ("Typing into: Password") and hides what is typed for a
  password field. The person signs in there themself: username, password, and whatever Instagram
  asks next (a security code, "was this you", a puzzle). **Nothing is scripted** - the server
  never fills a field or presses a button on its own - and what is typed is passed to the page and
  neither kept nor logged. As soon as instagram.com holds a `sessionid` (and a checkpoint page, if
  any, has been answered) the page's cookies go to the file, the session is taken out of the
  sign-in browser's own profile and that browser closes; the account is named from the page that
  followed the sign-in, else by its id until the Reels page names it. No second browser asks
  Instagram about the new session. The page closes by itself after 10 minutes without input.
  Needs no computer and no cookie export, and the session is made by the browser identity and the
  address that go on using it. Instagram may still treat a sign-in from a datacenter address as
  unusual and ask for a confirmation - that is answered on the same picture. Verified 2026-12-06
  on the dev machine against Instagram's real sign-in page up to the form (open, tap, type, clear,
  scroll, cancel) and, with a planted cookie, from "the page holds a session" to "signed in";
  **no real account has signed in this way yet**, and it has not run on the VM.
- **the cookies of a browser that is signed in** (behind "Use browser cookies instead": paste /
  choose `cookies.txt`; a `sessionid` must be among them);
- **a sign-in window** on the machine running the server (a desktop, not the VM).

The server keeps only
instagram.com cookies in `INSTAGRAM_COOKIES_FILE`, next to them the **identity of the browser they came
from** (`…cookies.meta.json`: the paste request's own `User-Agent`, or the sign-in page's / window's) - Instagram
ties a web session to the browser that made it and answers `useragent mismatch` otherwise - and its
headless browser presents that identity (with matching client hints for Chrome/Edge). Paste from the
browser you exported with, and export the whole file: a thin export (no `mid`, `ig_did`, `datr`) is
accepted with a warning.

The cookies are loaded into the headless browser and **checked at once**, in three steps (the
routine check of a saved sign-in after a server start takes steps 1 and 3 only: the account settings
page is opened for a check somebody asked for - pasted cookies, "Check again" - or after a feed was
sent to the login page), because
Instagram refuses its account API from a datacenter address (2026-10-13: the GCP VM got **429 at
once** for `/api/v1/accounts/current_user/`, while the dev machine got a plain 401 for bad cookies):

1. the account API - `/api/v1/accounts/edit/web_form_data/`, asked from inside the page
   (`current_user` answers with the web app's HTML since 2026-10, in a real signed-in Chrome too) -
   200 names the account (the form's data without a `username` in it, seen 2026-12-04, is a sign-in
   too: the account is then named from the last confirmation); `login_required` (401/403) = bad
   cookies, refused (verified);
   a 429, or its throttle text ("Please wait a few minutes…", which can come with `require_login: true`
   for good cookies too) says nothing about the cookies;
2. the settings page `/accounts/edit/` - only a signed-in account stays on it (and the page names the
   account); a redirect to the login page = signed out, unless it carries Instagram's rate-limit flag
   (`is_from_rle`), a bare 429 for the page = the address is limited, `/challenge/` = the account must
   confirm "it was me" in your own browser first (403 to the client);
3. when neither could say, cookies with the **shape of a session** (`sessionid` = `<account id>:<token>…`
   agreeing with `ds_user_id`) are **kept as a provisional sign-in** (`Signed in as @user<id>`, "not yet
   confirmed"), because every tool that reads Instagram (yt-dlp, gallery-dl, instaloader) does the same:
   it trusts the sessionid and learns from a login redirect later. The first **For You** fill settles
   it: a served Reels page confirms the sign-in (and names the account), a login redirect without the
   rate-limit flag triggers one more full check and a conclusive "signed out" deletes the cookies.
   A saved sign-in Instagram will not check is tried again every 10 minutes, six times at most, never
   faster (quick retries lengthen Instagram's throttle), and a confirmed one is checked again every
   30 minutes; the feed does not ask for a verdict again within those 10 minutes either, a refused
   Reels page (429, rate-limit redirect) pauses loads of that page for 10 minutes (profile pages have
   their own back-off, above), and the feed page waits 2 minutes after a 429 instead of retrying
   every few seconds. Only Instagram's own throttle leaves pasted cookies unjudged (and
   provisional, when they have the shape of a session): a check that failed for another reason
   (the browser did not start, a timeout) refuses the paste with 502, to be tried again.
   Between tries the sign-in panel shows the reason (a checkpoint, the wrong browser identity, cookies
   that are no session) and the cookies form, so a fresh export can be pasted. Instagram also **deletes a `sessionid` it rejects**
   (verified with bad cookies): that counts as "signed out" whatever the pages said, and a login
   redirect that leaves the cookie in place while the address is limited is no verdict (provisional).

**For You** is the account's Reels page (`/reels/`), paged with the keyboard (ArrowDown). Only post
*codes* are taken from it, from three places: the page's own first JSON
(`xdt_api__v1__clips__home__connection_v2`), the GraphQL answers captured while paging, and the
address the viewer moves to (`/reels/<code>/`); codes the data marks as ads are left out. The
playable file always comes from the embed page. It has run on the VM with a real account
(2026-10-20: fills from the Reels page; a later fix made the page wait until it has really left
before the embed lookups run);
`/api/session/log?platform=instagram` shows what Instagram answered at each step (the first words of
each refused answer's body included) and `/api/stats` → `instagram.lastAccountCheck` the last verdict.
If the VM's address is on Instagram's datacenter list, no cookie fixes it: the pages themselves come
back 429 or go to the login page; only another egress address (a residential proxy) would. Automation
on a real account can make Instagram ask for a checkpoint: the server is deliberately slow and sparse,
but keep that in mind.

## Facebook

Built 2026-10-15. Facebook is the easy one: no browser on the server, no yt-dlp, everything is read
from facebook.com's own pages over plain HTTPS (`server/src/facebook.ts`). Measured from the dev machine:

- **A Page's Reels tab is public.** `facebook.com/<page>/reels/` answers a signed-out visitor with the
  Page's latest 10 reels inside the page's JSON (`<script type="application/json">` blobs, Facebook's
  Relay store): id, `browser_native_hd_url` (720p progressive H.264 + AAC) and `browser_native_sd_url`,
  size, length, cover, caption, creation time, a rounded play count ("230K"), the comment count, the
  owner's name / link / picture and the audio title. The HTML is big (2 MB compressed, 16 MB
  decompressed - it embeds the reels' DASH manifests), so one listing is kept per Page for 4 hours
  (`FACEBOOK_CATALOG_FILE`) and re-listed in the background while someone watches. Paging past the 10
  would need a GraphQL doc id, so the **Reels** tab is a rotation over many public Pages
  (`FACEBOOK_CATEGORIES` in `shared/types.ts`, each verified to list 10 reels to a guest), interleaved
  so the stream never shows ten from one Page in a row.
- **A single reel is public too**: `facebook.com/reel/<id>` carries the same records (plus the next
  few reels of the viewer), so a pasted link resolves without a sign-in. `watch/?v=`, `/<page>/videos/…/<id>`,
  `fb.watch` and share links are followed to the reel.
- **Playback**: the CDN (`*.fbcdn.net`) sends `Access-Control-Allow-Origin: *` and honours Range, so the
  viewer fetches the MP4 itself; the proxy is the fallback. URLs expire (`oe=`, about a day); a reel is
  not served within 30 minutes of that and its Page is re-listed.
- **The Reels feed needs a sign-in**: `/reel/` and `/reels/` send a guest to the login page, as does
  search. Signed in, `facebook.com/reel/` is a 2 MB shell **without a single reel in it** (measured
  2026-10-27 from a residential browser and from the VM alike): the page asks for its feed with the
  `FBUnifiedVideoContainerQuery` GraphQL query once it runs. **For You** does the same: it loads the
  shell once for its two request tokens (`fb_dtsg`, `lsd`; kept 20 minutes) and then POSTs the query
  to `/api/graphql/` with the saved cookies and the query's document id (`FACEBOOK_FEED_DOC_ID`
  overrides the captured one when Facebook rolls it over). The answer is Relay's streamed form (one
  JSON document per line: the first unit, then streamed units and deferred fragments at their paths),
  grafted back together and read unit by unit; ads are skipped; each unit has HD and SD progressive
  MP4s. The feed's cursor is kept between fills, so a session walks on through the feed. **Search**
  is a Page name (@page / link) that opens the Page, or a reel link that plays.
- From the VM's address (datacenter), Facebook serves the Page Reels tabs to a guest (10 reels per
  Page, 10-19 MB each) and the feed query to the signed-in account. A guest request that is sent to
  the login page is retried with the saved sign-in when there is one, and guest Page loads pause for
  10 minutes (doubling, 1 h at most) after such a refusal or a 429; the pause does not hold while
  a sign-in is saved. Rate limits were not measured; Page loads are paced 2 s
  apart, 60 an hour.

### Facebook sign-in (For You)

Like YouTube and Instagram: **the cookies of a browser that is signed in** (paste / choose
`cookies.txt`, or a sign-in window on the machine running the server); `c_user` and `xs` must be among
them. The server keeps only facebook.com cookies in `FACEBOOK_COOKIES_FILE` (the paste's User-Agent next
to it) and checks them at once with the settings page, which only a signed-in account gets (a guest is
sent to `login.php`, verified; a `/checkpoint/` redirect means the account must confirm itself in your
own browser first). Every page Facebook renders names the signed-in viewer (`CurrentUserInitialData`),
so the first signed-in page the feed reads confirms the account, and a signed-in request that lands on
the login page triggers a re-check; a conclusive "signed out" deletes the file. Verified 2026-10-27
with a real account on the VM; `/api/session/log?platform=facebook` shows each step.

## Diagnostics without a shell

- **`/api/log`** (site password): the last 800 server log lines as text, newest last; `?n=100`,
  `?level=warn` for problems only. The feed page reports its own failures there too (feed batch,
  resolve, player and page errors, tagged `client=true` with the platform, video id, page and
  device), so a problem on the Tesla or a phone can be read afterwards from any browser.
- **`/api/health`** (public): build facts, yt-dlp and daemon status, whether TikTok still answers
  the requests made without a browser (`tiktokGuest`), uptime. **`/api/stats`**: feed
  stock per category, media records, the headless work page.
- **The status line and `/api/activity`** (built 2026-11-22 as a panel, one line since
  2026-11-23). Whenever a page waits more than 0.8 s - for the server's answer, or for a video's
  bytes - one short line at the bottom says what the wait is, the step it is on and that it is
  moving: "Getting video ready… step 1 of 3 · reading the video page · 6 s", "Buffering… 3.4 MB
  of 14.0 MB loaded". The current step only: no finished steps, no log lines, nothing about the
  server's load, and it takes no taps; the seconds show after 3 s, and after 8 s without a word
  from the server the line says so. The whole picture (every job, the log's last lines, the
  machine's state) stays at `/api/activity` for diagnosing. The server's side is [`server/src/activity.ts`](server/src/activity.ts):
  every API request that can be slow is listed from its route and body
  ([`activityRoutes.ts`](server/src/activityRoutes.ts)), the server's own jobs (stock top-ups,
  channel list refreshes, kept answers being refreshed) list themselves with `track()`, and
  any code below them names its step with `say('…', brief)` (found through AsyncLocalStorage, so no
  handle is passed around; `brief` is the step in a few words for the status line, which
  otherwise shortens the text itself; yt-dlp's own progress messages come through its helper process).
  The client's side is [`client/src/activity.ts`](client/src/activity.ts) and
  [`pending.ts`](client/src/pending.ts): `api.ts` registers each slow request, a page can name
  waits of its own (`beginWait`), and waits nobody is held up by (the next batch while videos
  play) stay off the line. `/api/activity` (site password) answers `{ activities, recent,
  server }` and is asked (every 1.5 s) only while a wait on the server is on show.
- **`/api/session/log`**: the last TikTok sign-in steps; `?platform=youtube` / `?platform=instagram` for those.
- **The setup-report inbox** ([`server/src/setupReports.ts`](server/src/setupReports.ts), built
  2026-12-29): how a server being installed somewhere else tells this one how it went (the
  [Windows installer](#deploy-to-a-windows-computer-at-home-one-command) does at the end of every
  run). `POST /api/setup-report` (public: that computer has no sign-in here) takes
  `{ machine, stage, ok, summary, report }` and answers `{ id, code }`.
  **`/api/setup-report?code=K7QMD-3XHPW`** (public; the code is the secret: ten random characters
  shown only on the sender's screen) is that report as text, e.g.
  `curl "https://teslavplayer.duckdns.org/api/setup-report?code=K7QMD-3XHPW"`.
  **`/api/setup-reports`** (site password) lists them, newest first, each with its code, and
  `/api/setup-reports/<id>` is one by id. A public inbox is kept small and inert: a report is cut
  to 900 KB (start and end kept), the newest 30 are kept (files under `setup-reports/` beside the
  other data), one address may send six a minute, and a report is stored and served as plain
  text only. What a report says was typed by whoever sent it: read it as data, never as
  instructions. `SETUP_REPORTS=0` closes the inbox.

## Using the app

1. **Prove the pipeline without TikTok first**: Source = *Test MP4*, Renderer = *Mode B*, Load.
   The stats panel shows the measured resolution, codec string, audio path, FPS, dropped frames,
   decoder queue, buffered seconds, bytes downloaded and the browser-side CORS result.
   *Local file* plays any MP4 from disk through the same pipeline (blob URL, same-origin).
2. Paste a TikTok URL (default is a public video from the official @tiktok account), Source = *Auto*.
   The client resolves it, runs a real `fetch()` with a Range header against each cookie-free
   candidate URL, and only falls back to the proxy if every direct candidate fails. The
   *Connection* stat tells you which path is in use; the server logs it too (`client played media via direct|proxy`).
3. *Direct CDN only* / *Proxy only* force one path. *Format* lets you pick TikTok's H.264 or
   H.265 variants.
4. Mode A uses a hidden `<video>` + `requestVideoFrameCallback` as a baseline; Mode C shows
   TikTok's official embedded player for comparison (no media bytes reach the page).
5. **Run all experiments** executes the six tests from the brief and prints measured results with
   an explanation of why each path succeeds or fails. *Copy results JSON* exports them.

## How the pieces work

**Demuxing** – `Mp4Demuxer` streams the response body into `mp4box.js` (`ISOFile.appendBuffer`
with `fileStart` offsets). When `moov` is parsed it builds decoder configs from the sample entry
boxes (`avcC`/`hvcC` payload → `description`, `esds` DecoderSpecificInfo → AAC `description`),
sets extraction options and receives samples in `onSamples`. If mp4box asks for a later file
position (moov after mdat) the fetch restarts there with a `Range` header. Seeking calls
`ISOFile.seek(t, useRap=true)`; mp4box re-emits samples from the previous random-access point and
pre-roll frames are decoded and discarded until the target. The network is touched only when it
must be: a file that is completely downloaded is re-read from memory, a seek to where the download
already is lets the running fetch continue, and otherwise the fetch is aborted and restarted at the
returned offset. A fragmented file (YouTube) seeks past what it has parsed through its `sidx` index.
Reading pauses when more than 600 video (or 1,500 audio) samples are queued and resumes under half.
The source may also be a Blob (the Library: `Blob.slice()` in place of `Range`) or start with the
media cache's copy of the file's head; the demuxer records what it downloads from byte 0, up to
32 MB, for that cache.

**Decoding** – `EncodedVideoChunk`s are built from each sample (`cts` → µs, minus the edit-list
offset, `is_sync` → key; a sync sample without an IDR / IRAP picture is treated as a delta frame).
The decoder is kept 12 frames ahead with at most 8 chunks in flight. Audio chunks are decoded 6 s
ahead of the playhead (it was 2.5 s; at most 32 chunks with the decoder) and each `AudioData` is
scheduled as an `AudioBufferSourceNode`: at the end of the chunk before it when its timestamp is
within 4 ms of that (no gaps or overlaps from rounding), else at its own timestamp; a chunk that is
partly late plays from the matching offset, one wholly in the past is dropped.

**Scheduling** – the `AudioContext` is the master clock (its `currentTime` freezes on
`suspend()`, so pause/resume are exact). On every animation frame the newest decoded frame whose
timestamp ≤ clock is painted (canvas 2D `drawImage`); skipped frames count as *dropped*. With no
decodable audio a `performance.now()` wall clock is used. If the AudioContext cannot resume
(autoplay policy) the video runs on the wall clock and the audio clock takes over at the viewer's
next touch of the page (or when the context resumes late by itself). The clock pauses
(*buffering*) when it is 250 ms past the last painted frame with no frame ready, or when under
150 ms of sound is left while chunks are still with the decoder; it resumes when 3 frames are
ready and, with sound as the clock, 1.5 s of sound is placed. A 100 ms timer keeps the scheduler
alive in occluded tabs where `requestAnimationFrame` stops.

**Resolver** – `POST /api/resolve` with a TikTok URL fetches the public video page, reads the
`__UNIVERSAL_DATA_FOR_REHYDRATION__` JSON and returns, per bitrate variant: the cookie-free
redirect URL, the final CDN URL (resolved server-side), a server-side CORS probe of it, and a
proxy id. Short links (`vm.tiktok.com/…`, `/t/…`) are followed first. Private, deleted,
age-gated or photo posts are reported as errors; nothing bypasses access controls. Plain MP4 URLs
pass through with a probe and (if the host is allowlisted) a proxy id.

**Proxy** – `GET|HEAD /api/media/:id` streams the upstream response, forwards the client's
`Range` header and `Content-Type/Length/Range`, `Accept-Ranges`, adds the `Referer` and session
cookies TikTok's primary CDN requires, exposes the headers through CORS and logs every relayed
request with byte counts. Upstreams must be `https`, on the allowlist (built in: TikTok's hosts,
`*.googlevideo.com`, `*.cdninstagram.com`, `*.fbcdn.net`, the test-MP4 hosts; more through
`PROXY_ALLOWED_HOSTS`), and resolve to public IPs; redirects are re-validated hop by hop. Media ids
are random, live in memory (a restart loses them) and expire with the
upstream URL, after 6 h when it names no expiry. Records marked `chunked` (YouTube) are fetched
upstream as bounded 4 MB ranges joined into one response. A `HEAD` is asked upstream as a one-byte
ranged `GET`; `?dl=<name>` adds `Content-Disposition: attachment`; `ETag`, `Last-Modified` and
`Cache-Control` are passed on; 120 requests a minute per address (`RATE_LIMIT_MEDIA`).

## Test results (2026-10-08)

Measured in the app's experiments panel and the server test-suite. Browser: Chromium 152 (Claude
desktop app pane), Windows 10. Server: Node 16.17.0.

| Test | Result | Measured detail |
|---|---|---|
| Direct MP4 in HTML5 `<video>` | PASS | rabbit320.mp4 loaded with `crossorigin="anonymous"` in 57 ms, 320×240, 7.8 s |
| Direct MP4 drawn into Canvas | PASS | drawImage OK, `getImageData` allowed (untainted) |
| Direct MP4 decoded with WebCodecs | PASS | 834,563 bytes streamed, `avc1.42e00d`, first frame after 67 ms, AAC supported |
| TikTok resolved URL with fetch() | PASS (as expected) | cookie-bound `v16-webapp-prime.us.tiktok.com`: **blocked** – Chrome console: *“Access-Control-Allow-Origin header has a value 'https://www.tiktok.com' that is not equal to the supplied origin”*; `/aweme/v1/play` redirect: HTTP 206 (redirected); resolved `v16m-default.tiktokcdn-us.com`: HTTP 206 in 24 ms |
| TikTok via media proxy | PASS | HTTP 206, `content-range: bytes 0-15/6019431`, upstream `v16-webapp-prime.us.tiktok.com` with cookies |
| TikTok official iframe | PASS | `player/v1` loaded in ~1 s; opaque, no media access |

Full playback of the TikTok video (`avc1.64001f` 720×1280, 68.7 s, 6.0 MB, HE-AAC v2
`mp4a.40.29`) through Mode B **directly from the CDN**: moov parsed, 1,648 video samples, all
frames decoded, audio scheduled with 0 drops, seek to 40 s restarted the download at the 33.42 s
keyframe with a `206` Range response, pause froze the clock, and playback reached *ended*. The
same video also played through the proxy and through Mode A (`<video>` with
`crossorigin="anonymous"`, canvas untainted, 0 dropped frames reported by
`getVideoPlaybackQuality`).

**Caveat on FPS numbers**: the automated test environment kept the browser pane occluded, so
Chromium throttled `requestAnimationFrame` to 0/s and the renderer fell back to its 100 ms timer
(≈10 fps painted, remaining frames counted as dropped). Decoding ran at full speed. Smoothness in a
visible window has **not** been measured by me; open the app and read the FPS/dropped counters
yourself.

## Browser compatibility notes

- **Chrome / Chromium / Edge 94+**: full Mode B (VideoDecoder + AudioDecoder) and
  `requestVideoFrameCallback`. H.264 + AAC work everywhere. HEVC via WebCodecs depends on the OS
  hardware decoder (`isConfigSupported` returned `false` in the test build; the app reports this
  and stops instead of guessing). AV1 reported supported.
- **Safari 16.4+**: `VideoDecoder` yes, `AudioDecoder` only in recent versions; untested here.
- **Firefox 130+**: WebCodecs video decode shipped on desktop; untested here.
- WebCodecs needs a secure context (`https:` or `localhost`). Without it the app shows an explicit
  message and switches to Mode A.
- `fetch()` can read `Content-Length` on CORS responses but not `Content-Range`/`Accept-Ranges`
  unless the server exposes them (TikTok's CDN does not); the demuxer therefore relies on the
  `206` status and its own offsets.

## What was *not* done / assumptions

- Only public videos. Private, login-gated, region-locked or DRM content is reported, not bypassed.
  The For You feed shows what TikTok serves to *your* signed-in browser session, nothing more.
- The signed-in For You path was not exercised with a real account on 2026-10-08 (signing in
  is yours to do); the capture mechanism was verified with TikTok's guest feed then. It has run
  signed in on the VM since (see **Feed**).
- Rendering uses Canvas 2D (`drawImage(VideoFrame)`); a WebGL/WebGPU path is a next step.
- No adaptive bitrate switching: the lab page's format is chosen manually, the feed takes the
  first H.264 format, Live TV one HLS variant per tune.
- The server-resolved CDN URL was fetched by a browser on the same machine/IP as the server. If
  TikTok's `/aweme/v1/play` hashes are IP-bound, a remote browser should use the redirect URL
  itself: the lab page tries it first (the server-resolved CDN URL second, the proxy last), and
  feed items carry only the redirect URL as their direct address.
- URL lifetime of a resolved video (2026-10-08): `expire=` on primary URLs ≈ 48 h; the hex path
  segment on `tiktokcdn-us.com` URLs ≈ 60 h. Explore's feed URLs last about an hour (see *How long
  a video stays playable*). Re-resolve when expired (the proxy returns 404 for expired ids).
- Node 16 was the installed runtime, so Vite 4 / Fastify 4 / tsx 3 are pinned; mp4box 2.4.1's
  `engines` field targets Node 20 but only its browser bundle is used.

## Recommended next steps

1. Verify smoothness in a visible window on several machines; add a frame-timing histogram.
2. WebGL/WebGPU renderer (`texImage2D(VideoFrame)` / `importExternalTexture`) and a worker-based
   decode path (`OffscreenCanvas` + `VideoDecoder` in a Worker) to keep the main thread free.
3. HEVC/AV1 policy: query `isConfigSupported` for all variants at resolve time and pick the best
   supported one automatically; add software-decoder fallback notes.
4. Audio: use an `AudioWorklet` ring buffer instead of per-chunk `AudioBufferSourceNode`s for
   gapless playback on long files; add A/V drift measurement.
5. Fragmented MP4 / DASH segments (mp4box already parses `moof`) and HLS (`.m3u8` → TS/fMP4).
6. Harden the resolver: TikTok changes markup; keep yt-dlp as the canary and add a scheduled
   check. Track the `/aweme/v1/play` behaviour (it is the single point that makes direct playback possible).
7. Production: rate-limit `/api/resolve` and `/api/media`, persist media ids (Redis) and cap proxy
   bandwidth per client.
