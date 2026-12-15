# uact on Linux

`uact` maintains **0 npm dependencies** and **0 bundled binaries** on Linux (`Node.js >= 20` only). Browser automation (`ext:` / `cdp:`) and `render-video` work out of the box once Chrome/Chromium/Brave/Edge (and `ffmpeg` for `render-video`) are installed, while the native Linux desktop channel (`lin:<wid>`) binds directly to standard Linux session utilities with graceful degradation.

---

## 1. Install & Global CLI (`npm link`)

```bash
git clone https://github.com/hibyezero/uact.git
cd uact
chmod +x uact.mjs uactd.mjs
npm link
```

Verify installation:

```bash
uact --help
npm test
```

If installed globally into a read-only prefix (such as `/usr/local/lib/node_modules/uact`), `uact` automatically falls back to `$XDG_RUNTIME_DIR/uact` or `$XDG_STATE_HOME/uact` (`~/.local/state/uact`) for `gateway.json`, `aliases.json`, `audit.jsonl`, and `daemon.log`. When `ext/` is also read-only, `uactd` degrades gracefully by writing the extension bootstrap config to `<runtimeDir>/ext-config.local.json` instead of failing startup (if you load the unpacked Chrome extension from a writable copy, point `UACT_EXT_CONFIG_FILE` to that copy's `config.local.json`). You can always override the runtime directory explicitly:

```bash
export UACT_RUNTIME_DIR="$HOME/.uact/runtime"
# Optional: custom writable path for Chrome extension config
export UACT_EXT_CONFIG_FILE="$HOME/.uact/ext/config.local.json"
```

POSIX security permissions enforced automatically by `uactd`:
- `.runtime` directory: `0700`
- `gateway.json`, `aliases.json` & `ext/config.local.json` (or `<runtimeDir>/ext-config.local.json`): `0600` (prevents other local users from reading loopback Bearer/HMAC tokens)

---

## 2. Optional System Packages

Install only what you need for your workflow:

### Ubuntu / Debian

```bash
# Browser & render-video
sudo apt update
sudo apt install -y chromium-browser ffmpeg   # or google-chrome-stable

# X11 desktop control & screenshots
sudo apt install -y wmctrl xdotool scrot imagemagick

# Wayland desktop control & screenshots
sudo apt install -y ydotool grim

# Semantic accessibility control tree (AT-SPI2)
sudo apt install -y python3-pyatspi at-spi2-core
```

### Arch Linux

```bash
# Browser & render-video
sudo pacman -S --needed chromium ffmpeg

# X11 desktop control & screenshots
sudo pacman -S --needed wmctrl xdotool scrot imagemagick

# Wayland desktop control & screenshots
sudo pacman -S --needed ydotool grim

# Semantic accessibility control tree (AT-SPI2)
sudo pacman -S --needed python-atspi at-spi2-core
```

### Fedora

```bash
# Browser & render-video
sudo dnf install -y chromium ffmpeg-free

# X11 desktop control & screenshots
sudo dnf install -y wmctrl xdotool scrot ImageMagick

# Wayland desktop control & screenshots
sudo dnf install -y ydotool grim

# Semantic accessibility control tree (AT-SPI2)
sudo dnf install -y python3-pyatspi at-spi2-core
```

---

## 3. X11 vs Wayland

`uactd` auto-detects the active session via `XDG_SESSION_TYPE`, `WAYLAND_DISPLAY`, and `DISPLAY`:

| Capability | X11 (`DISPLAY`) | Wayland (`WAYLAND_DISPLAY`) |
| --- | --- | --- |
| Window listing | `wmctrl -lpG` (fallback: `xdotool search`) | `wmctrl -lpG` when XWayland is present |
| Semantic UI tree (`snap`) | `python3` + `pyatspi` (AT-SPI2) | `python3` + `pyatspi` (AT-SPI2) |
| Pointer & keyboard (`act`) | `xdotool` | `ydotool` (requires running `ydotoold` daemon) |
| Screenshots (`shot`) | `import` (ImageMagick) / `scrot` / `gnome-screenshot` | `grim` / `gnome-screenshot` |

Notes for Wayland:
- `ydotool` requires `ydotoold` running with access to `/dev/uinput` (`sudo systemctl enable --now ydotool` or user udev rule).
- Wayland compositors restrict cross-window introspection and synthetic window activation by design. When `wmctrl` is unavailable on pure Wayland, browser automation (`ext:` / `cdp:`) continues unaffected.

Notes for AT-SPI2 (`snap`):
- If `python3-pyatspi` is missing or accessibility bus is disabled, `uact snap lin:<wid>` degrades gracefully to `window_coordinate_fallback` mode (window bounds + screenshot + coordinate clicks).
- Nodes with role `password-text` are automatically redacted to `[REDACTED]`.
- To enable AT-SPI2 in environments where it is off by default, set `GTK_MODULES=gail:atk-bridge` or `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`.

---

## 4. Desktop Usage Examples (`lin:<wid>`)

```bash
# Start daemon
uact daemon start

# List windows, ext tabs, and CDP targets
uact targets

# Snapshot a Linux window's AT-SPI2 tree (supports --since latest)
uact snap lin:0x04600003
uact snap lin:0x04600003 --since latest

# Click by token or coordinates, fill/type secrets from env (zero echo, passed via stdin — never argv)
uact click lin:0x04600003 l1:3
export MY_PASSWORD="secret"
uact fill lin:0x04600003 l1:4 --from-env MY_PASSWORD
# Also supported inside --steps JSON for fill, set_value, type, and type_text:
uact act lin:0x04600003 --steps '[{"op":"set_value","elementToken":"l1:4","fromEnv":"MY_PASSWORD"}]'
uact act lin:0x04600003 --steps '[{"op":"type_text","fromEnv":"MY_PASSWORD"}]'

# Capture window screenshot
uact shot lin:0x04600003 /tmp/window.png
```

---

## 5. Headless / Server / Container Mode

When neither `DISPLAY` nor `WAYLAND_DISPLAY` is set (SSH session, Docker container, CI runner):
- `uactd` starts normally without failing.
- `GET /health` reports:
  ```json
  "desktop": { "enabled": false, "platform": "linux", "reason": "no_display" }
  ```
- Browser extension bridge (`ext:`), CDP (`cdp:`), and `uact render-video` remain 100% functional.
- To disable the desktop channel explicitly even in a GUI session, pass `--browser-only`:
  ```bash
  uact daemon start --browser-only
  ```
- When running `render-video` as `root` inside a container, `--no-sandbox` is appended automatically (or set `UACT_NO_SANDBOX=1`).
