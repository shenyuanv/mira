# Mira — Mirabox Stream Dock N4 Pro Toolkit & AI Agent Plugins

Personal toolkit, CLI, and custom StreamDock plugins for controlling a **Mirabox Stream Dock N4 Pro** across **macOS and Windows**, tailored for AI coding agent workflows (Antigravity `agy`, Codex, Claude, GitHub, and live exit IP/location).

---

## Hardware & App Overview
- **Device:** Mirabox Stream Dock **N4 Pro** (`VID 0x5548`, `PID 0x1008`, 5×2 LCD keys + Touchbar + 4 rotary knobs)
- **Host App:** `StreamDock` (Qt + QCefView + bundled Node 20, Elgato Stream Deck SDK–compatible)
- **Local Interfaces Exposed by `StreamDock`:**
  - `ws://127.0.0.1:18618` — Plugin SDK WebSocket (`SDPluginServer`, Elgato-compatible)
  - `http://127.0.0.1:28619/sse` — Built-in MCP SSE server (protocol `2025-06-18`, tools: `get_streamdock_tool`, `use_streamdock_tool`)
  - `http://127.0.0.1:23519/json` — CEF Remote DevTools (live inspection/reload for HTML/JS plugins)
  - `http://47.106.243.57:8088/getPlugByCount?state=1&classify=` — Mirabox Plugin Store catalog API

---

## Repository Structure

```text
mira/
├── AGENTS.md                           # This guide
├── mira                                # Python 3 CLI (status, restart, logs, store, install, pack, MCP buttons)
├── dist/
│   └── com.mira.ip.sdPlugin.zip        # Pre-packaged cross-platform IP plugin
├── plugins/
│   ├── com.mira.ip.sdPlugin/           # Cross-platform HTML/JS IP & GeoIP Location plugin (macOS + Windows)
│   └── com.mira.agents.sdPlugin/       # Live Multi-Agent Session Monitor (Node 20; macOS focus implemented)
└── vendor/
    └── stream-deck-ai-limits/          # lenadweb/stream-deck-ai-limits (adapted for StreamDock Node 20 + Touchbar)
```

---

## StreamDock Paths & Compatibility Rules

### Data Directories
- **macOS:** `~/Library/Application Support/HotSpot/StreamDock/`
  - `plugins/`, `profiles/`, `config/StreamDockConfig.plist`, `logs/`
- **Windows:** `%APPDATA%\HotSpot\StreamDock\` *(check `%LOCALAPPDATA%\HotSpot\StreamDock\` if not under Roaming)*
  - `plugins/`, `profiles/`, `config/`, `logs/`

### Plugin Manifest Rules for StreamDock N4 Pro
- **Node.js plugins:** Use `"SDKVersion": 2` and `"Nodejs": { "Version": "20" }` (StreamDock bundles Node 20, not Node 24).
- **Touchbar & Knob support:** Include `"Information"` (Touchbar) and `"Knob"` (rotary encoders) in each action's `"Controllers"` array (`["Keypad", "Information", "Encoder", "Knob"]`).
- **Pure HTML/JS plugins** (`CodePath: "plugin/index.html"`) run inside StreamDock's embedded CEF and are 100% portable across macOS and Windows with zero dependencies.
- **Disable button vibration:** In StreamDock's config (`StreamDockConfig.plist` / config INI), set `[N4Pro]` → `enableVibration=false`.

### N4 Pro Profile Layout Coordinates (`.sdProfile/manifest.json`)
- **Top 5 LCD keys (`y=2`):** `"0,2"`, `"1,2"`, `"2,2"`, `"3,2"`, `"4,2"`
- **Bottom 5 LCD keys (`y=1`):** `"0,1"`, `"1,1"`, `"2,1"`, `"3,1"`, `"4,1"`
- **4 Rotary Knobs (`y=0`):** `"0,0"`, `"1,0"`, `"2,0"`, `"3,0"`
- **Touchbar (`"touchbar"`):** Array of widgets with `"Width": 142, "Height": 66`, `"Controller": "Keypad"`.

---

## Components & Windows Migration Guide

When opening this repo on **Windows**, use the following checklist to migrate and adapt components:

### 1. `com.mira.ip.sdPlugin` — IP & Location (Ready for Windows as-is)
- **Type:** Pure HTML/JS (`plugin/index.html`), large high-contrast SVG rendering (`284×132` for Touchbar, `144×144` for Square Key), 30s auto-refresh, `ipinfo.io` → `ifconfig.co` → `ip-api.com` fallback.
- **Windows install:** Copy `plugins/com.mira.ip.sdPlugin` (or unzip `dist/com.mira.ip.sdPlugin.zip`) into `%APPDATA%\HotSpot\StreamDock\plugins\com.mira.ip.sdPlugin` and restart StreamDock.

### 2. `com.mira.agents.sdPlugin` — Live Multi-Agent Monitor & Antigravity Quota Bars (Adapted for macOS & Windows)
- **What it does:**
  - **Agent Overview (`com.mira.agents.overview`) & Agent Session Slot (`com.mira.agents.slot`):** Polls `agy conversations list --limit 30` and active agent processes every 4s, renders live status cards (`Slot #1..#8`), and attempts to focus the clicked session's console window/pane (also supports Knob 1 live rotation across active sessions).
  - **Antigravity Quota Bar (`com.mira.agents.quota`):** Polls HomeHub `GET /v1/quota` (Bearer token from `HOMEHUB_API_TOKEN` or `~/.mira/homehub.json`, auto-following `recommended` account) every 60s via Node `https` and renders large Touchbar-native (`284×132`) remaining-quota bars (**full bar = 100% left**, **empty bar = 0% left**) for `gemini-5h` (`GEMINI 5H`) and `gemini-weekly` (`GEMINI WK`). Avoids spawning `agy --print /usage`, which previously triggered Google OAuth browser popups when offline and accumulated thousands of CLI log files.
- **Windows implementation & known OS limitations:**
  - `manifest.json` includes `{ "Platform": "windows", "MinimumVersion": "10" }`; `plugin/index.js` resolves `agy.exe` (`%LOCALAPPDATA%\agy\bin\agy.exe`, `%USERPROFILE%\.local\bin\agy.exe`, or `PATH`) and discovers processes via hidden PowerShell (`Get-CimInstance Win32_Process`).
  - **Known Windows limitation — Window Focus (Foreground Lock):** Windows' anti-focus-stealing mechanism (`SetForegroundWindow` foreground lock) prevents background plugin processes (`node20.exe` / `powershell.exe` spawned by `StreamDock.exe`) from stealing foreground focus when another app is active; Windows converts the request into a **flashing taskbar icon** on Windows Terminal (`CASCADIA_HOSTING_WINDOW_CLASS`) instead of popping the window to the front.
  - **Known Windows limitation — No Per-Tab Switching in Windows Terminal:** Unlike macOS `iTerm2` / `Terminal.app` (which expose per-tab TTYs via AppleScript), `WindowsTerminal.exe` hosts multiple `agy` tabs inside a single process and does not expose an external API to map a child PID/session to a specific tab or switch directly to that tab.
  - **ConPTY safety:** Never call `ShowWindow` on hidden `PseudoConsoleWindow` handles belonging to `powershell.exe`/`pwsh.exe` — doing so can disrupt or terminate the hosted console session.
  - **Prevent 15-min terminal flash (`agy --bg-updater`):** `execAsync` sets `AGY_CLI_DISABLE_AUTO_UPDATE: "true"` (must be `"true"`, not `"1"`) in the child environment so periodic `agy.exe` polling does not spawn detached `agy.exe --bg-updater` console popups on Windows 11.
  - **Install:** Run `npm install --omit=dev` (installs `ws`), junction/copy into `%APPDATA%\HotSpot\StreamDock\plugins\`, and restart StreamDock from your interactive desktop.

### 3. `com.len.limits.sdPlugin` — Optional Multi-Provider AI Limits (Ready for Windows)
- **Source:** `vendor/stream-deck-ai-limits/com.len.limits.sdPlugin` (optional; not needed on the main AI Agents profile since `com.mira.agents.quota` handles Antigravity Gemini 5h/Weekly directly on the Touchbar).
- **Already adapted** in `manifest.json` for StreamDock (`SDKVersion: 2`, `Nodejs.Version: "20"`, `Information` controller, `"Platform": "windows"` included).

### 4. `mira` CLI (Adapted for macOS & Windows)
- Cross-platform Python 3 CLI (`sys.platform == "win32"` auto-detects `%APPDATA%\HotSpot\StreamDock`, `StreamDockConfig.ini`, `tasklist`/`taskkill`, directory junctions via `mklink /J`, and detached restart via `explorer.exe`).
- Usage: `python mira status | restart | logs | plugins | install | uninstall | buttons | press | store | store-install | pack` (or `./mira ...` on macOS).

### 5. **AI Agents** Profile Layout (macOS & Windows)
- **Touchbar (Bottom Strip — Usage Bars Here Only):** `DateTime` · `IP & Location` (Touchbar Wide XL) · `GEMINI 5H` (`com.mira.agents.quota`, `pool: "gemini-5h"`) · `GEMINI WK` (`com.mira.agents.quota`, `pool: "gemini-weekly"`) · `Google Ping` (`com.mira.ip.ping`, 15m auto-refresh, tap to refresh, latency color-coded / red offline)
- **Top Row (`0,2`..`4,2`):** `Agent Overview` · `Agent Slot #1` · `Slot #2` · `Slot #3` · `Slot #4`
- **Bottom Row (`0,1`..`4,1`):**
  - `0,1`: **PassWall** (`com.hotspot.streamdock.system.website` → `http://10.10.10.4/cgi-bin/luci/admin/services/passwall`, custom `passwall.png` icon)
  - `1,1`: **Air Purifier** (`com.mira.agents.purifier` → HomeHub `/v1/purifier` & `/v1/purifier/control`, purifier PM2.5 sensor with green/yellow/red air-quality icon; short press cycles `AUTO → SLEEP → M1..M4`, long press toggles power with power-on entering `AUTO`)
  - `2,1`: `GitHub Actions` (`dev.santiagomartin.devops.github.action`)
  - `3,1`: `IP & Location` Square+IP+Ping (`com.mira.ip.location`, `showPing: true`)
  - `4,1`: *(free — `Scene Shift` removed to prevent accidentally rotating away from `AI Agents`)*
- **Knobs (`0,0`..`3,0`):**
  - **Knob 1 (`0,0`):** Active Agent Switcher (`com.mira.agents.slot`, `activeOnly: true`, `focusOnRotate: true`) — rotate cycles active `agy` consoles, click focuses
  - **Knob 2 (`1,0`):** Undo / Redo / Save (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+S` on Windows; `Cmd+Z` / `Cmd+Shift+Z` / `Cmd+S` on macOS)
  - **Knob 3 (`2,0`):** Zoom Out / Zoom In / Reset (`Ctrl+-` / `Ctrl+=` / `Ctrl+0` on Windows; `Cmd+-` / `Cmd+=` / `Cmd+0` on macOS)
  - **Knob 4 (`3,0`):** System Volume + Mute

---

## Agent Operational Rules

### Restarting StreamDock
- **Always restart StreamDock yourself** whenever plugin code, profile manifests, or StreamDock config are modified — do **not** ask the user to restart it manually.
- Run `python mira restart` (Windows) or `./mira restart` (macOS), then verify with `python mira status` that `StreamDock` and plugins are running.
- Before editing `StreamDockConfig.ini` / `.plist` or a live `.sdProfile/manifest.json`, stop `StreamDock` first so it cannot overwrite the edited files on exit, then restart it when done.
- *(Windows note: restarting via `python mira restart` immediately reloads plugins and updates the N4 Pro hardware; however, because agent shell commands run on an isolated Windows desktop, desktop-interactive actions — StreamDock GUI window, `Website` browser launches like PassWall, and `SendInput` hotkeys — require StreamDock to be launched from your normal interactive desktop.)*

### Syncing Profiles Across Devices (macOS ↔ Windows)
When the user asks to **sync profiles across devices**:
1. **Export/read the source profile** (`.sdProfile/manifest.json` + custom icons like `passwall.png`) from the source machine's `profiles/` directory (or a repo snapshot if stored in git).
2. **Stop StreamDock** on the target machine before modifying files.
3. **Adapt platform-specific fields** in `manifest.json`:
   - Set `DeviceSerialNumber` to the target N4 Pro's serial (from `StreamDockConfig.ini` / `StreamDockConfig.plist`, e.g. `494900783D3C`).
   - Match `Pages.Current` and `Pages.Pages` to the target `.sdProfile` folder name.
   - Convert Knob hotkey modifiers: `KeyCmd: true` (macOS) ↔ `KeyCtrl: true` (Windows) and verify Windows `VKeyCode` vs macOS keycodes.
   - Copy all referenced local icon files (e.g. `passwall.png`) into the target `.sdProfile/` directory.
   - Ensure required plugins (`com.mira.ip.sdPlugin`, `com.mira.agents.sdPlugin`, `dev.santiagomartin.devops.sdPlugin`, `com.mirabox.streamdock.dateTime.sdPlugin`) are installed in the target `plugins/` directory.
4. **Activate & configure** in `StreamDockConfig.ini` (Windows) or `StreamDockConfig.plist` (macOS):
   - Point `[N4Pro<Serial>DeviceConfig]` (`sdProfileName` & `sdProfilePath`) to the synced `.sdProfile`.
   - Keep `[N4Pro]` → `enableVibration=false`.
5. **Restart StreamDock yourself** (`python mira restart` / `./mira restart`) and verify via `status`.

---

## Current Feature Development Status

| Feature / Component | macOS | Windows | Notes |
| --- | --- | --- | --- |
| **`com.mira.ip.sdPlugin`** — IP & Location (Touchbar XL + Square+IP+Google HTTP) | Done | Done | Pure HTML/JS; 30s auto-refresh + instant manual refresh on click/tap with cyan `Refreshing...` state; Square key (`3,1`) also displays a Google **G** icon + color-coded HTTP delay (`<150ms` green, `<300ms` yellow, `<500ms` orange, `>=500ms`/offline red). |
| **`com.mira.ip.sdPlugin`** — Google HTTP Delay Touchbar Widget (`com.mira.ip.ping`) | Pending sync | Done | Dedicated Touchbar widget with 4-color Google **G** icon measuring real HTTPS request-response delay to `google.com/generate_204` (accurate through PassWall/Fake-IP); 15-min auto-refresh + instant tap refresh; border/text color follows delay (red `OFFLINE` if unreachable). |
| **`com.mira.agents.sdPlugin`** — Agent Overview & Session Slots (`#1..#4`) | Done | Done | Live `agy` conversation & process polling (4s). |
| **`com.mira.agents.sdPlugin`** — Click-to-Focus Session Window/Tab | Done | Partial (OS-limited) | macOS focuses exact `iTerm2`/`Terminal` tab via TTY. Windows finds `WindowsTerminal` (`CASCADIA_HOSTING_WINDOW_CLASS`) safely (never touching `PseudoConsoleWindow`), but Windows Foreground Lock flashes the taskbar icon and Windows Terminal has no per-tab switch API. |
| **`com.mira.agents.sdPlugin`** — Antigravity Quota Bars (`GEMINI 5H` / `GEMINI WK`) | Done | Done | Touchbar `284×132` remaining-quota bars backed by HomeHub `GET /v1/quota` (auto-following `recommended` account, token in `~/.mira/homehub.json` or `HOMEHUB_API_TOKEN`); 60s poll + instant manual refresh on tap; zero `agy` subprocesses (eliminates offline Google OAuth browser popups and log spam). |
| **`com.mira.agents.sdPlugin`** — Air Purifier Control (`1,1`, `com.mira.agents.purifier`) | Pending sync | Done | HomeHub `/v1/purifier` (30s poll) + `/v1/purifier/control`; displays purifier PM2.5 when ON, falls back to live study PTH9BW (`/v1/air`) when OFF (and back to purifier PM2.5 if study sensor is offline/stale); short press cycles `AUTO → SLEEP → M1..M4`, long press (≥600ms) powers off or powers on directly into `AUTO`. |
| **PassWall One-Push Button (`0,1`)** | Pending sync | Done | Native `Website` action opening `http://10.10.10.4/cgi-bin/luci/admin/services/passwall` with custom `passwall.png` icon. |
| **AI Agents N4 Pro Profile** | Done | Done | Active on Windows N4 Pro (`494900783D3C`); `Scene Shift` (`4,1`) removed; vibration disabled (`enableVibration=false`). |
| **`mira` CLI** | Done | Done | Cross-platform `status`, `restart`, `logs`, `plugins`, `install` (symlink/junction), `uninstall`, `pack`, `store`, MCP `buttons`/`press`. |
