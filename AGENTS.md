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

### 2. `com.mira.agents.sdPlugin` — Live Multi-Agent Monitor & Antigravity Quota Bars (Needs Small Windows Adaptation)
- **What it does:**
  - **Agent Overview (`com.mira.agents.overview`) & Agent Session Slot (`com.mira.agents.slot`):** Polls `agy conversations list --limit 30` and active agent processes every 4s, renders live status cards (`Slot #1..#8`), and jumps directly to the clicked session's console window/pane (also supports Knob 1 live rotation across active sessions).
  - **Antigravity Quota Bar (`com.mira.agents.quota`):** Polls `agy --print /usage --output-format json` every 60s and renders large Touchbar-native (`284×132`) remaining-quota bars (**full bar = 100% left**, **empty bar = 0% left**) for `gemini-5h` (`GEMINI 5H`) and `gemini-weekly` (`GEMINI WK`).
- **Windows changes needed in `plugins/com.mira.agents.sdPlugin/plugin/index.js` and `manifest.json`:**
  1. Add `{ "Platform": "windows", "MinimumVersion": "10" }` to `OS` in `manifest.json`.
  2. Resolve `AGY_BIN` to `agy.exe` (`%USERPROFILE%\.local\bin\agy.exe` or `agy` on `PATH`). *(Quota polling via `agy --print /usage --output-format json` works identically on Windows once `AGY_BIN` is resolved.)*
  3. Replace macOS `ps` / `lsof` / `osascript` calls with Windows equivalents when `process.platform === "win32"`:
     - Process & parent terminal discovery via PowerShell (`Get-CimInstance Win32_Process`)
     - Window focusing via PowerShell + Win32 `SetForegroundWindow` (targeting Windows Terminal, WezTerm, PowerShell, or Rex)
  4. Run `npm install --omit=dev` (installs `ws`), copy/junction into `%APPDATA%\HotSpot\StreamDock\plugins\`, and restart StreamDock.

### 3. `com.len.limits.sdPlugin` — Optional Multi-Provider AI Limits (Ready for Windows)
- **Source:** `vendor/stream-deck-ai-limits/com.len.limits.sdPlugin` (optional; not needed on the main AI Agents profile since `com.mira.agents.quota` handles Antigravity Gemini 5h/Weekly directly on the Touchbar).
- **Already adapted** in `manifest.json` for StreamDock (`SDKVersion: 2`, `Nodejs.Version: "20"`, `Information` controller, `"Platform": "windows"` included).

### 4. `mira` CLI (Optional Windows Adaptation)
- Currently targets macOS paths (`SD_ROOT`, `osascript`/`open` for restart).
- To use on Windows, detect `sys.platform == "win32"` to point `SD_ROOT` to `%APPDATA%\HotSpot\StreamDock` and use `taskkill` / `os.startfile` for `restart`.

### 5. Target Windows **AI Agents** Profile Layout (Matches macOS)
Mirror the macOS **AI Agents** profile on Windows:
- **Touchbar (Bottom Strip — Usage Bars Here Only):** `DateTime` · `IP & Location` (Touchbar Wide XL) · `GEMINI 5H` (`com.mira.agents.quota`, `pool: "gemini-5h"`) · `GEMINI WK` (`com.mira.agents.quota`, `pool: "gemini-weekly"`)
- **Top Row (`0,2`..`4,2`):** `Agent Overview` · `Agent Slot #1` · `Slot #2` · `Slot #3` · `Slot #4`
- **Bottom Row (`0,1`..`4,1`):** `0,1` & `1,1` *(free — no usage bars on buttons)* · `GitHub Actions` (`2,1`) · `IP & Location` Square+IP (`3,1`) · `Scene Shift` (`4,1`)
- **Knobs (`0,0`..`3,0`):**
  - **Knob 1 (`0,0`):** Active Agent Switcher (`com.mira.agents.slot`, `activeOnly: true`, `focusOnRotate: true`) — rotate cycles active `agy` consoles, click focuses
  - **Knob 2 (`1,0`):** Undo / Redo / Save (`Ctrl+Z` / `Ctrl+Shift+Z` or `Ctrl+Y` / `Ctrl+S` on Windows; `Cmd+Z` / `Cmd+Shift+Z` / `Cmd+S` on macOS)
  - **Knob 3 (`2,0`):** Zoom Out / Zoom In / Reset (`Ctrl+-` / `Ctrl+=` / `Ctrl+0` on Windows; `Cmd+-` / `Cmd+=` / `Cmd+0` on macOS)
  - **Knob 4 (`3,0`):** System Volume + Mute
