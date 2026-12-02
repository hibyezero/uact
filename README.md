<p align="center">
  <img src="./assets/logo.png" alt="ShipFirst Logo" width="96" />
</p>

<h1 align="center">uact</h1>

<p align="center">
  <strong>Zero-Port Chrome/Edge Extension Bridge + Native Windows Desktop UIA CLI for AI Agents</strong><br />
  <sub>Built by <strong>ShipFirst / 跑通再说</strong> — <em>Ship first, talk later.</em></sub>
</p>

<p align="center">
  English | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/hibyezero/uact/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933.svg" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/external%20binaries-0-brightgreen.svg" alt="Zero External Binaries" />
  <img src="https://img.shields.io/badge/manifest-MV3-4285F4.svg" alt="Chrome MV3" />
</p>

---

**uact** lets AI coding agents (Claude Code, Cursor, Codex, Antigravity, OpenClaw, etc.) drive both your **real Chrome / Edge tabs** (without launching a separate browser or exposing `--remote-debugging-port`) and **native Windows desktop windows** (via a built-in, self-developed Windows UI Automation engine) — **100% self-developed with zero third-party npm dependencies and zero external binaries**, featuring semantic accessibility diffs, human-paced batch filling, and strict security boundaries.

---

## Why a Zero-Port Extension Bridge?

Traditional browser automation (Playwright / Puppeteer / raw CDP) forces an awkward trade-off for local AI agents:
- Launching a fresh browser profile loses all existing logins and extensions.
- Starting your daily browser with `--remote-debugging-port=9222` exposes **every single tab** on localhost to any local process.

**uact takes a different path:**
1. A tiny MV3 extension (`ext/`) connects outbound to a local daemon (`uactd`) over loopback WebSocket with **mutual HMAC-SHA256 authentication**.
2. The extension is **hard-scoped to a single `"UACT"` TabGroup**. Your banking, email, and other daily tabs are completely invisible to the agent.
3. All DOM snapshots run through Chrome's Accessibility Tree with `InlineTextBox` stripping, `--forms` / `--frame` filtering, and `--since latest` semantic diffs — keeping context windows lean.

---

## Benchmark Highlights

Measured on real-world browser workflows:

| Metric | uact v2 (`--forms` + batch `act --human`) | Traditional Step-by-Step Browser Agent |
|---|---|---|
| **27-field PlatoForms complex form** (iframe + radios + checkboxes + file upload + date/phone pickers) | **27–29s** pure human fill (**37s** end-to-end incl. upload, submit & 5 screenshots) | ~3–4 minutes (skipped upload) |
| **Token consumption per workflow** | **80%+ reduction** (`--forms`, `--frame`, `--since latest`, `--observe`) | Full DOM / screenshot every turn |
| **Browser startup & login friction** | **Zero** — reuses your live Chrome/Edge session | Relaunch profile or open global debug port |
| **Third-party runtime dependencies & external binaries** | **0** (100% self-developed Node.js >= 20 + MV3 JS + native Windows .NET UIA/Win32) | Hundreds of MB (browser binaries + external drivers + deps) |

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
# - Windows: enables BOTH browser extension bridge + native UIA desktop engine out of the box
# - macOS / Linux: automatically runs in browser-only mode without error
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

# Execute a human-paced batch and observe only newly revealed fields
node uact.mjs act ext:<instId>:<tabId> --human --observe --steps '[
  {"op":"fill","ref":"b..._1:12","value":"Ada Lovelace"},
  {"op":"click","ref":"b..._1:24"},
  {"op":"wait_text","text":"Submitted|Thank you","failText":"Field is Required|Invalid","timeoutMs":10000}
]'

# (Windows) Native UIA desktop control — zero external binaries, background-first via UIA patterns
node uact.mjs launch notepad
node uact.mjs snap win:<pid>:<hwnd>
node uact.mjs fill win:<pid>:<hwnd> w1:3 "Hello from native UIA"
node uact.mjs snap win:<pid>:<hwnd> --since latest
```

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
| **File & Domain Guards** | Upload & screenshot paths are canonicalized (`fs.realpathSync`) and restricted to allowed roots (`UACT_UPLOAD_ROOTS`, OS tmpdir, CWD, `~/.uact`). Blocked hosts (`UACT_FORBIDDEN_URL_HOSTS`) and blocked CDP ports (`UACT_FORBIDDEN_CDP_PORTS`) are enforced across layers. |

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
| `UACT_ALLOWED_APPS` | `notepad` (`C:\Windows\System32\notepad.exe`) | Semicolon-separated Windows `alias=C:\abs\path.exe` whitelist for `uact launch` |

---

## Testing

```bash
npm test
# or
node --test test/unit.test.mjs
```

All 22 unit tests run offline in ~1.5s with zero external dependencies (covering RFC 6455 framing, mutual HMAC handshake, multi-frame AX diffing, native desktop UIA snapshot diffing, `--forms`/`--frame`/`--tail`, upload/screenshot path guards, extension VM security checks, and CLI argument validation).

An optional 6-challenge local browser benchmark is included at [`test/bench6.html`](./test/bench6.html) and [`test/e2e-bench.mjs`](./test/e2e-bench.mjs).

---

## Acknowledgments & Design Inspiration

uact's architecture was inspired by excellent prior work in the AI browser and desktop automation ecosystem:

- **[Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp)** — inspired our semantic Accessibility Tree snapshot representation and stable element reference design for token-efficient LLM interaction.
- **[Google Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)** — inspired our deep Chrome DevTools Protocol (CDP) page interaction, frame inspection, and diagnostic workflows.
- **`cua-driver` & Windows UI Automation (UIA)** — inspired our background, accessibility-first desktop window control architecture and process/elevation safety isolation boundaries. *(Note: uact's Windows desktop engine is 100% independently implemented from scratch on top of built-in Windows .NET `UIAutomationClient` and Win32 APIs in `lib/win-uia.ps1` and `lib/win-bridge.mjs`, with zero external binary dependencies.)*

---

## License

MIT © 2026 **ShipFirst (跑通再说)** — see [LICENSE](./LICENSE).
