# X-RAY LIVE

**Live source-checking for whatever you're watching.** Turn it on for a press conference, hearing, interview or
podcast with captions, and a side panel in Chrome shows the checkable claims a few seconds after they're said,
then the sources: context, facts, verbatim quotes, and people who agree and disagree, every one with a link.

It also draws a light face and hand tracking overlay on the video (lips, face outline, a SPEAKING tag when the
mouth is moving). That part runs entirely on your computer.

It shows sources. It never stamps anything TRUE or FALSE. You decide.

## What it does

1. **Reads the captions** of the video in your current tab (YouTube captions, or any HTML5 video with an
   English caption track).
2. **Spots claims** in the live transcript: concrete, checkable statements, plus "non-answers" where someone
   talks without saying anything specific. These show up within about 1-3 seconds.
3. **Researches each claim** with web search, in two passes that run at the same time: a quick pass for
   context and facts, then a deeper pass for verbatim quotes and an agrees/disagrees pair.
4. **Checks every card before you see it:**
   - no link, no card: every link is fetched and must load
   - quotes must appear word-for-word on the page they link to
   - "agrees" and "disagrees" only ever appear as a pair
   - the claim's quote must really be in the transcript
   - facts and opinions are labeled differently
5. **Click a claim's timestamp** to jump the video back to that moment.

```
 Chrome tab (captions) ──► extension ──► local server (your computer) ──► Claude (your login) + web search
        ▲                                        │
        └──────── side panel: claims + sources ◄─┘   every card checked by server/credibility.py
```

## Setup

**You need:**
- Google Chrome (version 116 or newer, for the side panel)
- Python 3.10 or newer (no packages to install)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) installed **and logged in with your own Claude
  account**: the `claude` command must work in your terminal. All AI calls go through your login and count
  toward your own Claude usage. This project ships no API keys.

**1. Get the code**
```bash
git clone https://github.com/the-brain98/xray-live.git
cd xray-live
```

**2. Start the server** (leave this terminal open while you watch)
```bash
python3 server/xray_live.py
```
Wait for `detector warm` in the output (10-30 seconds the first time). The server only listens on
`127.0.0.1:8787`, which means your own computer.

**3. Load the extension**
1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and select the **`extension`** folder inside this repo (not the repo folder itself)
4. Pin **X-RAY LIVE** to the toolbar

**4. Use it**
1. Open a video with captions (for example a press conference on YouTube) and press play
2. Click the X-RAY toolbar button and press **START** in the side panel
3. Claims appear with "checking sources…", and cards fill in as research finishes

**Settings** (gear icon): server address, on-video source pop-ups, and face & hand tracking on/off.

**Server options**
```bash
python3 server/xray_live.py --no-deep          # quick pass only: lighter, fewer cards
python3 server/xray_live.py --port 8790        # different port (change it in the extension's settings too)
python3 server/xray_live.py --claude /path/to/claude
python3 server/xray_live.py --help             # everything else
```

## Known limits

- **Needs captions.** No captions means nothing to check. YouTube auto-captions work. Audio mode for pages
  without captions exists but is **experimental and untested**: it needs an `OPENAI_API_KEY` in the server's
  environment and sends 5-second audio chunks to OpenAI's speech-to-text.
- **English only** for now.
- **Slow on old laptops.** Developed on a 2018 dual-core laptop:
  - face tracking runs at a few frames per second there, so the overlay trails fast head turns a little;
    it takes a few seconds to load the first time
  - the server keeps several Claude processes warm (about 1.1 GB of RAM); `--no-deep` uses less
  - if the overlay feels laggy, turn off **Face & hand tracking** in Settings
- **Not instant sources.** Claims appear in about 1-3 seconds; first cards usually take about 10-20 seconds
  after the words are spoken, the deeper pass longer. A burst of claims queues up (newest first).
- **Uses your Claude usage.** A long live session makes a lot of calls.
- **Research can miss or be incomplete.** The checks guarantee links load and quotes are verbatim; they don't
  guarantee the best sources were found. Sites that block automated requests (many paywalled news sites)
  usually get their cards dropped.
- **One live session at a time.** Starting a new one stops the old one.
- Tested on macOS with Chrome. Other platforms may work but haven't been tried.

## Privacy

- **Stays on your computer:** the video itself. Face and hand tracking runs locally in the browser
  (MediaPipe); no frames are sent anywhere.
- **Leaves your computer:** caption text and the page title go to Claude through your Claude Code login;
  the server fetches each cited link to verify it. With `OPENAI_API_KEY` set and a page without captions,
  audio chunks go to OpenAI.

## Project layout

```
extension/            Chrome extension (Manifest V3, plain JS, no build step)
  background.js       per-tab on/off state, sends captions to the server
  content.js          reads captions on the page, positions the tracking overlay, on-video pop-ups
  panel.*             side panel UI
  offscreen.*         audio capture for audio mode (experimental)
  tracker*.{html,js}  face + hand overlay (MediaPipe in Web Workers)
  vendor/, models/    MediaPipe library and models (unmodified)
  fonts/              Bebas Neue, Share Tech Mono
server/
  xray_live.py        local server: claim detection, research, event stream
  credibility.py      the rules every card must pass
```

## Credits

- **Face and hand tracking:** [MediaPipe](https://github.com/google-ai-edge/mediapipe) Tasks Vision
  (`@mediapipe/tasks-vision` 1.5.0) with the Face Landmarker and Hand Landmarker models, by Google,
  Apache License 2.0. Included unmodified in `extension/vendor/mediapipe/` (with its `LICENSE` and
  `NOTICE`) and `extension/models/`.
- **Fonts:** [Bebas Neue](https://github.com/dharmatype/Bebas-Neue) by Dharma Type and
  [Share Tech Mono](https://fonts.google.com/specimen/Share+Tech+Mono) by Carrois Apostrophe, both SIL Open
  Font License 1.1 (license files in `extension/fonts/`).
- **Claims and research:** Claude, via the [Claude Code](https://docs.claude.com/en/docs/claude-code) CLI.

## License

MIT for the X-RAY LIVE code; see [LICENSE](LICENSE). The bundled third-party files keep their own licenses
(listed above).
