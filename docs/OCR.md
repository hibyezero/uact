# Local OCR (`uact ocr` & `click_ocr`)

`uact` includes a **zero-bundled local OCR channel** across all four target types (`ext:` / `cdp:`, `win:`, `lin:`, and `adb:`) as well as direct local image files — strictly preserving **0 npm dependencies**, **0 bundled model weights**, and **0 external binaries**.

When no local OCR engine is installed, `uactd` starts normally and all non-OCR features remain unaffected; `/ocr` and `click_ocr` return a structured `ocr_unavailable` error with a one-line install hint.

---

## Engine Auto-Detection & Fallback Chain

By default (`UACT_OCR_ENGINE=auto`), `uact` probes available local engines in priority order and caches the probe result for `/health`:

1. **`rapidocr` (Preferred, cross-platform)** — Uses system Python (`python3` / `python`, or strict absolute override `UACT_PYTHON_PATH`) with `rapidocr_onnxruntime`. High accuracy for CJK + English UI text.
   ```bash
   pip install rapidocr-onnxruntime
   ```
2. **`winrt` (Windows 10/11 built-in fallback)** — Uses the native OS `Windows.Media.Ocr.OcrEngine` via `powershell.exe -NoProfile -NonInteractive`. Zero downloads required when an OS language pack is installed. Note: WinRT `OcrLine` does not expose per-line confidence scores, so `confidence` is reported as `1.0`.
3. **`tesseract` (Linux / macOS / universal fallback)** — Uses system `tesseract` (`--oem 1 --psm 6 tsv`, or strict absolute override `UACT_TESSERACT_PATH`) and merges same-line word boxes into line blocks.
   ```bash
   # Debian / Ubuntu
   sudo apt install tesseract-ocr tesseract-ocr-chi-sim
   # macOS
   brew install tesseract
   ```

### Environment Variables

| Variable | Description |
| --- | --- |
| `UACT_OCR_ENGINE` | `auto` (default), `rapidocr`, `winrt`, or `tesseract` |
| `UACT_OCR_LANG` | Optional language hint (e.g. `zh-Hans-CN` for WinRT, `chi_sim+eng` for Tesseract) |
| `UACT_PYTHON_PATH` | Strict absolute path to a Python executable for RapidOCR |
| `UACT_TESSERACT_PATH` | Strict absolute path to the `tesseract` executable |

---

## CLI Usage

### Read Text & Coordinates (`uact ocr`)

```bash
# Browser tab (ext: or cdp:)
uact ocr ext:abc123:42 --query "Submit|Confirm" --min-score 0.5

# Windows / Linux native window
uact ocr win:1234:567890 --foreground --engine winrt
uact ocr lin:0x02400007 --engine tesseract --lang eng

# Android device
uact ocr adb:emulator-5554 --max 40 --json

# Direct local image file (validated against allowed roots & symlink guards)
uact ocr ./screen.png --engine rapidocr
```

Compact text output (token-efficient, similar to `uact snap`):

```text
ocr_engine=rapidocr image=1280x720 blocks=2/12
[0] "Submit" @(640,420) box=[610,404,60,32] conf=0.98
[1] "Confirm" @(760,420) box=[720,404,80,32] conf=0.95
```

### Click by Recognized Text (`act` -> `click_ocr`)

Use `click_ocr` inside `uact act` to capture a transient screenshot, locate the matching text block center `(cx, cy)`, and click via the active channel:

```bash
# Browser with human Bezier trajectory + DOM hit-test
uact act ext:abc123:42 --human --steps '[{"op":"click_ocr","text":"Submit","index":0,"exact":false,"minScore":0.5}]'

# Windows / Linux desktop (automatically maps window-relative OCR coords to screen coords)
uact act win:1234:567890 --foreground --steps '[{"op":"click_ocr","text":"Save","exact":true}]'

# Android device
uact act adb:emulator-5554 --steps '[{"op":"click_ocr","text":"Allow","minScore":0.6}]'
```

If no block matches (or `index` exceeds the number of matches), `uact` returns HTTP `404` with error code `ocr_text_not_found`.

---

## Security & Privacy Guarantees

- **Zero Shell Execution**: All engine invocations use `execFile` with argument arrays (`python -X utf8 -c ...`, `tesseract ... tsv`) or child environment variables for WinRT PowerShell (`UACT_OCR_IMG`), preventing shell and quote injection.
- **Anti-CWD Hijacking**: Executable discovery rejects relative `PATH` segments, requires strict absolute paths for `UACT_PYTHON_PATH` / `UACT_TESSERACT_PATH`, strips CWD from Python `sys.path` with `PYTHONSAFEPATH=1`, and runs OCR subprocesses from a safe working directory.
- **Transient Screenshots Always Deleted**: Gateway-captured screenshots are isolated in `<runtimeDir>/ocr-tmp/ocr-tmp-<uuid>.png` (directory `0o700`, file `0o600` on POSIX, never writable/readable via external `/shot`, `/snap`, or `/ocr { imagePath }`), unconditionally unlinked in `finally` blocks (with Windows `EBUSY` retry), and swept on daemon startup and shutdown.
- **Zero Page-Text Audit Leakage**: `audit.jsonl` records only `{ route, target, engine, blocks, durationMs, ok, errorCode }` — recognized text and queries are never written to audit logs.
- **ReDoS & Path Guards**: `--query` enforces length caps and rejects nested/polynomial backtracking regexes (`((a+))+$`, `((?:a+))+$`, `(a?)+`); local file OCR blocks NUL bytes, Windows UNC/device paths, symbolic links, private `.runtime/` access, and performs lexical allowed-root validation before any disk I/O to eliminate existence oracles.
