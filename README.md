# Mira — Mirabox Stream Dock N4 Pro Toolkit & AI Agent Plugins

CLI toolkit and custom plugins for the **Mirabox Stream Dock N4 Pro** (`5×2` LCD keys + Touchbar + 4 rotary knobs), designed for AI coding agent workflows across **macOS and Windows**.

---

## Included Plugins

### 1. `com.mira.ip.sdPlugin` — Live IP & GeoIP Location *(macOS & Windows)*
- Pure HTML/JS plugin (zero dependencies, runs identically on macOS and Windows).
- Renders large, high-contrast SVG tiles for both **Touchbar Wide (`284×132` @2x)** and **Square Keys (`144×144`)**.
- Color-coded country badge (`SG`, `US`, `JP`, etc.), deduplicated city/region, optional IP & ISP lines.
- Auto-refreshes every 30s (configurable) + tap to refresh, using `ipinfo.io` → `ifconfig.co` → `ip-api.com` fallback.
- Pre-packaged bundle available at [`dist/com.mira.ip.sdPlugin.zip`](dist/com.mira.ip.sdPlugin.zip).

### 2. `com.mira.agents.sdPlugin` — Live Multi-Agent Monitor & Antigravity Quota Bars
- **Agent Overview & Session Slots (`Slot #1–#8`):** Polls active Antigravity (`agy conversations list`) and local coding agent processes every 4s, rendering live status cards (`LIVE` / `ACTIVE` / `IDLE`, title, host terminal, relative time).
- **Click-to-Focus Console:** Clicking any active session jumps straight to its exact terminal window/tab/split pane (iTerm2, Rex, Terminal.app on macOS).
- **Knob Session Switcher:** Rotate a knob to cycle live across active agent consoles.
- **Antigravity Quota Bars (`GEMINI 5H` / `GEMINI WK`):** Polls `agy --print /usage --output-format json` every 60s and renders large Touchbar remaining-quota bars (**full bar = 100% left**, **empty bar = 0% left**) with reset countdowns.

---

## `mira` CLI

Zero-dependency Python 3 CLI for managing StreamDock, plugins, the Mirabox store, and StreamDock's built-in MCP server (`http://127.0.0.1:28619/sse`):

```bash
./mira status                        # StreamDock & N4 Pro status + CEF DevTools check
./mira restart                       # Cleanly restart StreamDock.app
./mira logs -f                       # Tail latest StreamDock log
./mira plugins                       # List installed plugins
./mira install <path.sdPlugin> --restart
./mira pack <path.sdPlugin>          # Package a portable .zip into dist/
./mira store [query] --mac           # Search Mirabox Plugin Store catalog
./mira store-install <id> --restart  # Download & install a store plugin by ID
./mira buttons                       # List button contexts via built-in MCP
./mira press <context>               # Trigger a button via built-in MCP
```

---

## Quick Install

### macOS
```bash
# Install IP & Location plugin
./mira install plugins/com.mira.ip.sdPlugin --force

# Install Multi-Agent Monitor & Quota Bars
cd plugins/com.mira.agents.sdPlugin && npm install --omit=dev && cd ../..
./mira install plugins/com.mira.agents.sdPlugin --force --restart
```

### Windows
1. Unzip [`dist/com.mira.ip.sdPlugin.zip`](dist/com.mira.ip.sdPlugin.zip) into `%APPDATA%\HotSpot\StreamDock\plugins\`.
2. Restart **StreamDock** and drag **Mira Tools → IP & Location** onto your N4 Pro profile.
3. See [`AGENTS.md`](AGENTS.md) for the Windows adaptation checklist for `com.mira.agents.sdPlugin` and matching **AI Agents** profile layout.

---

## Recommended N4 Pro **AI Agents** Layout

| Area | Layout |
|---|---|
| **Touchbar (Bottom Strip)** | `DateTime` · `IP & Location` *(Wide XL)* · `GEMINI 5H` *(Quota Bar)* · `GEMINI WK` *(Quota Bar)* |
| **Top Row (5 Keys)** | `Agent Overview` · `Slot #1` · `Slot #2` · `Slot #3` · `Slot #4` |
| **Bottom Row (5 Keys)** | *(2 free keys)* · `GitHub Actions` · `IP & Location` *(Square + IP)* · `Scene Shift` |
| **4 Knobs** | **1:** Active Agent Switcher · **2:** Undo / Redo / Save · **3:** Zoom Out / In / Reset · **4:** System Volume + Mute |
