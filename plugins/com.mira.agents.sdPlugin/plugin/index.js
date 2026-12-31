"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const IS_WIN = process.platform === "win32";

function resolveAgyBin() {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  if (IS_WIN) {
    const candidates = [
      path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin", "agy.exe"),
      path.join(os.homedir(), ".local", "bin", "agy.exe"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return "agy.exe";
  }
  return path.join(os.homedir(), ".local", "bin", "agy");
}

const AGY_BIN = resolveAgyBin();
const PRESENCE_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli", "presence");
const HOMEHUB_DEFAULT_URL = "https://homehub.shenyuanv.com";
const POLL_MS = 4000;
const QUOTA_POLL_MS = 60000;
const PURIFIER_POLL_MS = 30000;
const LONG_PRESS_MS = 600;

const PURIFIER_PRESETS = [
  { mode: "auto", label: "AUTO", payload: { power: true, mode: "auto" } },
  { mode: "sleep", label: "SLEEP", payload: { power: true, mode: "sleep" } },
  { mode: "manual", fanLevel: 1, label: "M1", payload: { power: true, mode: "manual", fan_level: 1 } },
  { mode: "manual", fanLevel: 2, label: "M2", payload: { power: true, mode: "manual", fan_level: 2 } },
  { mode: "manual", fanLevel: 3, label: "M3", payload: { power: true, mode: "manual", fan_level: 3 } },
  { mode: "manual", fanLevel: 4, label: "M4", payload: { power: true, mode: "manual", fan_level: 4 } },
];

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
  buckets: {}, // id -> { remainingPct, resetTime, name, account }
  account: "",
  updatedAt: 0,
  offline: false,
  error: null,
};

let latestPurifier = {
  online: false,
  power: false,
  mode: "",
  fanLevel: 0,
  pm25: null,
  studyPm25: null,
  studyOnline: false,
  airQuality: "",
  filterLifePct: null,
  fault: "none",
  updatedAt: 0,
  offline: false,
  busyLabel: "",
  error: null,
};

let ws = null;
let pollTimer = null;
let quotaTimer = null;
let purifierTimer = null;
let quotaInFlight = false;
let quotaRefreshing = false;
let purifierInFlight = false;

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
    execFile(
      cmd,
      cmdArgs,
      {
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      },
      (err, stdout) => {
        resolve({ err, stdout: stdout || "" });
      }
    );
  });
}

function detectHostApp(pid, procByPid) {
  if (IS_WIN) {
    let cur = String(pid);
    let shellFallback = null;
    for (let i = 0; i < 12 && cur && cur !== "1" && cur !== "0"; i++) {
      const info = procByPid.get(cur);
      if (!info) break;
      const c = (info.name ? `${info.name} ${info.cmd}` : info.cmd).toLowerCase();
      if (c.includes("windowsterminal")) return { app: "WinTerm", hostPid: cur };
      if (c.includes("wezterm")) return { app: "WezTerm", hostPid: cur };
      if (c.includes("rex.exe") || c.includes("\\rex\\")) return { app: "Rex", hostPid: cur };
      if (c.includes("code.exe")) return { app: "VSCode", hostPid: cur };
      if (c.includes("warp")) return { app: "Warp", hostPid: cur };
      if (c.includes("alacritty")) return { app: "Alacritty", hostPid: cur };
      if (!shellFallback && (c.includes("pwsh.exe") || c.includes("powershell.exe"))) {
        shellFallback = { app: "PowerShell", hostPid: cur };
      }
      cur = String(info.ppid);
    }
    return shellFallback || { app: "WinTerm", hostPid: String(pid) };
  }

  let cur = String(pid);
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
    cur = String(info.ppid);
  }
  return "iTerm2";
}

async function pollProcessesWin() {
  const psCmd =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";
  const res = await execAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCmd],
    4000
  );
  const procByPid = new Map();
  const processes = [];
  if (!res.err && res.stdout) {
    try {
      const parsed = JSON.parse(res.stdout);
      const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
      for (const p of list) {
        const pid = String(p.ProcessId || "");
        const ppid = String(p.ParentProcessId || "");
        const name = String(p.Name || "");
        const cmd = String(p.CommandLine || name);
        if (!pid) continue;
        procByPid.set(pid, { pid, ppid, cpu: 0, tty: "", name, cmd });

        const lowerName = name.toLowerCase();
        const lowerCmd = cmd.toLowerCase();
        const isAgy = lowerName === "agy.exe" || /\bagy(\.exe)?\b/.test(lowerCmd);
        const isCodex = lowerName === "codex.exe" || /\bcodex(\.exe)?\b/.test(lowerCmd);
        const isClaude = lowerName === "claude.exe" || /\bclaude(\.exe)?\b/.test(lowerCmd);

        if (isAgy || isCodex || isClaude) {
          if (
            lowerCmd.includes("conversations list") ||
            lowerCmd.includes("--bg-updater") ||
            lowerCmd.includes("/usage") ||
            lowerCmd.includes("codexbar") ||
            lowerCmd.includes("extension-host") ||
            lowerCmd.includes("com.mira.agents")
          ) {
            continue;
          }
          const kind = isAgy ? "agy" : isCodex ? "codex" : "claude";
          processes.push({ pid, ppid, cpu: 0, tty: "", kind, cmd });
        }
      }
    } catch {}
  }
  return { procByPid, processes };
}

async function pollAgents() {
  let lockFiles = [];
  if (!IS_WIN) {
    try {
      lockFiles = fs.readdirSync(PRESENCE_DIR)
        .filter((f) => f.endsWith(".lock"))
        .map((f) => path.join(PRESENCE_DIR, f));
    } catch {}
  }

  let convRes;
  let procByPid = new Map();
  let processes = [];
  const convToProc = new Map();

  if (IS_WIN) {
    const [cRes, winProcs] = await Promise.all([
      execAsync(AGY_BIN, ["conversations", "list", "--limit", "30"], 4000),
      pollProcessesWin(),
    ]);
    convRes = cRes;
    procByPid = winProcs.procByPid;
    processes = winProcs.processes;
  } else {
    const [cRes, psRes, lsofRes] = await Promise.all([
      execAsync(AGY_BIN, ["conversations", "list", "--limit", "30"], 3500),
      execAsync("/bin/ps", ["-eo", "pid,ppid,pcpu,tty,args"], 2500),
      lockFiles.length > 0
        ? execAsync("/usr/sbin/lsof", ["-F", "pn", ...lockFiles], 2500)
        : Promise.resolve({ err: null, stdout: "" }),
    ]);
    convRes = cRes;

    if (!psRes.err && psRes.stdout) {
      for (const line of psRes.stdout.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+([0-9.]+)\s+(\S+)\s+(.*)$/);
        if (!m) continue;
        const [, pid, ppid, cpuStr, tty, cmd] = m;
        const cpu = parseFloat(cpuStr) || 0;
        procByPid.set(pid, { pid, ppid, cpu, tty, cmd });

        const lower = cmd.toLowerCase();
        if (
          (/\bagy\b/.test(lower) && !lower.includes("conversations list") && !lower.includes("--bg-updater")) ||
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

  // On Windows, associate active agy conversations with interactive agy.exe processes
  if (IS_WIN) {
    const agyProcs = processes.filter((p) => p.kind === "agy");
    const activeConvs = conversations.filter((c) => c.status === "active");
    const usedPids = new Set();

    // First pass: exact UUID match in command line (e.g. --resume <uuid>)
    for (const c of activeConvs) {
      const hit = agyProcs.find((p) => !usedPids.has(p.pid) && p.cmd.toLowerCase().includes(c.id));
      if (hit) {
        usedPids.add(hit.pid);
        const host = detectHostApp(hit.pid, procByPid);
        c.proc = { pid: hit.pid, hostPid: host.hostPid, tty: "", cpu: 0, hostApp: host.app };
        convToProc.set(c.id, c.proc);
      }
    }
    // Second pass: assign remaining active conversations to remaining agy processes
    let pIdx = 0;
    const remainingProcs = agyProcs.filter((p) => !usedPids.has(p.pid));
    for (const c of activeConvs) {
      if (!c.proc && pIdx < remainingProcs.length) {
        const hit = remainingProcs[pIdx++];
        const host = detectHostApp(hit.pid, procByPid);
        c.proc = { pid: hit.pid, hostPid: host.hostPid, tty: "", cpu: 0, hostApp: host.app };
        convToProc.set(c.id, c.proc);
      }
    }
  }

  const activeCount = conversations.filter((c) => c.status === "active").length;
  const busyCount = IS_WIN
    ? conversations.filter((c) => c.isLive).length
    : processes.filter((p) => p.cpu >= 5.0).length;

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

function loadHomeHubConfig() {
  const envToken = (process.env.HOMEHUB_API_TOKEN || "").trim();
  const envUrl = (process.env.HOMEHUB_BASE_URL || "").trim();
  if (envToken) {
    return {
      baseUrl: (envUrl || HOMEHUB_DEFAULT_URL).replace(/\/+$/, ""),
      token: envToken,
    };
  }
  const candidates = [
    path.join(os.homedir(), ".mira", "homehub.json"),
    path.join(__dirname, "..", "homehub.local.json"),
  ];
  for (const cfgPath of candidates) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (parsed && typeof parsed.token === "string" && parsed.token.trim()) {
        return {
          baseUrl: String(parsed.baseUrl || HOMEHUB_DEFAULT_URL).trim().replace(/\/+$/, ""),
          token: parsed.token.trim(),
        };
      }
    } catch {}
  }
  return null;
}

function requestJson(urlStr, options = {}) {
  const { method = "GET", headers = {}, body = null, timeoutMs = 8000 } = options;
  return new Promise((resolve, reject) => {
    let urlObj;
    try {
      urlObj = new URL(urlStr);
    } catch (e) {
      reject(e);
      return;
    }
    const payloadStr = body == null ? null : JSON.stringify(body);
    const reqHeaders = {
      Accept: "application/json",
      "User-Agent": "mira-agents-plugin/1.0",
      ...headers,
    };
    if (payloadStr != null) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payloadStr, "utf8");
    }
    const mod = urlObj.protocol === "http:" ? http : https;
    const req = mod.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === "http:" ? 80 : 443),
        path: `${urlObj.pathname}${urlObj.search}`,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode || 0}`));
            return;
          }
          try {
            resolve(raw ? JSON.parse(raw) : {});
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Request timeout"));
    });
    req.on("error", reject);
    if (payloadStr != null) {
      req.write(payloadStr);
    }
    req.end();
  });
}

function fetchJson(urlStr, headers = {}, timeoutMs = 8000) {
  return requestJson(urlStr, { method: "GET", headers, timeoutMs });
}

function resetIsoFromHomeHub(resetTs, remSec) {
  if (typeof resetTs === "number" && resetTs > 0) {
    return new Date(resetTs * 1000).toISOString();
  }
  if (typeof remSec === "number" && remSec > 0) {
    return new Date(Date.now() + remSec * 1000).toISOString();
  }
  return "";
}

async function pollQuota(manual = false) {
  if (quotaInFlight) return;
  quotaInFlight = true;
  if (manual) {
    quotaRefreshing = true;
    renderAll();
  }
  try {
    const cfg = loadHomeHubConfig();
    if (!cfg) {
      latestQuota.offline = true;
      latestQuota.error = "No HomeHub token";
      return;
    }
    const data = await fetchJson(
      `${cfg.baseUrl}/v1/quota`,
      { Authorization: `Bearer ${cfg.token}` },
      8000
    );
    const accounts = Array.isArray(data && data.accounts) ? data.accounts : [];
    const rec = String((data && data.recommended) || "").trim();
    const acc =
      accounts.find((a) => a && (a.name === rec || a.email === rec)) ||
      accounts[0] ||
      null;
    if (!acc) {
      latestQuota.offline = false;
      latestQuota.error = "No quota account";
      return;
    }
    const accName = String(acc.name || rec || "").trim();
    const clampPct = (v) =>
      typeof v === "number" && Number.isFinite(v)
        ? Math.max(0, Math.min(100, Math.round(v)))
        : null;
    const buckets = {
      "gemini-5h": {
        remainingPct: clampPct(acc.h5_pct),
        resetTime: resetIsoFromHomeHub(acc.h5_reset_ts, acc.h5_rem_sec),
        name: "Five Hour Limit Remaining",
        account: accName,
      },
      "gemini-weekly": {
        remainingPct: clampPct(acc.wk_pct),
        resetTime: resetIsoFromHomeHub(acc.wk_reset_ts, acc.wk_rem_sec),
        name: "Weekly Limit Remaining",
        account: accName,
      },
    };
    latestQuota = {
      buckets,
      account: accName,
      updatedAt: Date.now(),
      offline: false,
      error: null,
    };
  } catch (e) {
    latestQuota.offline = true;
    latestQuota.error = e.message;
  } finally {
    quotaInFlight = false;
    quotaRefreshing = false;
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

  // Secondary info (account + reset countdown, offline, or refreshing indicator)
  const resetStr = b ? formatResetUntil(b.resetTime) : "";
  const accName = (b && b.account) || latestQuota.account || "";
  let subText;
  if (quotaRefreshing) {
    subText = "Refreshing...";
  } else if (latestQuota.offline) {
    subText = accName ? `Offline · ${accName}` : "Offline";
  } else if (accName && resetStr) {
    subText = `${accName} · ${resetStr}`;
  } else if (resetStr) {
    subText = `Reset in ${resetStr}`;
  } else if (accName) {
    subText = accName;
  } else {
    subText = latestQuota.updatedAt ? "HomeHub" : "Loading...";
  }
  const borderColor = quotaRefreshing ? "#38bdf8" : latestQuota.offline ? "#64748b" : color;
  const subColor = quotaRefreshing ? "#38bdf8" : latestQuota.offline ? "#f87171" : "#94a3b8";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="284" height="132" viewBox="0 0 284 132">
  <rect width="284" height="132" rx="18" fill="#0f172a"/>
  <rect x="3" y="3" width="278" height="126" rx="15" fill="none" stroke="${borderColor}" stroke-width="3.5" stroke-opacity="0.85"/>
  <text x="16" y="42" fill="#e2e8f0" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="24" font-weight="800">${esc(title)}</text>
  <text x="268" y="44" text-anchor="end" fill="${color}" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="34" font-weight="900">${esc(pctText)}</text>
  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="10" fill="#1e293b" stroke="#334155" stroke-width="2"/>
  ${fillW > 0 ? `<rect x="${barX}" y="${barY}" width="${Math.max(12, fillW)}" height="${barH}" rx="10" fill="${color}"/>` : ""}
  <text x="142" y="116" text-anchor="middle" fill="${subColor}" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="18" font-weight="600">${esc(subText)}</text>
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

function applyPurifierData(data) {
  if (!data || typeof data !== "object") return;
  const src = data.status && typeof data.status === "object" ? data.status : data;
  const online = src.online !== false;
  latestPurifier = {
    ...latestPurifier,
    online,
    power: typeof src.power === "boolean" ? src.power : latestPurifier.power,
    mode: typeof src.mode === "string" ? src.mode.toLowerCase() : latestPurifier.mode,
    fanLevel: typeof src.fan_level === "number" ? src.fan_level : latestPurifier.fanLevel,
    pm25: typeof src.pm25 === "number" && Number.isFinite(src.pm25) ? Math.round(src.pm25) : latestPurifier.pm25,
    airQuality: typeof src.air_quality === "string" ? src.air_quality.toLowerCase() : latestPurifier.airQuality,
    filterLifePct:
      typeof src.filter_life_pct === "number" && Number.isFinite(src.filter_life_pct)
        ? Math.round(src.filter_life_pct)
        : latestPurifier.filterLifePct,
    fault: typeof src.fault === "string" ? src.fault : latestPurifier.fault,
    updatedAt: Date.now(),
    offline: !online,
    error: null,
  };
}

async function fetchStudySensor(cfg) {
  try {
    const air = await fetchJson(
      `${cfg.baseUrl}/v1/air`,
      { Authorization: `Bearer ${cfg.token}` },
      8000
    );
    const sensors = Array.isArray(air && air.sensors) ? air.sensors : [];
    const study = sensors.find(
      (s) =>
        s &&
        (String(s.room || "").toLowerCase() === "study" ||
          String(s.alias || "").toLowerCase() === "air_1" ||
          String(s.label || "").toUpperCase() === "STUDY")
    );
    if (
      study &&
      study.online === true &&
      study.stale !== true &&
      typeof study.pm25 === "number" &&
      Number.isFinite(study.pm25)
    ) {
      latestPurifier.studyPm25 = Math.round(study.pm25);
      latestPurifier.studyOnline = true;
      return;
    }
  } catch {}
  latestPurifier.studyOnline = false;
  latestPurifier.studyPm25 = null;
}

async function pollPurifier() {
  if (purifierInFlight) return;
  purifierInFlight = true;
  try {
    const cfg = loadHomeHubConfig();
    if (!cfg) {
      latestPurifier.offline = true;
      latestPurifier.error = "No HomeHub token";
      return;
    }
    const data = await fetchJson(
      `${cfg.baseUrl}/v1/purifier`,
      { Authorization: `Bearer ${cfg.token}` },
      8000
    );
    applyPurifierData(data);
    if (!latestPurifier.power || latestPurifier.offline) {
      await fetchStudySensor(cfg);
    }
  } catch (e) {
    latestPurifier.offline = true;
    latestPurifier.error = e.message;
  } finally {
    purifierInFlight = false;
    renderAll();
  }
}

function getNextPurifierPreset() {
  if (!latestPurifier.power) {
    return PURIFIER_PRESETS[0]; // AUTO
  }
  const idx = PURIFIER_PRESETS.findIndex((p) => {
    if (p.mode !== latestPurifier.mode) return false;
    if (p.mode === "manual") return p.fanLevel === latestPurifier.fanLevel;
    return true;
  });
  return PURIFIER_PRESETS[(idx + 1) % PURIFIER_PRESETS.length];
}

async function controlPurifier(payload, busyLabel) {
  latestPurifier.busyLabel = busyLabel || "SYNC...";
  renderAll();
  try {
    const cfg = loadHomeHubConfig();
    if (!cfg) {
      latestPurifier.offline = true;
      latestPurifier.error = "No HomeHub token";
      return;
    }
    const res = await requestJson(`${cfg.baseUrl}/v1/purifier/control`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.token}` },
      body: payload,
      timeoutMs: 10000,
    });
    if (res && typeof res === "object") {
      applyPurifierData(res);
    }
    // Fetch fresh state so pm25 / mode / power are guaranteed in sync
    const fresh = await fetchJson(
      `${cfg.baseUrl}/v1/purifier`,
      { Authorization: `Bearer ${cfg.token}` },
      8000
    );
    applyPurifierData(fresh);
    if (!latestPurifier.power || latestPurifier.offline) {
      await fetchStudySensor(cfg);
    }
  } catch (e) {
    latestPurifier.offline = true;
    latestPurifier.error = e.message;
  } finally {
    latestPurifier.busyLabel = "";
    renderAll();
  }
}

function purifierModeLabel(p) {
  if (!p.power) return "OFF";
  if (p.mode === "auto") return "ON · AUTO";
  if (p.mode === "sleep") return "ON · SLEEP";
  if (p.mode === "manual") return `ON · M${p.fanLevel || 1}`;
  return "ON";
}

function purifierAirTier(pm25) {
  if (pm25 == null) {
    return { level: "unknown", label: "WAIT", color: "#64748b" };
  }
  if (pm25 <= 35) {
    return { level: "good", label: "FRESH", color: "#22c55e" };
  }
  if (pm25 <= 75) {
    return { level: "fair", label: "FAIR", color: "#f59e0b" };
  }
  return { level: "poor", label: "POOR", color: "#ef4444" };
}

function renderAirIconSvg(level, color, opacity) {
  if (level === "good") {
    // Fresh leaf + clean breeze icon (42x42 centered around x=34, y=72)
    return `<g opacity="${opacity}">
    <path d="M18 85 C18 64, 34 52, 50 52 C50 69, 41 85, 22 85 Z" fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="3" stroke-linejoin="round"/>
    <path d="M17 88 C24 80, 34 71, 46 58" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M14 60 Q22 55 29 59" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" opacity="0.8"/>
  </g>`;
  }
  if (level === "fair") {
    // Moderate haze / warning triangle icon
    return `<g opacity="${opacity}">
    <path d="M34 51 L52 84 L16 84 Z" fill="${color}" fill-opacity="0.2" stroke="${color}" stroke-width="3" stroke-linejoin="round"/>
    <line x1="34" y1="62" x2="34" y2="73" stroke="${color}" stroke-width="3.2" stroke-linecap="round"/>
    <circle cx="34" cy="79" r="2.2" fill="${color}"/>
  </g>`;
  }
  if (level === "poor") {
    // Severe pollution alert octagon/exclamation icon
    return `<g opacity="${opacity}">
    <polygon points="26,51 42,51 52,61 52,77 42,87 26,87 16,77 16,61" fill="${color}" fill-opacity="0.25" stroke="${color}" stroke-width="3" stroke-linejoin="round"/>
    <line x1="34" y1="60" x2="34" y2="73" stroke="${color}" stroke-width="3.5" stroke-linecap="round"/>
    <circle cx="34" cy="80" r="2.5" fill="${color}"/>
  </g>`;
  }
  return `<g opacity="0.6">
    <circle cx="34" cy="70" r="16" fill="none" stroke="${color}" stroke-width="3" stroke-dasharray="5 4"/>
  </g>`;
}

function renderPurifierSvg() {
  const p = latestPurifier;
  const isBusy = Boolean(p.busyLabel);
  const isOffline = p.offline && !isBusy;
  const isOn = p.power && !isOffline;

  // When powered off, prefer live (online & non-stale) study PTH9BW sensor;
  // automatically fall back to purifier's own PM2.5 if study sensor is offline.
  const useStudyFallback = !isOn && p.studyOnline && p.studyPm25 != null;
  const displayPm25 = useStudyFallback ? p.studyPm25 : p.pm25;
  const pmUnitLabel = useStudyFallback ? "STUDY µg" : "PM2.5 µg";

  const tier = purifierAirTier(displayPm25);

  const accent = isBusy ? "#38bdf8" : isOffline ? "#64748b" : tier.color;
  const borderOpacity = isBusy ? "0.95" : isOn ? "0.9" : "0.45";
  const iconOpacity = isOn || isBusy ? "1" : "0.55";

  const pillText = isBusy ? p.busyLabel : isOffline ? "OFFLINE" : purifierModeLabel(p);
  const pillColor = isBusy ? "#38bdf8" : isOffline ? "#f87171" : isOn ? accent : "#94a3b8";
  const pillBg = isBusy ? "#38bdf8" : isOffline ? "#ef4444" : isOn ? accent : "#475569";

  const pmText = displayPm25 == null ? "--" : String(displayPm25);
  const pmColor = isOffline ? "#94a3b8" : isOn ? "#f8fafc" : "#cbd5e1";
  const pmSize = pmText.length >= 3 ? 32 : 40;

  const leftFooter = isOffline ? "OFFLINE" : tier.label;
  const leftFooterColor = isOffline ? "#f87171" : tier.color;
  const rightFooter = p.filterLifePct != null ? `FLT ${p.filterLifePct}%` : "PM2.5";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="18" fill="#0f172a"/>
  <rect x="3" y="3" width="138" height="138" rx="15" fill="none" stroke="${accent}" stroke-width="3.2" stroke-opacity="${borderOpacity}"/>
  <rect x="12" y="11" width="120" height="24" rx="12" fill="${pillBg}" fill-opacity="0.22"/>
  <circle cx="24" cy="23" r="4.5" fill="${pillColor}"/>
  <text x="35" y="28" fill="${pillColor}" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="13" font-weight="800">${esc(pillText)}</text>
  ${renderAirIconSvg(tier.level, accent, iconOpacity)}
  <text x="130" y="82" text-anchor="end" fill="${pmColor}" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="${pmSize}" font-weight="900">${esc(pmText)}</text>
  <text x="130" y="99" text-anchor="end" fill="#94a3b8" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="12" font-weight="700">${esc(pmUnitLabel)}</text>
  <line x1="12" y1="110" x2="132" y2="110" stroke="#1e293b" stroke-width="1.5"/>
  <text x="14" y="130" fill="${leftFooterColor}" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="13" font-weight="800">${esc(leftFooter)}</text>
  <text x="130" y="130" text-anchor="end" fill="#94a3b8" font-family="-apple-system,Segoe UI,Arial,sans-serif" font-size="12" font-weight="600">${esc(rightFooter)}</text>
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
  } else if (info.action === "com.mira.agents.purifier") {
    setImage(context, renderPurifierSvg());
  }
}

function renderAll() {
  for (const ctx of contexts.keys()) {
    renderContext(ctx);
  }
}

function focusSessionWin(item) {
  const proc = item && item.proc ? item.proc : null;
  const targetPid = proc && (proc.hostPid || proc.pid) ? parseInt(proc.hostPid || proc.pid, 10) : 0;
  const safePid = Number.isFinite(targetPid) ? targetPid : 0;
  const hostApp = proc ? proc.hostApp : "WinTerm";
  const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class MiraWinFocus {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

  public static IntPtr FindWindowForPid(uint targetPid, string preferredClass) {
    IntPtr fallback = IntPtr.Zero;
    IntPtr preferred = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid != targetPid) return true;
      if (!IsWindowVisible(hWnd)) return true;
      var sb = new StringBuilder(128);
      GetClassName(hWnd, sb, sb.Capacity);
      string cls = sb.ToString();
      if (cls == "PseudoConsoleWindow" || cls == "IME" || cls == "MSCTFIME UI" || cls == "tooltips_class32") {
        return true;
      }
      if (!string.IsNullOrEmpty(preferredClass) && cls == preferredClass) {
        preferred = hWnd;
        return false;
      }
      if (fallback == IntPtr.Zero && GetWindowTextLength(hWnd) > 0) {
        fallback = hWnd;
      }
      return true;
    }, IntPtr.Zero);
    return preferred != IntPtr.Zero ? preferred : fallback;
  }

  public static bool Focus(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    if (IsIconic(hWnd)) ShowWindowAsync(hWnd, 9);
    SwitchToThisWindow(hWnd, true);
    BringWindowToTop(hWnd);
    return SetForegroundWindow(hWnd);
  }
}
"@
$targetPid = ${safePid}
$preferClass = "${hostApp === "WinTerm" ? "CASCADIA_HOSTING_WINDOW_CLASS" : ""}"
$hwnd = [IntPtr]::Zero
$resolvedPid = $targetPid

if ($targetPid -gt 0) {
  $hwnd = [MiraWinFocus]::FindWindowForPid([uint32]$targetPid, $preferClass)
}
if ($hwnd -eq [IntPtr]::Zero -and $preferClass -ne "") {
  $hwnd = [MiraWinFocus]::FindWindow($preferClass, $null)
}
if ($hwnd -eq [IntPtr]::Zero) {
  foreach ($name in @("WindowsTerminal", "wezterm-gui", "Rex", "Code", "Alacritty")) {
    $cls = if ($name -eq "WindowsTerminal") { "CASCADIA_HOSTING_WINDOW_CLASS" } else { "" }
    $procs = Get-Process -Name $name -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      $h = [MiraWinFocus]::FindWindowForPid([uint32]$p.Id, $cls)
      if ($h -ne [IntPtr]::Zero) { $hwnd = $h; $resolvedPid = $p.Id; break }
    }
    if ($hwnd -ne [IntPtr]::Zero) { break }
  }
}
$ok = $false
if ($hwnd -ne [IntPtr]::Zero) {
  $ok = [MiraWinFocus]::Focus($hwnd)
}
Write-Output ("FOCUS targetPid=" + $targetPid + " resolvedPid=" + $resolvedPid + " hwnd=" + $hwnd + " ok=" + $ok)
`;
  const encoded = Buffer.from(psScript, "utf16le").toString("base64");
  execFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
    { timeout: 8000, windowsHide: true },
    () => {}
  );
}

function focusSession(item) {
  if (IS_WIN) {
    focusSessionWin(item);
    return;
  }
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
    pollPurifier();
    if (!pollTimer) {
      pollTimer = setInterval(pollAgents, POLL_MS);
    }
    if (!quotaTimer) {
      quotaTimer = setInterval(pollQuota, QUOTA_POLL_MS);
    }
    if (!purifierTimer) {
      purifierTimer = setInterval(pollPurifier, PURIFIER_POLL_MS);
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
      contexts.set(context, { action, settings, scrollOffset: 0, pressTimer: null, longPressFired: false });
      renderContext(context);
      if (action === "com.mira.agents.purifier") {
        pollPurifier();
      } else {
        pollAgents();
      }
    } else if (event === "willDisappear") {
      const prev = contexts.get(context);
      if (prev && prev.pressTimer) clearTimeout(prev.pressTimer);
      contexts.delete(context);
    } else if (event === "didReceiveSettings") {
      const prev = contexts.get(context) || { action, scrollOffset: 0, pressTimer: null, longPressFired: false };
      contexts.set(context, { ...prev, action: action || prev.action, settings, scrollOffset: 0 });
      renderContext(context);
    } else if (event === "keyDown" || event === "dialDown") {
      const info = contexts.get(context);
      if (info && info.action === "com.mira.agents.purifier") {
        if (info.pressTimer) clearTimeout(info.pressTimer);
        info.longPressFired = false;
        info.pressTimer = setTimeout(() => {
          info.pressTimer = null;
          info.longPressFired = true;
          if (latestPurifier.power) {
            controlPurifier({ power: false }, "POWER OFF");
          } else {
            controlPurifier({ power: true, mode: "auto" }, "ON · AUTO");
          }
        }, LONG_PRESS_MS);
      }
    } else if (event === "keyUp" || event === "dialUp" || event === "touchTap") {
      const info = contexts.get(context);
      if (info && info.action === "com.mira.agents.purifier") {
        if (info.pressTimer) {
          clearTimeout(info.pressTimer);
          info.pressTimer = null;
        }
        if (info.longPressFired) {
          info.longPressFired = false;
          return;
        }
        const preset = getNextPurifierPreset();
        controlPurifier(preset.payload, `-> ${preset.label}`);
      } else if (info && info.action === "com.mira.agents.quota") {
        pollQuota(true);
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
    if (purifierTimer) clearInterval(purifierTimer);
    process.exit(0);
  });

  ws.on("error", () => {});
}

start();
