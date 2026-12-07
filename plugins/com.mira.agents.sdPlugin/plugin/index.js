"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const AGY_BIN = process.env.AGY_BIN || path.join(os.homedir(), ".local", "bin", "agy");
const PRESENCE_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli", "presence");
const POLL_MS = 4000;
const QUOTA_POLL_MS = 60000;

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 2) {
    const k = argv[i].replace(/^-+/, "");
    out[k] = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv);
const port = args.port;
const pluginUUID = args.pluginUUID;
const registerEvent = args.registerEvent || "registerPlugin";

if (!port || !pluginUUID) {
  console.error("Missing -port or -pluginUUID");
  process.exit(1);
}

const contexts = new Map(); // context -> { action, settings, scrollOffset }
let latestState = {
  conversations: [],
  processes: [],
  convToProc: new Map(), // convId -> { pid, tty, hostApp, cpu }
  activeCount: 0,
  busyCount: 0,
  updatedAt: 0,
  error: null,
};

let latestQuota = {
  buckets: {}, // id -> { remainingPct, resetTime, name }
  updatedAt: 0,
  error: null,
};

let ws = null;
let pollTimer = null;
let quotaTimer = null;
let quotaInFlight = false;

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function setImage(context, svgStr) {
  const b64 = Buffer.from(svgStr, "utf8").toString("base64");
  send({
    event: "setImage",
    context,
    payload: {
      image: "data:image/svg+xml;base64," + b64,
      target: 0,
    },
  });
}

function esc(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function wrapText(text, maxChars, maxLines) {
  const clean = String(text || "(untitled)").replace(/\s+/g, " ").trim();
  const lines = [];
  let cur = "";
  for (const ch of clean) {
    const weight = /[\u4e00-\u9fff\u3000-\u30ff]/.test(ch) ? 1.8 : 1;
    const curLen = [...cur].reduce((s, c) => s + (/[\u4e00-\u9fff\u3000-\u30ff]/.test(c) ? 1.8 : 1), 0);
    if (curLen + weight > maxChars) {
      lines.push(cur.trim());
      if (lines.length >= maxLines) break;
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (lines.length < maxLines && cur.trim()) {
    lines.push(cur.trim());
  }
  if (lines.length === maxLines && clean.length > lines.join("").length + 2) {
    const last = lines[maxLines - 1];
    lines[maxLines - 1] = last.slice(0, Math.max(1, last.length - 1)) + "…";
  }
  return lines;
}

function relTime(dateStr) {
  if (!dateStr) return "";
  const ts = Date.parse(dateStr.replace(" ", "T"));
  if (Number.isNaN(ts)) return dateStr.slice(5, 16);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function execAsync(cmd, cmdArgs, timeout = 3500) {
  return new Promise((resolve) => {
    execFile(cmd, cmdArgs, { timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      resolve({ err, stdout: stdout || "" });
    });
  });
}

function detectHostApp(pid, procByPid) {
  let cur = pid;
  for (let i = 0; i < 8 && cur && cur !== "1"; i++) {
    const info = procByPid.get(cur);
    if (!info) break;
    const c = info.cmd.toLowerCase();
    if (c.includes("iterm")) return "iTerm2";
    if (c.includes("com.superlogical.rex") || c.includes("/rex")) return "Rex";
    if (c.includes("terminal.app")) return "Terminal";
    if (c.includes("ghostty")) return "Ghostty";
    if (c.includes("warp")) return "Warp";
    if (c.includes("wezterm")) return "WezTerm";
    cur = info.ppid;
  }
  return "iTerm2";
}

async function pollAgents() {
  let lockFiles = [];
  try {
    lockFiles = fs.readdirSync(PRESENCE_DIR)
      .filter((f) => f.endsWith(".lock"))
      .map((f) => path.join(PRESENCE_DIR, f));
  } catch {}

  const [convRes, psRes, lsofRes] = await Promise.all([
    execAsync(AGY_BIN, ["conversations", "list", "--limit", "30"], 3500),
    execAsync("/bin/ps", ["-eo", "pid,ppid,pcpu,tty,args"], 2500),
    lockFiles.length > 0
      ? execAsync("/usr/sbin/lsof", ["-F", "pn", ...lockFiles], 2500)
      : Promise.resolve({ err: null, stdout: "" }),
  ]);

  const procByPid = new Map();
  const processes = [];
  if (!psRes.err && psRes.stdout) {
    for (const line of psRes.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+([0-9.]+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const [, pid, ppid, cpuStr, tty, cmd] = m;
      const cpu = parseFloat(cpuStr) || 0;
      procByPid.set(pid, { pid, ppid, cpu, tty, cmd });

      const lower = cmd.toLowerCase();
      if (
        (/\bagy\b/.test(lower) && !lower.includes("conversations list")) ||
        /\bcodex\b/.test(lower) ||
        /\bclaude\b/.test(lower)
      ) {
        if (lower.includes("codexbar") || lower.includes("extension-host") || lower.includes("com.mira.agents")) {
          continue;
        }
        const kind = /\bagy\b/.test(lower) ? "agy" : /\bcodex\b/.test(lower) ? "codex" : "claude";
        processes.push({ pid, ppid, cpu, tty, kind, cmd });
      }
    }
  }

  // Parse lsof -F pn output: p<pid> followed by n<path/to/uuid.lock>
  const convToProc = new Map();
  if (lsofRes.stdout) {
    let curPid = null;
    for (const line of lsofRes.stdout.split(/\r?\n/)) {
      if (line.startsWith("p")) {
        curPid = line.slice(1).trim();
      } else if (line.startsWith("n") && curPid) {
        const m = line.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i);
        if (m) {
          const convId = m[1].toLowerCase();
          const pInfo = procByPid.get(curPid);
          if (pInfo) {
            convToProc.set(convId, {
              pid: curPid,
              tty: pInfo.tty,
              cpu: pInfo.cpu,
              hostApp: detectHostApp(curPid, procByPid),
            });
          }
        }
      }
    }
  }

  const conversations = [];
  if (!convRes.err && convRes.stdout) {
    const lines = convRes.stdout.split(/\r?\n/);
    const re = /^([0-9a-f-]{36})\s+([0-9.]+\s*[KMG]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.*)$/i;
    for (const line of lines) {
      const m = line.match(re);
      if (m) {
        const [, id, size, modified, status, title] = m;
        const modTs = Date.parse(modified.replace(" ", "T")) || 0;
        const proc = convToProc.get(id.toLowerCase()) || null;
        const isRecent = status.toLowerCase() === "active" && (Date.now() - modTs < 90_000 || (proc && proc.cpu >= 5.0));
        conversations.push({
          id: id.toLowerCase(),
          size: size.trim(),
          modified,
          modTs,
          status: status.toLowerCase(),
          isLive: isRecent,
          title: title.trim() || "(untitled)",
          agent: "agy",
          proc,
        });
      }
    }
  }

  conversations.sort((a, b) => {
    const aAct = a.status === "active" ? 1 : 0;
    const bAct = b.status === "active" ? 1 : 0;
    if (aAct !== bAct) return bAct - aAct;
    return b.modTs - a.modTs;
  });

  const activeCount = conversations.filter((c) => c.status === "active").length;
  const busyCount = processes.filter((p) => p.cpu >= 5.0).length;

  latestState = {
    conversations,
    processes,
    convToProc,
    activeCount,
    busyCount,
    updatedAt: Date.now(),
    error: convRes.err ? convRes.err.message : null,
  };

  renderAll();
}

function formatResetUntil(iso) {
  if (!iso || iso.startsWith("1970-")) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffMin = Math.max(0, Math.floor((ts - Date.now()) / 60000));
  if (diffMin < 60) return `${diffMin}m`;
  const hrs = Math.floor(diffMin / 60);
  if (hrs < 24) return `${hrs}h ${diffMin % 60}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

async function pollQuota() {
  if (quotaInFlight) return;
  quotaInFlight = true;
  try {
    const res = await execAsync(AGY_BIN, ["--print", "/usage", "--output-format", "json"], 12000);
    if (!res.err && res.stdout) {
      const jsonStart = res.stdout.indexOf("{");
      const parsed = JSON.parse(jsonStart >= 0 ? res.stdout.slice(jsonStart) : res.stdout);
      const groups = (parsed && parsed.command && parsed.command.data && parsed.command.data.groups) || [];
      const buckets = {};
      for (const g of groups) {
        for (const b of g.buckets || []) {
          const frac = typeof b.remaining_fraction === "number" ? b.remaining_fraction : null;
          buckets[b.id] = {
            remainingPct: frac === null ? null : Math.max(0, Math.min(100, Math.round(frac * 100))),
            resetTime: b.reset_time || "",
            name: b.name || b.id,
          };
        }
      }
      latestQuota = { buckets, updatedAt: Date.now(), error: null };
    } else {
      latestQuota.error = res.err ? res.err.message : "No output";
    }
  } catch (e) {
    latestQuota.error = e.message;
  } finally {
    quotaInFlight = false;
    renderAll();
  }
}

function quotaColor(pct) {
  if (pct == null) return "#64748b";
  if (pct >= 50) return "#22c55e"; // bright green (plenty left)
  if (pct >= 20) return "#f59e0b"; // amber (getting low)
  return "#ef4444"; // red (almost empty)
}

function renderQuotaSvg(poolId) {
  const pool = poolId || "gemini-weekly";
  const b = latestQuota.buckets[pool];
  const isGemini = pool.startsWith("gemini");
  const title = pool === "gemini-5h"
    ? "GEMINI 5H"
    : pool === "3p-5h"
      ? "CLAUDE 5H"
      : isGemini
        ? "GEMINI WK"
        : "CLAUDE/GPT";

  const pct = b && b.remainingPct != null ? b.remainingPct : null;
  const color = quotaColor(pct);
  const pctText = pct == null ? "--%" : `${pct}%`;

  // Bar geometry: full width = 252px (full = 100% left, empty = 0% left)
  const barX = 16;
  const barY = 58;
  const barW = 252;
  const barH = 32;
  const fillW = pct == null ? 0 : Math.round((barW * pct) / 100);

  // Secondary info (reset countdown)
  const resetStr = b ? formatResetUntil(b.resetTime) : "";
  const subText = resetStr ? `Reset in ${resetStr}` : (latestQuota.updatedAt ? "Antigravity" : "Loading...");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="284" height="132" viewBox="0 0 284 132">
  <rect width="284" height="132" rx="18" fill="#0f172a"/>
  <rect x="3" y="3" width="278" height="126" rx="15" fill="none" stroke="${color}" stroke-width="3.5" stroke-opacity="0.8"/>
  <text x="16" y="42" fill="#e2e8f0" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="24" font-weight="800">${esc(title)}</text>
  <text x="268" y="44" text-anchor="end" fill="${color}" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="34" font-weight="900">${esc(pctText)}</text>
  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="10" fill="#1e293b" stroke="#334155" stroke-width="2"/>
  ${fillW > 0 ? `<rect x="${barX}" y="${barY}" width="${Math.max(12, fillW)}" height="${barH}" rx="10" fill="${color}"/>` : ""}
  <text x="142" y="116" text-anchor="middle" fill="#94a3b8" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="18" font-weight="600">${esc(subText)}</text>
</svg>`;
}

function renderOverviewSvg() {
  const { activeCount, busyCount, processes, conversations } = latestState;
  const isBusy = busyCount > 0;
  const accent = isBusy ? "#38bdf8" : activeCount > 0 ? "#22c55e" : "#64748b";
  const badgeText = isBusy ? "RUNNING" : activeCount > 0 ? "ACTIVE" : "IDLE";
  const topTitle = conversations[0] ? wrapText(conversations[0].title, 15, 2) : ["No sessions"];

  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="18" fill="#0f172a"/>
  <rect x="3" y="3" width="138" height="138" rx="15" fill="none" stroke="${accent}" stroke-width="3" stroke-opacity="0.85"/>
  <rect x="12" y="12" width="120" height="24" rx="12" fill="${accent}" fill-opacity="0.2"/>
  <circle cx="26" cy="24" r="5" fill="${accent}"/>
  <text x="38" y="29" fill="${accent}" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="13" font-weight="700">${badgeText}</text>
  <text x="72" y="76" text-anchor="middle" fill="#f8fafc" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="40" font-weight="800">${activeCount}</text>
  <text x="72" y="95" text-anchor="middle" fill="#94a3b8" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="12" font-weight="600">AGY (${processes.length} PROC)</text>
  <text x="72" y="116" text-anchor="middle" fill="#cbd5e1" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="11">${esc(topTitle[0] || "")}</text>
  <text x="72" y="131" text-anchor="middle" fill="#94a3b8" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="11">${esc(topTitle[1] || "")}</text>
</svg>`;
}

function getSlotItem(info) {
  const activeOnly = Boolean(info.settings && info.settings.activeOnly);
  const list = activeOnly
    ? latestState.conversations.filter((c) => c.status === "active")
    : latestState.conversations;
  const baseSlot = Math.max(0, (parseInt(info.settings && info.settings.slot, 10) || 1) - 1);
  const idx = Math.max(0, baseSlot + (info.scrollOffset || 0));
  return { item: list[idx] || null, idx };
}

function renderSlotSvg(item, slotIdx) {
  if (!item) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="18" fill="#111827"/>
  <rect x="3" y="3" width="138" height="138" rx="15" fill="none" stroke="#374151" stroke-width="2"/>
  <text x="72" y="66" text-anchor="middle" fill="#6b7280" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="16" font-weight="700">SLOT #${slotIdx + 1}</text>
  <text x="72" y="90" text-anchor="middle" fill="#4b5563" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="13">No session</text>
</svg>`;
  }

  const isLive = item.isLive;
  const isActive = item.status === "active";
  const accent = isLive ? "#38bdf8" : isActive ? "#22c55e" : "#94a3b8";
  const pill = isLive ? "LIVE" : isActive ? "ACTIVE" : "IDLE";
  const lines = wrapText(item.title, 13, 3);
  const when = relTime(item.modified);
  const hostTag = item.proc ? item.proc.hostApp.replace("iTerm2", "iTerm") : "AGY";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="18" fill="#0f172a"/>
  <rect x="3" y="3" width="138" height="138" rx="15" fill="none" stroke="${accent}" stroke-width="3" stroke-opacity="0.8"/>
  <rect x="10" y="10" width="84" height="22" rx="11" fill="${accent}" fill-opacity="0.22"/>
  <circle cx="22" cy="21" r="4.5" fill="${accent}"/>
  <text x="33" y="26" fill="${accent}" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="12" font-weight="700">${pill}</text>
  <text x="132" y="26" text-anchor="end" fill="#64748b" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="12" font-weight="700">#${slotIdx + 1}</text>
  <text x="12" y="56" fill="#f8fafc" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="15" font-weight="700">${esc(lines[0] || "")}</text>
  <text x="12" y="76" fill="#e2e8f0" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="14" font-weight="600">${esc(lines[1] || "")}</text>
  <text x="12" y="96" fill="#cbd5e1" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="14">${esc(lines[2] || "")}</text>
  <line x1="12" y1="112" x2="132" y2="112" stroke="#1e293b" stroke-width="1.5"/>
  <text x="12" y="130" fill="#818cf8" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="12" font-weight="700">${esc(hostTag)}</text>
  <text x="132" y="130" text-anchor="end" fill="#94a3b8" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="12">${esc(when)}</text>
</svg>`;
}

function renderContext(context) {
  const info = contexts.get(context);
  if (!info) return;
  if (info.action === "com.mira.agents.overview") {
    setImage(context, renderOverviewSvg());
  } else if (info.action === "com.mira.agents.slot") {
    const { item, idx } = getSlotItem(info);
    setImage(context, renderSlotSvg(item, idx));
  } else if (info.action === "com.mira.agents.quota") {
    setImage(context, renderQuotaSvg(info.settings && info.settings.pool));
  }
}

function renderAll() {
  for (const ctx of contexts.keys()) {
    renderContext(ctx);
  }
}

function focusSession(item) {
  const proc = item && item.proc ? item.proc : null;
  if (proc && proc.tty && proc.tty !== "??") {
    const ttyPath = proc.tty.startsWith("/dev/") ? proc.tty : `/dev/${proc.tty}`;
    if (proc.hostApp === "iTerm2") {
      const script = `
        tell application "iTerm2"
          activate
          repeat with w in windows
            repeat with t in tabs of w
              repeat with s in sessions of t
                if (tty of s) is "${ttyPath}" then
                  select s
                  select t
                  select w
                  return "focused"
                end if
              end repeat
            end repeat
          end repeat
        end tell
      `;
      execFile("/usr/bin/osascript", ["-e", script], () => {});
      return;
    }
    if (proc.hostApp === "Terminal") {
      const script = `
        tell application "Terminal"
          activate
          repeat with w in windows
            repeat with t in tabs of w
              if (tty of t) is "${ttyPath}" then
                set selected tab of w to t
                set index of w to 1
                return "focused"
              end if
            end repeat
          end repeat
        end tell
      `;
      execFile("/usr/bin/osascript", ["-e", script], () => {});
      return;
    }
    if (proc.hostApp === "Rex") {
      execFile("/usr/bin/osascript", ["-e", 'tell application "Rex" to activate'], () => {});
      return;
    }
    execFile("/usr/bin/osascript", ["-e", `tell application "${proc.hostApp}" to activate`], () => {});
    return;
  }

  // Fallback: activate iTerm2
  const fallback = `
    if application "iTerm2" is running then
      tell application "iTerm2" to activate
    else
      tell application "Terminal" to activate
    end if
  `;
  execFile("/usr/bin/osascript", ["-e", fallback], () => {});
}

function start() {
  ws = new WebSocket(`ws://127.0.0.1:${port}`);

  ws.on("open", () => {
    send({ event: registerEvent, uuid: pluginUUID });
    pollAgents();
    pollQuota();
    if (!pollTimer) {
      pollTimer = setInterval(pollAgents, POLL_MS);
    }
    if (!quotaTimer) {
      quotaTimer = setInterval(pollQuota, QUOTA_POLL_MS);
    }
  });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const { event, action, context, payload } = msg;
    const settings = (payload && payload.settings) || {};

    if (event === "willAppear") {
      contexts.set(context, { action, settings, scrollOffset: 0 });
      renderContext(context);
      pollAgents();
    } else if (event === "willDisappear") {
      contexts.delete(context);
    } else if (event === "didReceiveSettings") {
      const prev = contexts.get(context) || { action, scrollOffset: 0 };
      contexts.set(context, { action: action || prev.action, settings, scrollOffset: 0 });
      renderContext(context);
    } else if (event === "keyUp" || event === "dialUp" || event === "touchTap") {
      const info = contexts.get(context);
      if (info && info.action === "com.mira.agents.quota") {
        pollQuota();
      } else if (info && info.action === "com.mira.agents.slot") {
        const { item } = getSlotItem(info);
        focusSession(item);
        pollAgents();
      } else {
        focusSession(latestState.conversations[0] || null);
        pollAgents();
      }
    } else if (event === "dialRotate") {
      const info = contexts.get(context);
      if (info && info.action === "com.mira.agents.slot") {
        const ticks = (payload && payload.ticks) || 0;
        const activeOnly = Boolean(info.settings && info.settings.activeOnly);
        const list = activeOnly
          ? latestState.conversations.filter((c) => c.status === "active")
          : latestState.conversations;
        const maxLen = Math.max(1, list.length);
        const baseSlot = Math.max(0, (parseInt(info.settings.slot, 10) || 1) - 1);
        let next = (baseSlot + (info.scrollOffset || 0) + ticks) % maxLen;
        if (next < 0) next += maxLen;
        info.scrollOffset = next - baseSlot;
        renderContext(context);
        if (info.settings && info.settings.focusOnRotate && list[next]) {
          focusSession(list[next]);
        }
      }
    }
  });

  ws.on("close", () => {
    if (pollTimer) clearInterval(pollTimer);
    if (quotaTimer) clearInterval(quotaTimer);
    process.exit(0);
  });

  ws.on("error", () => {});
}

start();
