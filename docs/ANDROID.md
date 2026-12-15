# Android Automation (`adb:` Channel)

`uact` supports native Android device and emulator automation via the `adb:<serial>` target channel with **zero npm dependencies** and **zero external binaries** beyond the standard Android SDK `adb` executable.

If `adb` is not installed or no online device is connected, `uactd` degrades gracefully (`adb.enabled: false` in `/health`) without affecting `ext:`, `cdp:`, or `win:` targets.

---

## Quick Start

### 1. Prerequisites

Install Android Platform-Tools (`adb`) and ensure `adb` is in your `PATH`, or point `UACT_ADB_PATH` to the `adb` binary:

```bash
export UACT_ADB_PATH=/path/to/platform-tools/adb   # optional override
```

### 2. Connect a Device (USB or Wireless ADB)

**USB Debugging**
1. Enable **Developer options** and **USB debugging** on the Android device.
2. Connect via USB and accept the RSA debugging authorization prompt on the device.

**Wireless ADB (Android 11+ or `adb tcpip`)**
```bash
# Pair once (Android 11+ Wireless debugging)
adb pair <device-ip>:<pair-port>

# Connect
adb connect <device-ip>:5555
```

Verify `uact` detects your device:
```bash
node uact.mjs daemon start
node uact.mjs targets
```

Example output:
```text
ANDROID_DEVICES (1):
  adb:emulator-5554  model=sdk_gphone64_x86_64 product=sdk_gphone64_x86_64 transport=1
```

---

## Target Format

`adb:<serial>`

Examples:
- `adb:emulator-5554`
- `adb:R58M40ABCDE`
- `adb:192.168.1.50:5555`

Only devices in `device` state are actionable. Devices in `offline`, `unauthorized`, or `no_permissions` state are listed under `androidUnavailable` and rejected with clear diagnostics if targeted.

---

## Supported Commands

### Snapshot (`snap`)

Captures the live Android UI hierarchy via `uiautomator dump` (streaming `/dev/tty` with automatic fallback to `/sdcard/window_dump.xml` + cleanup) and compacts it into semantic `a<rev>:<idx>` refs:

```bash
node uact.mjs snap adb:emulator-5554
node uact.mjs snap adb:emulator-5554 --forms
node uact.mjs snap adb:emulator-5554 --query "Sign In|Email" --max 50
node uact.mjs snap adb:emulator-5554 --tail --max 30
node uact.mjs snap adb:emulator-5554 --since latest
```

### Screenshot (`shot`)

Captures a PNG screenshot directly via `adb exec-out screencap -p` into an allowed output path (OS temp directory, current working directory, `~/.uact`, or `UACT_UPLOAD_ROOTS`):

```bash
node uact.mjs shot adb:emulator-5554 ./screen.png
```

### Actions (`click`, `fill`, `key`, `scroll`, `drag`, `launch`, `act`)

```bash
# Tap by ref (or --human for randomized 30%–70% inner-box tap point)
node uact.mjs click adb:emulator-5554 a1:5 --human
node uact.mjs click adb:emulator-5554 --x 540 --y 1200

# Fill text or inject secrets from local environment variables
node uact.mjs fill adb:emulator-5554 a1:3 "alice@example.com"
node uact.mjs fill adb:emulator-5554 a1:4 --from-env DEMO_PASSWORD

# Hardware / navigation keys (Back, Home, Enter, Tab, KEYCODE_...)
node uact.mjs key adb:emulator-5554 Back

# Scroll & Drag (distance-adaptive swipe duration curve)
node uact.mjs scroll adb:emulator-5554 600 --human
node uact.mjs drag adb:emulator-5554 a1:2 a1:8 --human

# Launch an app by package name or explicit Component
node uact.mjs launch adb:emulator-5554 com.android.settings
node uact.mjs launch adb:emulator-5554 com.android.settings/.Settings

# Multi-step atomic batch with post-action diff observation
node uact.mjs act adb:emulator-5554 --steps '[
  {"op":"click","ref":"a1:3"},
  {"op":"fill","ref":"a1:3","value":"hello"},
  {"op":"key","key":"Enter"},
  {"op":"wait","ms":500}
]' --human --observe
```

### Non-ASCII / Unicode Input Note

Stock Android `adb shell input text` only accepts printable ASCII characters. When non-ASCII text (such as CJK characters or emoji) is provided:
- By default, `uact` rejects the step with `unsupported_non_ascii` rather than silently dropping characters.
- If [ADBKeyboard](https://github.com/senzhk/ADBKeyBoard) is active on the device, set `UACT_ADB_IME=adbkeyboard` (or pass `"ime": "adbkeyboard"` on the step) to dispatch `am broadcast -a ADB_INPUT_B64 --es msg <base64>`.

---

## Security Model

1. **No shell interpolation on host**: Every `adb` invocation uses `spawn` with `shell: false` and explicit argument arrays. Target serials, keycodes, package names, and coordinates are strictly validated before execution.
2. **Device-side shell quoting**: `fill` values are POSIX-single-quoted (`'` escaped as `'\''`, spaces mapped to `%s`) before being passed to `adb shell input text`, preventing `/system/bin/sh` metacharacter injection on the device.
3. **Password node redaction**: Any UI node with `password="true"` is unconditionally redacted in snapshots as `[value="[REDACTED]" ... protected]`; plaintext password characters never appear in snapshot output.
4. **Secret injection (`--from-env`)**: Secrets passed via `--from-env <ENV_VAR>` or `fromEnv` are resolved locally and returned with `redacted: true`, without echoing plaintext values in responses or audit logs.
5. **Package launch validation & optional allowlist**: `launch` validates strict Android package / component syntax and supports an optional `UACT_ADB_ALLOWED_PACKAGES` allowlist (`comma` or `semicolon` separated).
6. **Per-device serialization**: All `snap`, `shot`, and `act` requests for a given `adb:<serial>` are serialized through `KeyedMutex` (`adb:<serial>`), preventing concurrent UI Automator dumps or interleaved touch events on the same device.
7. **Screenshot path confinement**: Output paths are validated against `validateScreenshotOutPath` (blocking arbitrary system paths and non-`.png` extensions).
