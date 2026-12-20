<p align="center">
  <img src="./assets/logo.png" alt="ShipFirst Logo" width="96" />
</p>

<h1 align="center">uact</h1>

<p align="center">
  <strong>Let AI collect lists and reuse workflows in the Chrome or Edge tabs you authorize.</strong><br />
  <sub>Built by <strong>ShipFirst / 跑通再说</strong> — <em>Ship first, talk later.</em></sub>
</p>

<p align="center">
  English | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/hibyezero/uact/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/version-2.11.0-0ea5e9.svg" alt="v2.11.0" />
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933.svg" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/external%20binaries-0-brightgreen.svg" alt="Zero External Binaries" />
  <img src="https://img.shields.io/badge/manifest-MV3-4285F4.svg" alt="Chrome MV3" />
</p>

---

uact connects to your existing browser through an extension. Use the CLI for scripts or opt into browser tools in your MCP client. Inspect the page and confirm the target before filling forms, uploading files or reusing a verified workflow.

## Get started

Use Node.js 20+ and Chrome 125+ or a compatible Edge release. Run this command from the project root. No npm dependencies are required.

```sh
node uact.mjs setup
```

[Setup](./SETUP.md) · [List collection](./COLLECTION.md) · [Browser MCP](./BROWSER-MCP.md) · [Reusable workflows](./FLOW.md) · Guides in Chinese

First-time setup defaults to browser-only mode and leaves an existing gateway running. If disconnected, open `chrome://extensions` or `edge://extensions` in the intended profile, review permissions and load `ext/` unpacked. The extension uses your existing session without requiring a browser debugging port.

```sh
node uact.mjs doctor
node uact.mjs --help
```

### Choose CLI or MCP

The CLI exposes the full command set for direct use and scripts. MCP runs over stdio on demand. Its startup arguments determine which tools the client sees.

| Mode | Available tools |
| --- | --- |
| Default collection (5) | `uact_start`, `uact_step`, `uact_status`, `uact_rows`, `uact_finish` |
| `--browser --pin-instance` (13 total) | Keeps the five above and adds `uact_open`, `uact_snapshot`, `uact_scroll`, `uact_click`, `uact_close`, `uact_fill`, `uact_upload`, `uact_flow` |

**For list collection**, use the default mode. Create a trusted local `./recipes` directory and save `catalog.json` using the [recipe guide](./COLLECTION.md). Replace `demoChrome` with a verified instance ID or alias. The first command collects directly. The second returns settings for default MCP registration.

```sh
node uact.mjs collect --instance demoChrome --workspace ./recipes --job catalog --json
node uact.mjs doctor --instance demoChrome --workspace ./recipes --json
```

`collect` opens a new background tab and saves batches next to the recipe. A row limit can yield exit code 0 with partial results. Check `complete` and `reason`.

**For browser actions**, configure permitted pages under `pages/` in the workspace using the [browser MCP guide](./BROWSER-MCP.md). Then generate browser mode settings.

```sh
node uact.mjs doctor --instance demoChrome --workspace ./recipes --browser --json
```

`doctor` leaves client settings untouched. Verify the instance and workspace, then register the returned `mcp.command` and `mcp.args` in a trusted client. Starting `uact mcp` in browser mode directly requires the actual instance ID and both `--browser --pin-instance`. The optional `--upload-dir` enables file selection subject to page configuration and gateway upload restrictions. Without it, the upload tool remains listed but cannot select a file.

Read a snapshot to check the account and target. Confirm each click, edit, file selection or flow learn/run with the user before passing `confirm: true`. A page may transmit data immediately. Stop if the UI changes or the result is uncertain.

### Reuse checked page actions

Inspect the authorized extension tab and account before choosing steps. `flow learn` executes the steps and saves them after verification. Filling requires fresh confirmation. `snap --flows` and `flow match` suggest matches only. Select a name with `flow run`. Stop on UI changes and use `flow repair` for read-only validation and versioned repair. Investigate uncertain results before any retry. See [FLOW.md](./FLOW.md).

## Optional capabilities

For Windows or Linux desktop control, use `node uact.mjs setup --desktop` on first startup. The CLI also supports Android ADB, local OCR and `render-video`. On Windows, set `UACT_RENDER_TMP_DIR` and the video output to a writable drive other than C, which is restricted by default.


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
| **Files and ports** | Uploads use `UACT_UPLOAD_ROOTS`. Screenshots also allow OS temp, the working directory and `~/.uact`. The private runtime is protected. CDP port 9223 is blocked. |

---

## Configuration (Environment Variables)

| Variable | Default | Purpose |
|---|---|---|
| `UACT_PORT` | `19470` | Local daemon HTTP/WS port on `127.0.0.1` |
| `UACT_RUNTIME_DIR` | `<repo>/.runtime` | Directory for `gateway.json`, `audit.jsonl`, `daemon.log` |
| `UACT_EXT_CONFIG_FILE` | `<repo>/ext/config.local.json` | Override auto-generated extension pairing config path |
| `UACT_UPLOAD_ROOTS` | OS tmpdir, `~/.uact/uploads` | Path-delimiter-separated (`;` Win / `:` POSIX) whitelist for file uploads & screenshots |
| `UACT_FORBIDDEN_URL_HOSTS` | `gemini.google.com,bard.google.com` | Extra comma-separated hostnames to block (merged with defaults) |
| `UACT_ALLOWED_CDP_PORTS` | `9222,9332,9444,9445,9446` | Comma-separated raw CDP port allowlist |
| `UACT_ALLOWED_APPS` | `notepad` (Win) / built-in app list (Linux) | Whitelist for desktop `uact launch` (`alias=/abs/path`, `;` Win / `:` POSIX) |
| `UACT_ADB_PATH` / `UACT_ADB_ALLOWED_PACKAGES` | Auto-discovered `adb` / unrestricted | Override `adb` absolute path or restrict launchable Android packages ([`docs/ANDROID.md`](./docs/ANDROID.md)) |
| `UACT_OCR_ENGINE` / `UACT_OCR_LANG` | `auto` / engine default | Select OCR engine (`auto\|rapidocr\|winrt\|tesseract`) & language hint ([`docs/OCR.md`](./docs/OCR.md)) |

---

## Testing

Install Python 3 on PATH as `python` for the AT-SPI fixture. RapidOCR smoke coverage depends on the local installation.

```bash
npm test
# or
node --test --test-concurrency=1 test/adb.test.mjs test/browser-actions.test.mjs test/browser-mcp.test.mjs test/collection.test.mjs test/flow.test.mjs test/linux.test.mjs test/observe-opts.test.mjs test/ocr.test.mjs test/setup.test.mjs test/unit.test.mjs test/v25.test.mjs test/v28-micro.test.mjs
```

Optional `test/e2e-collection.mjs` requires Windows, installed Chrome and a writable temporary directory. It uses an isolated profile and a local mock gateway.

Optional local live-browser benchmarks included:
- [`test/bench6.html`](./test/bench6.html) + [`test/e2e-bench.mjs`](./test/e2e-bench.mjs) — 6-challenge web automation benchmark.
- [`test/stealth-bench.html`](./test/stealth-bench.html) — behavioral biometrics (`mousemove`/`keydown`/`keyup`/`wheel`/`drag`), `Runtime.enable` getter trap, and password redaction bench.

---

## Design references

- [jackwener/BrowserMCP](https://github.com/jackwener/BrowserMCP) informed how we assign tabs to sessions and clean them up, how clients discover tools, and how `setup` guides first use.
- [jackwener/Kaze](https://github.com/jackwener/Kaze) inspired the idea of saving and reusing workflows by site.

In uact, you explicitly choose which actions to save. Matching only suggests a workflow. After a site changes, uact verifies the repair and saves a separate version. Neither project is embedded in uact.

---

## License

MIT © 2026 **ShipFirst (跑通再说)** — see [LICENSE](./LICENSE).
