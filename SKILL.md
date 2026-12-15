---
name: uact-browser-desktop
description: "100% self-developed, zero-dependency, zero-bundled-binary Chrome/Edge extension bridge + native Windows UIA & Linux X11/Wayland/AT-SPI2 desktop + Android ADB + 3-engine local OCR CLI (uact v2.7) for AI agents. Handles stealth real-browser biometrics, isolated-world HUD cursor, lock-free human handoff (wait-human), rich-text editors, Closed Shadow DOM, OOPIF iframes, hidden file uploads, secret --from-env injection, drag gestures, passive challenge hints, semantic AX diffs, Android adb: control, local OCR (uact ocr / click_ocr), and offscreen HTML-to-MP4 rendering."
---

# uact v2.7 Agent Playbook (Browser + Windows/Linux Desktop + Android ADB + Local OCR)

**TL;DR**: `uact` is a 100% self-developed, zero-dependency, zero-bundled-binary Node.js (>=20) CLI (`uact ...` if linked via `npm link`, or `node <path-to-uact>/uact.mjs ...`) backed by a local daemon (`uactd`) that unifies:
- **Zero-port Chrome/Edge extension bridge (`ext:<instanceId>:<tabId>`)** — works inside your live browser profile without `--remote-debugging-port`, strictly scoped to tabs inside the `"UACT"` TabGroup, with isolated-world HUD cursor, lock-free human handoff (`wait-human`), realistic human biometrics (`--human --activate`), `--from-env` secret injection, and `verify` steady-state assertions.
- **Native Windows & Linux desktop engines (`win:<pid>:<hwnd>` / `lin:<wid>`)** — built-in Windows .NET UIA + Win32 on Windows and zero-dep X11/Wayland/AT-SPI2 bridge on Linux (gracefully degrades on headless servers). See [`docs/LINUX.md`](./docs/LINUX.md).
- **Android ADB channel (`adb:<serial>`)** — USB/wireless Android device & emulator control via standard `adb` (`snap`, `shot`, `click`, `fill`, `scroll`, `drag`, `launch`, `password="true"` redaction). See [`docs/ANDROID.md`](./docs/ANDROID.md).
- **Zero-bundle 3-engine local OCR (`uact ocr` & `click_ocr`)** — auto-probes RapidOCR → WinRT OCR → Tesseract across all four channels and local image files, with isolated transient screenshots and zero page-text audit logs. See [`docs/OCR.md`](./docs/OCR.md).

---

## 1. Safety Guardrails (Stop on Trigger)

- **Default Protected Targets**: Forbidden hosts configured via `UACT_FORBIDDEN_URL_HOSTS` (default: `gemini.google.com`, `bard.google.com`) and forbidden CDP ports (`UACT_FORBIDDEN_CDP_PORTS`, default includes `9223`) are enforced at both gateway and extension layers.
- **Respect User Accounts**: Never click final irreversible actions (Publish / Send / Delete / Checkout / Pay) on live accounts unless the user explicitly approves.
- **Least Privilege Scope**: `ext:` can ONLY see tabs explicitly added to the `"UACT"` TabGroup (via toolbar icon click or `open-tab`). Never attempt to access ungrouped tabs.
- **Human Handoff for Verification Challenges**: If a page shows a CAPTCHA, slider, or 2FA prompt, pause immediately and ask the user to complete it, then resume cleanly via `snap --forms`.

---

## 2. Preflight & Target Discovery

```bash
# Check daemon health and connected browser extension instances
node <path-to-uact>/uact.mjs health

# List all authorized targets (WINDOWS=win:/lin: | EXT_PAGES=ext: | ANDROID_DEVICES=adb:)
node <path-to-uact>/uact.mjs targets
```

- **Ready criteria**: `health` prints `OK` with `ext=connected(N)` (`N >= 1`), and `EXT_PAGES` lists your target tab.
- **Troubleshooting**:
  - `unreachable` → Start the daemon: `node <path-to-uact>/uact.mjs daemon start` (on Windows interactive desktops, enables both browser + native UIA desktop channels with zero flags; on macOS/Linux, automatically runs browser-only; pass `--browser-only` if running inside an isolated Windows session with `0xC0000142`).
  - `ext=disconnected` → Load `<path-to-uact>/ext` via `chrome://extensions` (Developer Mode → Load unpacked). Starting `uactd` automatically writes `ext/config.local.json` for mutual HMAC pairing.
  - Target tab missing from `EXT_PAGES` → Click the UACT toolbar icon once on that tab to add it to the `"UACT"` TabGroup, or call `open-tab <url>`.

---

## 3. Browser Golden Workflow (`ext:` Targets)

```bash
# 1) (Optional) Open a managed tab inside the "UACT" TabGroup (add --active for 60Hz active compositor, --hud for isolated cursor overlay; manage browser aliases via `uact alias`)
node <path-to-uact>/uact.mjs open-tab https://example.com --hud --json
node <path-to-uact>/uact.mjs alias list

# 2) Capture a compact semantic AX snapshot (strips InlineTextBox noise; redacts password values to [REDACTED]; emits passive challenge_hint=<vendor> on anti-bot walls)
# Token-saving rule: use --forms for forms (cuts 80%+ tokens); use --frame iframe|main|<idx>|<substr> for multi-frame pages; use --since latest for incremental diffs
node <path-to-uact>/uact.mjs snap <extTarget> --forms --frame iframe --max 120
node <path-to-uact>/uact.mjs snap <extTarget> --query "textbox|button|Submit" --max 80
node <path-to-uact>/uact.mjs snap <extTarget> --tail --max 60
node <path-to-uact>/uact.mjs snap <extTarget> --since latest

# 3) Human-paced filling, clicking, dragging, and key input (prefer batching via act --steps-file for multi-field forms!)
# - Pass --activate on anti-bot sites with --human so Chrome lifts 1Hz background-tab throttling for full 60Hz Bezier paths
# - Use --from-env <ENV_VAR> (or "fromEnv" in act steps) for passwords/tokens so secrets never enter prompts or tool output
node <path-to-uact>/uact.mjs fill <extTarget> <ref> "Hello world" --human
node <path-to-uact>/uact.mjs fill <extTarget> <ref> --from-env SITE_PASSWORD --human
node <path-to-uact>/uact.mjs click <extTarget> <ref> --human --activate
node <path-to-uact>/uact.mjs key <extTarget> Enter --human
node <path-to-uact>/uact.mjs hotkey <extTarget> Control+a

# 4) Capture a clean native browser screenshot (skips AX capture automatically, zero extra tokens)
node <path-to-uact>/uact.mjs shot <extTarget> ./shot.png

# 5) Upload local files (intercepts hidden <input type="file"> without OS file dialogs; also supports --ref on visible inputs)
node <path-to-uact>/uact.mjs upload <extTarget> --trigger-ref <btnRef> --files /abs/path/to/file.png --human
node <path-to-uact>/uact.mjs upload <extTarget> --ref <fileInputRef> --files /abs/path/to/file.png --human

# 6) Read-only DOM verification & steady-state assertions (defaults to isolated world on ext:, zero Runtime.enable)
node <path-to-uact>/uact.mjs eval <extTarget> --expr "document.title" --json
node <path-to-uact>/uact.mjs verify <extTarget> --checks-json '[{"type":"text_contains","value":"Done"}]' --stable-samples 2 --json

# 7) Lock-free human handoff (when login/2FA/CAPTCHA or snap challenge_hint appears)
node <path-to-uact>/uact.mjs wait-human <extTarget> --reason "Complete verification" --until-text "Dashboard" --json

# 8) Clean up
# - Temporary tab created by open-tab:
node <path-to-uact>/uact.mjs close-tab <extTarget>
# - User's existing tab (keeps tab open, dismisses Chrome debugger banner):
node <path-to-uact>/uact.mjs detach <extTarget>
```

### High-Efficiency & Token-Saving Rules

1. **Map Once, Batch Execute**: After `snap --forms` (check `frame_list=[0:main(...), 1:...(N)]` in the header and lock the form iframe via `--frame 1`), write a JSON step list and run `act --steps-file` directly. Do NOT probe field by field with repeated `eval` or full `snap` calls.
2. **Split Batches at Dynamic Triggers + `--observe`**: Pack 6–8 independent short fields (or ≤3 long text blocks) per batch with `--timeout 55000`. Put controls that reveal conditional UI (radios, switches, cascading dropdowns, "Next" buttons) at the end of the batch and pass `--observe` — the daemon automatically inherits your last `--forms`/`--frame` filter and returns only `+` newly added controls (`no change` if unchanged).
3. **Wait with Built-in Ops + `failText` Fast-Fail**: Use `wait_gone` (e.g. `"Uploading"`) after file uploads and `wait_text` with `failText` (e.g. `"failText":"Field is Required|Invalid"`) after submission. Validation errors abort within ~200ms instead of waiting for timeouts. Never write external shell polling loops.
4. **Canvas / Icon / Custom Picker Fallbacks**:
   - Unlabeled icon or `<canvas>` → take one `shot`, inspect coordinates, and use `{"op":"click","x":120,"y":80}` (supports `--human`).
   - `readonly` date inputs or custom `[role=combobox]` → `fill` emits a `WARN`; switch to `click` to open the popup and click the matching `[option]` ref.
   - If clicking a button yields `no change` in `snap --since latest`, run `targets` to check whether a new tab opened in `EXT_PAGES`.
5. **Failure Diagnostics**:
   - Batch errors automatically include `[step #N op=... ref=...]`. Fix from that exact step without re-running completed steps.
   - `hit_mismatch` (exit `5`) → target is obscured by a modal/overlay or shifted; inspect with `snap` and dismiss the overlay first.
   - `stale_ref` (exit `5`) → frame reloaded or re-rendered; run `snap --forms` once to refresh refs.

---

## 4. Batch Step Schema Reference (`act --steps`)

Run `node <path-to-uact>/uact.mjs <cmd> --help` for full per-command help. On Windows PowerShell, prefer `--steps-file <path>` or `--stdin` for JSON payloads.

| Use Case | Minimal Step JSON | Notes |
|---|---|---|
| Handle `alert` / `confirm` / `beforeunload` | `[{"op":"dialog","accept":true}]` | Also accepts `"action":"accept"\|"dismiss"` and `"promptText"` |
| Navigate / Reload | `[{"op":"navigate","url":"https://..."}]` / `[{"op":"reload"}]` | Pauses cleanly with `pendingDialog` if `beforeunload` fires |
| Key / Hotkey | `[{"op":"key","key":"Enter"}]` / `[{"op":"hotkey","keys":["Control","a"]}]` | Browser keyboard events |
| Wait for text / disappearance | `[{"op":"wait_text","text":"Submitted\|Thank you","failText":"Required\|Invalid","timeoutMs":10000}]` / `[{"op":"wait_gone","text":"Uploading","timeoutMs":10000}]` | Pierces same-origin and OOPIF iframes; aborts in ~200ms on `failText` |
| Coordinate click (icons/canvas) | `[{"op":"click","x":640,"y":360}]` | Supports `--human` cubic Bezier trajectory |
| Click by OCR text (canvas/bitmap UI) | `[{"op":"click_ocr","text":"Submit","index":0,"exact":false,"minScore":0.5}]` | Works across `ext:`/`cdp:`/`win:`/`lin:`/`adb:`; returns `404 ocr_text_not_found` on miss |
| Human drag (sliders/sort/crop) | `[{"op":"drag","ref":"<ref>","dx":180,"dy":0}]` | Also supports `toRef`/`toSelector`/`{x1,y1,x2,y2}`; guarantees `mouseReleased` |
| Secret fill (zero LLM exposure) | `[{"op":"fill","ref":"<ref>","fromEnv":"MY_SECRET"}]` | Supports `fill`/`set_value`/`type`/`type_text`; never echoes secret (`redacted:true`) |
| Steady-state verify | `[{"op":"verify","checks":[{"type":"url_contains","value":"/done"}],"stableSamples":2}]` | Navigation-tolerant tri-state assertion |
| Scroll / Sleep | `[{"op":"scroll","deltaY":500}]` / `[{"op":"wait","ms":1000}]` | Single `wait` step max 10000ms |
| Desktop `win:` / `lin:` key input | `[{"op":"press_key","key":"Enter"}]` | Background delivery by default on Windows; pass `--foreground` if a native dialog requires focus |

---

## 5. Native Desktop Workflows (`win:` & `lin:` Targets)

On Windows interactive desktops, `uact` controls native windows via built-in `.NET UIAutomationClient` + Win32 APIs (`win:<pid>:<hwnd>`). On Linux, `uact` binds directly to X11/Wayland + AT-SPI2 (`lin:<wid>` / `lin:<pid>:<wid>`), with POSIX `0700`/`0600` hardening and graceful `no_display` fallback on headless servers ([`docs/LINUX.md`](./docs/LINUX.md)):

```bash
# Launch a whitelisted desktop app (configure via UACT_ALLOWED_APPS)
node <path-to-uact>/uact.mjs launch notepad

# Windows UIA snapshot (w<rev>:<idx>) & incremental diff
node <path-to-uact>/uact.mjs snap win:<pid>:<hwnd> --query "Edit|Button"
node <path-to-uact>/uact.mjs fill win:<pid>:<hwnd> w1:3 "Hello native UIA"
node <path-to-uact>/uact.mjs click win:<pid>:<hwnd> w1:4
node <path-to-uact>/uact.mjs snap win:<pid>:<hwnd> --since latest

# Linux X11/Wayland/AT-SPI2 snapshot & stdin-isolated secret fill
node <path-to-uact>/uact.mjs snap lin:0x04600003 --query "button|text"
node <path-to-uact>/uact.mjs act lin:0x04600003 --steps '[{"op":"fill","fromEnv":"APP_SECRET"}]'

# Terminate only PIDs launched by uact
node <path-to-uact>/uact.mjs kill <pid>
```

---

## 6. Android ADB Workflow (`adb:` Targets)

Control USB or wireless Android devices/emulators using standard `adb` with automatic `password="true"` redaction ([`docs/ANDROID.md`](./docs/ANDROID.md)):

```bash
# Compact uiautomator snapshot (a<rev>:<idx>) & incremental diff
node <path-to-uact>/uact.mjs snap adb:emulator-5554 --forms
node <path-to-uact>/uact.mjs snap adb:emulator-5554 --since latest

# Click / secret fill / scroll / drag / launch / shot
node <path-to-uact>/uact.mjs click adb:emulator-5554 a1:5 --human
node <path-to-uact>/uact.mjs fill adb:emulator-5554 a1:3 --from-env APP_PASSWORD
node <path-to-uact>/uact.mjs scroll adb:emulator-5554 600 --human
node <path-to-uact>/uact.mjs drag adb:emulator-5554 a1:2 a1:8 --human
node <path-to-uact>/uact.mjs launch adb:emulator-5554 com.android.settings
node <path-to-uact>/uact.mjs shot adb:emulator-5554 ./android.png
```

---

## 7. Zero-Bundle Local OCR (`uact ocr` & `click_ocr`)

Fallback cleanly to local OCR on canvas UIs, bitmaps, or unlabeled controls across all four channels (`ext:`/`cdp:`/`win:`/`lin:`/`adb:`) or direct image files (auto-probes RapidOCR → WinRT OCR → Tesseract; see [`docs/OCR.md`](./docs/OCR.md)):

```bash
# Read text blocks + center coordinates
node <path-to-uact>/uact.mjs ocr ext:<instId>:<tabId> --query "Submit|Confirm" --min-score 0.5
node <path-to-uact>/uact.mjs ocr ./screen.png --engine rapidocr

# Locate text & click directly inside act
node <path-to-uact>/uact.mjs act win:<pid>:<hwnd> --foreground --steps '[{"op":"click_ocr","text":"Save","exact":true}]'
node <path-to-uact>/uact.mjs act adb:emulator-5554 --steps '[{"op":"click_ocr","text":"Allow","minScore":0.6}]'
```

---

## 8. Offscreen Deterministic Video Rendering (`render-video`)

No daemon required, no desktop browser touched, zero Playwright dependency:

```bash
node <path-to-uact>/uact.mjs render-video ./animation.html --out ./out.mp4 --fps 24 --json
```
