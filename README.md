<p align="center">
  <img src="./assets/logo.png" alt="ShipFirst Logo" width="96" />
</p>

<h1 align="center">uact</h1>

<p align="center">
  <strong>Zero-Port Chrome/Edge Extension + Native Windows/Linux Desktop + Android ADB + Local OCR CLI for AI Agents</strong><br />
  <sub>Built by <strong>ShipFirst / 跑通再说</strong> — <em>Ship first, talk later.</em></sub>
</p>

<p align="center">
  English | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/hibyezero/uact/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/version-2.7.0-0ea5e9.svg" alt="v2.7.0" />
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933.svg" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/external%20binaries-0-brightgreen.svg" alt="Zero External Binaries" />
  <img src="https://img.shields.io/badge/manifest-MV3-4285F4.svg" alt="Chrome MV3" />
</p>

---

**uact** lets AI coding agents (Claude Code, Cursor, Codex, Antigravity, OpenClaw, etc.) drive your **real Chrome / Edge tabs** (`ext:`, without launching a separate browser or exposing `--remote-debugging-port`), **native Windows & Linux desktop windows** (`win:` / `lin:`), **Android devices & emulators** (`adb:`), and **zero-bundle 3-engine local OCR** (`uact ocr` + `click_ocr`) — **100% self-developed with zero third-party npm dependencies and zero bundled external binaries**, featuring stealth real-browser biometrics, isolated-world cursor HUD, lock-free human handoff (`wait-human`), semantic AX diffs, `--from-env` secret redaction, and offscreen deterministic HTML-to-MP4 rendering (`render-video`).

---

## Why a Zero-Port Extension Bridge Beats Patched Headless Browsers for Real Accounts

Traditional browser automation (Playwright / Puppeteer / patched Chromium forks) forces awkward trade-offs for local AI agents:
- Launching a patched headless Chromium/Firefox loses all existing logins and forces fake fingerprint spoofing — which often **triggers** device-anomaly flags on logged-in accounts.
- Starting your daily browser with `--remote-debugging-port=9222` exposes **every single tab** on localhost to any local process.

**uact takes a cleaner path:**
1. A tiny MV3 extension (`ext/`) connects outbound to a local daemon (`uactd`) over loopback WebSocket with **mutual HMAC-SHA256 authentication**.
2. Because it runs inside your **real daily Chrome/Edge**, TLS/JA3, WebGL, Canvas, fonts, cookies, and `navigator.webdriver === false` are 100% authentic — while `Runtime.enable` is hard-blocked at both gateway and extension layers and `eval` runs inside an isolated world.
3. The extension is **hard-scoped to a single `"UACT"` TabGroup**. Your banking, email, and other daily tabs remain completely invisible to the agent.
4. All DOM snapshots run through Chrome's Accessibility Tree with `InlineTextBox` stripping, `--forms` / `--frame` filtering, automatic `[REDACTED]` password masking, and `--since latest` semantic diffs — cutting token usage by **80%+**.

---

## Benchmark & Anti-Detection Highlights

### 1. Real Anti-Detection & Behavioral Biometrics (v2.6, live Chrome)

| Benchmark | Result | Evidence |
|---|---|---|
| **[rebrowser-bot-detector](https://bot-detector.rebrowser.net/)** (attached + reloaded + `snap` + isolated `eval`) | **16 / 16 🟢 Pass · 0 Red Flags** | `runtimeEnableLeak`, `navigatorWebdriver`, `headless`, `platformMismatch`, `workerConsistency`, `nativeTampering`, `cdpBindingGlobals` all green; `mainWorldExecution` & `sourceUrlLeak` zero-triggered |
| **[bot.sannysoft.com](https://bot.sannysoft.com/)** | **31 / 31 🟢 Pass · 0 Fail** | `WebDriver`, `WebDriver Advanced`, `CHR_DEBUG_TOOLS`, `HEADCHR_*`, `Canvas1–5` consistent |
| **[`test/stealth-bench.html`](./test/stealth-bench.html)** (`--human --activate`) | **All Biometrics Green** | Key dwell **43.8–80.9ms** (avg **61.1ms**, `0` keys <5ms incl. `Ctrl+A`/`Backspace`); safe inner-box click spread (**3/3** unique points); **18+ pt** cubic Bezier 60Hz paths (arc **42px**); `drag` **17 pts** w/ `buttons=1`; `isTrusted=true` 100%; password `snap` forced to `[REDACTED]` |

### 2. Real-World Workflow Speed & Token Efficiency

| Metric | uact v2.6 (`--forms` + batch `act --human`) | Traditional Step-by-Step Browser Agent |
|---|---|---|
| **27-field PlatoForms complex form** (iframe + radios + checkboxes + file upload + date/phone pickers) | **27–29s** pure human fill (**37s** end-to-end incl. upload, submit & 5 screenshots) | ~3–4 minutes (skipped upload) |
| **Token consumption per workflow** | **80%+ reduction** (`--forms`, `--frame`, `--since latest`, `--observe`) | Full DOM / screenshot every turn |
| **Browser startup & login friction** | **Zero** — reuses your live Chrome/Edge session | Relaunch profile or open global debug port |
| **Third-party runtime dependencies & external binaries** | **0** (100% self-developed Node.js >= 20 + MV3 JS + native Windows .NET UIA/Win32) | Hundreds of MB (browser binaries + external drivers + deps) |

---

## What's New in v2.7.0

- **Full Linux Support & Zero-Dep Desktop Channel (`lin:`)** — Full POSIX hardening (`0700`/`0600` runtime/token files, XDG read-only install fallback, symlink-escape guards, `/proc/<pid>/cmdline` daemon stop validation, executable LF entrypoints), native Linux browser & `ffmpeg` auto-discovery for `ext:`/`render-video`, and zero-dep `LinuxBridge` across X11 (`wmctrl`/`xdotool`/`scrot`), Wayland (`ydotool`/`grim`), and AT-SPI2 semantic accessibility snapshots with `ROLE_PASSWORD_TEXT` redaction and stdin-only secret isolation. Graceful degradation on headless servers (`no_display`). See [`docs/LINUX.md`](./docs/LINUX.md).
- **Android ADB Automation Channel (`adb:<serial>`)** — Zero-dep control of USB and wireless Android devices/emulators using standard Android `adb`: `uiautomator dump` semantic snapshots (`a<rev>:<idx>`) with quote-aware XML parsing and descendant `password="true"` redaction, `uact shot`/`scroll`/`drag`/`launch`, `--human` 30%–70% inner-box taps, `--from-env` secret input with zero plaintext/base64 error echo, and graceful degradation when `adb` or devices are absent. See [`docs/ANDROID.md`](./docs/ANDROID.md).
- **Zero-Bundle 3-Engine Local OCR (`uact ocr` & `click_ocr`)** — Works across all four channels (`ext:`/`cdp:`, `win:`, `lin:`, `adb:`) plus local image files with **0 bundled weights and 0 npm deps**. Auto-probes **RapidOCR** (`rapidocr_onnxruntime`, cross-platform) → **Windows WinRT OCR** (built-in on Windows 10/11) → **Tesseract** (universal fallback). Returns compact token-efficient text+coordinate blocks (`uact ocr`) and supports direct text-based clicking (`{"op":"click_ocr","text":"Submit"}`) with isolated transient screenshots deleted unconditionally in `finally` and zero page-text written to `audit.jsonl`. See [`docs/OCR.md`](./docs/OCR.md).

---

## What's New in v2.5 – v2.6

- **Human Biometrics Hardening (v2.6)**: Realistic bell-shaped key press dwell (`32–81ms`) & flight gaps (including clear-field `Ctrl+A`/`Backspace`), safe inner-box click scatter (30%–70% center clamp with automatic center `hit-test` fallback), distance-adaptive single-arc cubic Bezier trajectories (7–18 pts), and automatic **1Hz background-tab throttling detection** (`throttled: true` warning) with opt-in `--activate` for full 60Hz active paths.
- **Generic Human `drag` Primitive (v2.6)**: `{"op":"drag","ref":"...","toRef":"..."}` (or `{dx, dy}` / `{x1, y1, x2, y2}`) with `buttons: 1` Bezier drag events and guaranteed `mouseReleased` cleanup for sliders, sortable lists, and crop handles.
- **Zero-Exposure Secret Injection & AX Password Redaction (v2.6)**: `uact fill <target> <ref> --from-env MY_SECRET` (and `{"op":"fill","ref":"...","fromEnv":"MY_SECRET"}` in `act`) reads local environment variables without exposing secrets to LLM prompts, shell args, or output (`redacted: true`); `snap` automatically masks password / bullet-masked inputs to `[value="[REDACTED]" ... protected]`.
- **Passive Challenge Hints (v2.6)**: Read-only `challenge_hint=<vendor>` in `snap` headers (Cloudflare Turnstile, GeeTest, Tencent Captcha, DataDome, reCAPTCHA, hCaptcha) so agents hand off immediately to `wait-human` instead of burning tokens retrying. *(uact never auto-solves CAPTCHAs.)*
- **Isolated-World HUD Cursor & Lock-Free Human Handoff (v2.5)**: `--hud` draws a non-intrusive Closed Shadow DOM cursor + takeover pill (`pointer-events: none`); `wait-human`, `takeover`, `resume`, `ownership`, and `--auto-front-on-block` hand control cleanly to the user without deadlocking the daemon mutex.
- **Multi-Predicate `verify` & Browser `alias` (v2.5)**: Steady-state assertions (`url_contains`, `text_contains`, `text_absent`, `selector_exists`, `selector_absent`) with navigation tolerance; named browser aliases (`uact alias set main <instId>`).
- **Zero-Playwright Offscreen Video Renderer (`render-video`, v2.5)**: Deterministic frame-by-frame HTML/Canvas animation to H.264 BT.709 MP4 via headless Chrome/Edge + native CDP + `ffmpeg` pipe.

---

## 8 Real-World Web Challenges Solved

1. **Controlled Inputs & Frameworks** — React / Vue / native `<input>`, `<textarea>`, `<select>` with trusted input events and isolated-world verification.
2. **Multi-line Rich Text (`contenteditable`)** — Clean select-all + delete + multi-line UTF-8/CJK entry without descendant AX bloat.
3. **Closed Shadow DOM** — Pierces `attachShadow({ mode: 'closed' })` via CDP AX tree & backend node IDs.
4. **Same-Origin & Cross-Origin OOPIF Iframes (+ Nested Grandchild Frames)** — Per-frame epoch isolation (`frame_list` in snapshot headers, `--frame iframe|main|1|<substr>`), automatic coordinate translation up the iframe chain.
5. **Hidden `<input type="file">` Uploads** — `--trigger-ref` intercepts `Page.fileChooserOpened` (with `<label>` fallback) so files upload without triggering blocking OS file dialogs.
6. **JavaScript Dialogs (`alert` / `confirm` / `beforeunload`)** — Non-poisoning delivery semantics: returns `pendingDialog` cleanly instead of hanging or killing the session; resume with `{"op":"dialog","accept":true}`.
7. **Pseudo-Elements (`::before`/`::after`), `pointer-events: none`, & Overlay Protection** — Clicks valid decorative overlays cleanly while rejecting genuine modal/mask obstructions with `hit_mismatch` (exit code `5`).
8. **Dynamic Forms, Validation Fast-Fail & Canvas Fallback** —
   - `--observe`: automatically inherits your last `--forms`/`--frame` filter and returns only newly revealed controls.
   - `wait_text` + `failText`: aborts in **~200ms** the moment a red validation error appears instead of burning a full timeout.
   - Coordinate click `{"op":"click","x":120,"y":80}`: supports `--human` Bezier pointer movement for unlabeled icons or `<canvas>` elements.

---

## 3-Step Quick Start

### Step 1: Clone & Start the Daemon

Requires **Node.js >= 20** (zero `npm install`, zero external binaries to download):

```bash
git clone https://github.com/hibyezero/uact.git
cd uact

# Start the local gateway:
# - Windows: enables browser extension + native UIA desktop (`win:`) + Android (`adb:`) + local OCR out of the box
# - Linux: enables browser extension + native X11/Wayland/AT-SPI2 desktop (`lin:`, graceful degrade on headless) + Android (`adb:`) + local OCR
# - macOS: enables browser extension + Android (`adb:`) + local OCR automatically without error
node uact.mjs daemon start
```

> - Explicit browser-only mode is also available via `node uact.mjs daemon start --browser-only` (useful in isolated/non-interactive Windows sessions where UIA returns `0xC0000142`).
> - Optional: run `npm link` so you can invoke `uact` directly from any directory.

When `uactd` starts, it automatically generates a fresh 256-bit `extToken` and atomically writes `ext/config.local.json` (and deletes it cleanly on `daemon stop`). See [`ext/config.local.example.json`](./ext/config.local.example.json) for the schema — you do **not** need to edit it manually.

### Step 2: Load the Chrome / Edge Extension (`ext/`)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `ext/` directory inside this repository.
4. *(Recommended for local file uploads)* Open extension **Details** → enable **Allow access to file URLs**.

> **About `PINNED_EXT_ID`**: [`ext/manifest.json`](./ext/manifest.json) includes a deterministic public `"key"` so every unpacked installation receives the pinned ID `ahohppnjecoeflellnkbbbhkpfmpcgdd`, matching `uactd`'s strict WebSocket `Origin` check out of the box. If you repackage the extension with your own key, set `UACT_EXT_ID=<your-32-char-extension-id>` before starting `uactd`.

### Step 3: Authorize a Tab & Run Your First Command

Click the **UACT** icon in your browser toolbar on any tab to place it into the blue **`UACT`** TabGroup (or let `uact open-tab` create one for you):

```bash
# Verify gateway + extension handshake
node uact.mjs health

# List authorized tabs inside the "UACT" TabGroup
node uact.mjs targets

# Inspect only form controls (huge token saver)
node uact.mjs snap ext:<instId>:<tabId> --forms --max 120

# Execute a human-paced batch (pass --activate on anti-bot sites for full 60Hz mouse curves)
node uact.mjs act ext:<instId>:<tabId> --human --activate --observe --steps '[
  {"op":"fill","ref":"b..._1:12","value":"Ada Lovelace"},
  {"op":"fill","ref":"b..._1:15","fromEnv":"SITE_PASSWORD"},
  {"op":"click","ref":"b..._1:24"},
  {"op":"wait_text","text":"Submitted|Thank you","failText":"Field is Required|Invalid","timeoutMs":10000}
]'

# Hand off cleanly to the user if a login/2FA/CAPTCHA challenge appears
node uact.mjs wait-human ext:<instId>:<tabId> --reason "Complete verification" --until-text "Dashboard"

# Deterministic offscreen HTML-to-MP4 rendering (zero Playwright)
node uact.mjs render-video ./animation.html --out ./out.mp4 --fps 24 --json

# (Windows) Native UIA desktop control — zero external binaries, background-first via UIA patterns
node uact.mjs launch notepad
node uact.mjs snap win:<pid>:<hwnd>
node uact.mjs fill win:<pid>:<hwnd> w1:3 "Hello from native UIA"
node uact.mjs snap win:<pid>:<hwnd> --since latest

# (Linux) Native X11/Wayland/AT-SPI2 desktop control — see docs/LINUX.md
node uact.mjs snap lin:0x04600003
node uact.mjs act lin:0x04600003 --steps '[{"op":"fill","fromEnv":"APP_SECRET"}]'

# (Android) ADB device/emulator control — see docs/ANDROID.md
node uact.mjs snap adb:emulator-5554 --forms
node uact.mjs scroll adb:emulator-5554 600 --human
node uact.mjs launch adb:emulator-5554 com.android.settings

# (All Channels + Local Images) Zero-bundle 3-engine local OCR — see docs/OCR.md
node uact.mjs ocr ext:<instId>:<tabId> --query "Submit|Confirm"
node uact.mjs act adb:emulator-5554 --steps '[{"op":"click_ocr","text":"Allow","minScore":0.6}]'
```

### Channel Guides

- [`docs/LINUX.md`](./docs/LINUX.md) — Linux install (`npm link`), POSIX permissions, X11/Wayland/AT-SPI2 setup & headless mode
- [`docs/ANDROID.md`](./docs/ANDROID.md) — Android USB/Wireless ADB setup, `adb:<serial>` commands & security model
- [`docs/OCR.md`](./docs/OCR.md) — Local 3-engine OCR (RapidOCR / WinRT / Tesseract), `uact ocr` & `click_ocr`

---

## Use as an AI Agent Skill

Drop [`SKILL.md`](./SKILL.md) directly into your AI agent's skills directory (Claude Code, Cursor, Codex, Antigravity, OpenClaw, etc.) and replace `<path-to-uact>` with your local checkout path (or use `uact` after `npm link`).

The playbook teaches agents how to:
- Prefer `snap --forms --frame <idx>` and `--since latest` instead of full-page dumps
- Batch independent fields into `act --steps-file` with `--observe` at conditional triggers
- Use `wait_gone` / `wait_text` + `failText` instead of shell polling loops
- Clean up with `close-tab` / `detach`

---

## Security Model

uact is designed around **defense in depth**:

| Layer | Protection |
|---|---|
| **Loopback & CSRF** | Binds strictly to `127.0.0.1`; rejects `Origin` / `Sec-Fetch-Site` on HTTP API and validates `Host` against DNS rebinding. |
| **Mutual Auth** | CLI uses per-boot 256-bit Bearer token (`.runtime/gateway.json`). Extension uses challenge-response **mutual HMAC-SHA256** over RFC 6455 WebSocket pinned to `chrome-extension://<PINNED_EXT_ID>`. |
| **TabGroup Boundary** | Extension only lists, attaches, and controls tabs inside the `"UACT"` TabGroup. Detaches immediately if a tab leaves the group or navigates to a blocked host. |
| **CDP Allowlist & Isolated World** | Strict allowlist of CDP methods (`Runtime.enable`, `Network.*`, `Storage.*`, `Browser.*` blocked). `uact eval` on `ext:` runs in an **isolated world** by default. |
| **Secret Hygiene** | `fill --from-env` / `fromEnv` injects passwords locally without echoing values (`redacted: true`, stdin-only on Linux, zero plaintext/base64 error echo on ADB); `snap` redacts browser/AT-SPI2/Android `password="true"` fields to `[REDACTED]`; POSIX runtime/token files locked to `0700`/`0600`. |
| **File, OCR & Domain Guards** | Upload & screenshot paths are canonicalized (`fs.realpathSync`) with symlink-escape blocking and restricted to allowed roots (`UACT_UPLOAD_ROOTS`, OS tmpdir, CWD, `~/.uact`). Transient OCR screenshots live in isolated `ocr-tmp/` (`0700`/`0600`), are unlinked in `finally`, and never log recognized page text to `audit.jsonl`. Blocked hosts (`UACT_FORBIDDEN_URL_HOSTS`) and CDP ports (`UACT_FORBIDDEN_CDP_PORTS`) are enforced across layers. |

---

## Configuration (Environment Variables)

| Variable | Default | Purpose |
|---|---|---|
| `UACT_PORT` | `19470` | Local daemon HTTP/WS port on `127.0.0.1` |
| `UACT_RUNTIME_DIR` | `<repo>/.runtime` | Directory for `gateway.json`, `audit.jsonl`, `daemon.log` |
| `UACT_EXT_ID` | `ahohppnjecoeflellnkbbbhkpfmpcgdd` | Override pinned Chrome extension ID (32-char `[a-p]`) |
| `UACT_EXT_CONFIG_FILE` | `<repo>/ext/config.local.json` | Override auto-generated extension pairing config path |
| `UACT_UPLOAD_ROOTS` | OS tmpdir, `~/.uact/uploads`, CWD | Path-delimiter-separated (`;` Win / `:` POSIX) whitelist for file uploads & screenshots |
| `UACT_FORBIDDEN_URL_HOSTS` | `gemini.google.com,bard.google.com` | Extra comma-separated hostnames to block (merged with defaults) |
| `UACT_ALLOWED_CDP_PORTS` | `9222,9332,9444,9445,9446` | Comma-separated raw CDP port allowlist |
| `UACT_FORBIDDEN_CDP_PORTS` | `9223` | Extra comma-separated CDP ports permanently blocked |
| `UACT_ALLOWED_APPS` | `notepad` (Win) / opt-in (Linux) | Whitelist for desktop `uact launch` (`alias=/abs/path`, `;` Win / `:` POSIX) |
| `UACT_ADB_PATH` / `UACT_ADB_ALLOWED_PACKAGES` | Auto-discovered `adb` / unrestricted | Override `adb` absolute path or restrict launchable Android packages ([`docs/ANDROID.md`](./docs/ANDROID.md)) |
| `UACT_OCR_ENGINE` / `UACT_OCR_LANG` | `auto` / engine default | Select OCR engine (`auto\|rapidocr\|winrt\|tesseract`) & language hint ([`docs/OCR.md`](./docs/OCR.md)) |

---

## Testing

```bash
npm test
# or
node --test test/unit.test.mjs test/v25.test.mjs test/linux.test.mjs test/adb.test.mjs test/ocr.test.mjs
```

All **80 offline unit tests** run in ~3s with zero external dependencies (covering RFC 6455 framing, mutual HMAC handshake, multi-frame AX diffing, password redaction, human biometrics & `drag`, passive challenge detection, lock-free ownership / `wait-human`, HUD isolation, `verify` tri-state assertions, `render-video` guards, native Windows UIA & Linux X11/Wayland/AT-SPI2 desktop hardening, Android `adb:` XML redaction & security guards, 3-engine local OCR / `click_ocr` isolation, and CLI validation).

Optional local live-browser benchmarks included:
- [`test/bench6.html`](./test/bench6.html) + [`test/e2e-bench.mjs`](./test/e2e-bench.mjs) — 6-challenge web automation benchmark.
- [`test/stealth-bench.html`](./test/stealth-bench.html) — behavioral biometrics (`mousemove`/`keydown`/`keyup`/`wheel`/`drag`), `Runtime.enable` getter trap, and password redaction bench.

---

## Acknowledgments & Design Inspiration

uact's architecture was inspired by excellent prior work in the AI browser and desktop automation ecosystem:

- **[Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp)** — inspired our semantic Accessibility Tree snapshot representation and stable element reference design for token-efficient LLM interaction.
- **[Google Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)** — inspired our deep Chrome DevTools Protocol (CDP) page interaction, frame inspection, and diagnostic workflows.
- **`cua-driver` & Windows UI Automation (UIA)** — inspired our background, accessibility-first desktop window control architecture and process/elevation safety isolation boundaries. *(Note: uact's Windows desktop engine is 100% independently implemented from scratch on top of built-in Windows .NET `UIAutomationClient` and Win32 APIs in `lib/win-uia.ps1` and `lib/win-bridge.mjs`, with zero external binary dependencies.)*

---

## License

MIT © 2026 **ShipFirst (跑通再说)** — see [LICENSE](./LICENSE).
