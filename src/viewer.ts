import * as http from "node:http";
import * as path from "node:path";
import { loadTapeFile } from "./tape.js";

function renderViewerHtml(fileName: string, displayPath: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>mcp-tape — ${escapeHtml(fileName)}</title>
  <style>
    :root {
      --bg: #0b0e14;
      --panel: #111622;
      --panel-2: #161d2d;
      --border: #232c3f;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
      --green: #3fb950;
      --green-bg: rgba(63, 185, 80, 0.14);
      --red: #f85149;
      --red-bg: rgba(248, 81, 73, 0.14);
      --amber: #d29922;
      --amber-bg: rgba(210, 153, 34, 0.15);
      --purple: #bc8cff;
      --purple-bg: rgba(188, 140, 255, 0.15);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      height: 100%;
      overflow: hidden;
    }

    .app {
      display: flex;
      flex-direction: column;
      height: 100vh;
    }

    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 20px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      gap: 16px;
      flex-shrink: 0;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .logo {
      font-family: var(--mono);
      font-weight: 700;
      font-size: 15px;
      padding: 5px 10px;
      border-radius: 6px;
      background: linear-gradient(135deg, rgba(88,166,255,0.22), rgba(188,140,255,0.22));
      border: 1px solid rgba(88,166,255,0.35);
      color: #fff;
      letter-spacing: -0.02em;
      flex-shrink: 0;
    }

    .transport-badge {
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      flex-shrink: 0;
    }
    .transport-stdio {
      background: rgba(88, 166, 255, 0.14);
      border-color: rgba(88, 166, 255, 0.4);
      color: var(--accent);
    }
    .transport-http {
      background: rgba(63, 185, 80, 0.14);
      border-color: rgba(63, 185, 80, 0.4);
      color: var(--green);
    }

    .meta-title {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .tape-title-row {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .tape-name {
      font-family: var(--mono);
      font-size: 13px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .tape-cmd {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .header-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-shrink: 0;
    }

    button {
      background: var(--panel-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    button:hover {
      border-color: var(--accent);
      background: #1c2538;
    }

    .btn-primary {
      background: rgba(88, 166, 255, 0.15);
      border-color: rgba(88, 166, 255, 0.45);
      color: #cce5ff;
    }
    .btn-primary:hover {
      background: rgba(88, 166, 255, 0.25);
      border-color: var(--accent);
    }

    .loop-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 20px;
      background: rgba(248, 81, 73, 0.14);
      border-bottom: 1px solid rgba(248, 81, 73, 0.45);
      color: #ffdcd7;
      font-size: 12.5px;
      flex-shrink: 0;
    }
    .loop-banner.visible {
      display: flex;
    }
    .loop-banner-title {
      font-family: var(--mono);
      font-weight: 700;
      color: var(--red);
      margin-right: 8px;
    }
    .loop-banner-meta {
      font-family: var(--mono);
      font-size: 11px;
      color: #ffb8b2;
      flex-shrink: 0;
    }

    .stats {
      display: grid;
      grid-template-columns: repeat(4, minmax(120px, 1fr));
      gap: 12px;
      padding: 12px 20px;
      background: var(--bg);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .stat-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 14px;
    }

    .stat-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 4px;
    }

    .stat-value {
      font-family: var(--mono);
      font-size: 20px;
      font-weight: 700;
    }

    .toolbar {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 20px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      flex-wrap: wrap;
    }

    .search-input {
      flex: 1;
      min-width: 220px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 6px;
      padding: 7px 12px;
      font-size: 13px;
      font-family: var(--mono);
      outline: none;
    }
    .search-input:focus {
      border-color: var(--accent);
    }

    .chip {
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 12px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--muted);
      cursor: pointer;
    }
    .chip.active {
      background: rgba(88, 166, 255, 0.16);
      border-color: var(--accent);
      color: var(--accent);
    }

    .workspace {
      display: grid;
      grid-template-columns: minmax(420px, 1.05fr) minmax(380px, 1fr);
      flex: 1;
      min-height: 0;
    }

    .timeline-pane {
      border-right: 1px solid var(--border);
      overflow-y: auto;
      background: var(--bg);
    }

    .inspector-pane {
      overflow-y: auto;
      background: var(--panel);
      padding: 18px 20px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    thead th {
      position: sticky;
      top: 0;
      background: var(--panel);
      color: var(--muted);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      text-align: left;
      padding: 9px 12px;
      border-bottom: 1px solid var(--border);
      z-index: 2;
    }

    tbody tr {
      border-bottom: 1px solid rgba(35, 44, 63, 0.65);
      cursor: pointer;
      transition: background 0.1s;
    }
    tbody tr:hover {
      background: rgba(88, 166, 255, 0.06);
    }
    tbody tr.selected {
      background: rgba(88, 166, 255, 0.14);
    }

    td {
      padding: 9px 12px;
      vertical-align: middle;
    }

    .idx {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
      width: 44px;
    }

    .method-cell {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    .method-name {
      font-family: var(--mono);
      font-weight: 600;
      font-size: 12.5px;
    }

    .tool-name {
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--accent);
    }

    .badges {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 999px;
      font-family: var(--mono);
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .pill-ok { background: var(--green-bg); color: var(--green); }
    .pill-err { background: var(--red-bg); color: var(--red); }
    .pill-notify { background: rgba(139, 148, 158, 0.15); color: var(--muted); }
    .pill-replay { background: var(--purple-bg); color: var(--purple); }
    .pill-delay { background: var(--amber-bg); color: var(--amber); }
    .pill-fail { background: var(--red-bg); color: var(--red); }
    .pill-corrupt { background: var(--purple-bg); color: var(--purple); }
    .pill-http { background: rgba(63, 185, 80, 0.12); color: var(--green); }
    .pill-stdio { background: rgba(88, 166, 255, 0.12); color: var(--accent); }

    .latency-cell {
      width: 140px;
    }
    .latency-text {
      font-family: var(--mono);
      font-size: 12px;
      margin-bottom: 4px;
    }
    .latency-track {
      width: 100%;
      height: 5px;
      border-radius: 999px;
      background: var(--panel-2);
      overflow: hidden;
    }
    .latency-bar {
      height: 100%;
      border-radius: 999px;
      background: var(--accent);
    }
    .latency-bar.slow { background: var(--amber); }
    .latency-bar.err { background: var(--red); }

    .empty-state {
      color: var(--muted);
      text-align: center;
      padding: 48px 20px;
      font-size: 13px;
    }

    .inspector-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 14px;
    }

    .inspector-title {
      font-family: var(--mono);
      font-size: 16px;
      font-weight: 700;
      margin: 0 0 4px 0;
    }

    .inspector-sub {
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--muted);
    }

    .fault-box {
      background: rgba(210, 153, 34, 0.1);
      border: 1px solid rgba(210, 153, 34, 0.35);
      border-radius: 8px;
      padding: 10px 14px;
      margin-bottom: 16px;
    }
    .fault-box-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--amber);
      margin-bottom: 6px;
    }
    .fault-item {
      font-family: var(--mono);
      font-size: 12px;
      margin: 3px 0;
    }

    .json-section {
      margin-bottom: 16px;
    }

    .json-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
    }

    .json-label {
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
    }

    pre {
      margin: 0;
      padding: 12px 14px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.5;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .jk { color: #79c0ff; }
    .js { color: #a5d6ff; }
    .jn { color: #7ee787; }
    .jb { color: #ff7b72; }
    .jnull { color: #ffa657; font-weight: 600; }

    @media (max-width: 920px) {
      .workspace { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
      .timeline-pane { border-right: none; border-bottom: 1px solid var(--border); }
      .stats { grid-template-columns: repeat(2, 1fr); }
    }
  </style>
</head>
<body>
  <div class="app">
    <header>
      <div class="brand">
        <div class="logo">mcp-tape</div>
        <div class="meta-title">
          <div class="tape-title-row">
            <span class="tape-name" id="tapeName">${escapeHtml(fileName)}</span>
            <span class="transport-badge transport-stdio" id="transportBadge">STDIO</span>
          </div>
          <div class="tape-cmd" id="tapeMeta">Loading tape...</div>
        </div>
      </div>
      <div class="header-actions">
        <button id="copyReplayBtn" class="btn-primary" type="button">Copy Replay Command</button>
        <button id="refreshBtn" type="button">Refresh Tape</button>
      </div>
    </header>

    <div class="loop-banner" id="loopBanner" role="alert">
      <div>
        <span class="loop-banner-title">RETRY LOOP DETECTED</span>
        <span id="loopBannerText"></span>
      </div>
      <div class="loop-banner-meta" id="loopBannerMeta"></div>
    </div>

    <section class="stats">
      <div class="stat-card">
        <div class="stat-label">Total Events</div>
        <div class="stat-value" id="statTotal">-</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Avg Latency</div>
        <div class="stat-value" id="statLatency">-</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Errors</div>
        <div class="stat-value" id="statErrors" style="color: var(--red)">-</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Injected Faults</div>
        <div class="stat-value" id="statFaults" style="color: var(--amber)">-</div>
      </div>
    </section>

    <section class="toolbar">
      <input id="searchInput" class="search-input" type="search" placeholder="Filter by method, tool name, or JSON payload..." />
      <button class="chip active" data-filter="all" type="button">All</button>
      <button class="chip" data-filter="tools" type="button">tools/call</button>
      <button class="chip" data-filter="errors" type="button">Errors</button>
      <button class="chip" data-filter="faults" type="button">Faults Only</button>
    </section>

    <main class="workspace">
      <div class="timeline-pane">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Method / Tool</th>
              <th>Status &amp; Faults</th>
              <th>Latency</th>
            </tr>
          </thead>
          <tbody id="timelineBody"></tbody>
        </table>
      </div>
      <div class="inspector-pane" id="inspectorPane">
        <div class="empty-state">Select a call from the timeline to inspect its JSON-RPC request, response, and injected faults.</div>
      </div>
    </main>
  </div>

  <script>
    const TAPE_DISPLAY_PATH = ${JSON.stringify(displayPath)};
    let tapeData = null;
    let selectedIndex = null;
    let activeFilter = "all";

    function escapeHtmlStr(str) {
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function copyTextToClipboard(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text);
      }
      const el = document.createElement("textarea");
      el.value = text;
      el.style.position = "fixed";
      el.style.opacity = "0";
      document.body.appendChild(el);
      el.select();
      document.execCommand("copy");
      document.body.removeChild(el);
      return Promise.resolve();
    }

    function detectTransport(tape) {
      if (!tape) return "stdio";
      if (tape.transport === "http" || tape.targetUrl) return "http";
      return "stdio";
    }

    function buildReplayCommand(tape) {
      const transport = detectTransport(tape);
      const safePath = JSON.stringify(TAPE_DISPLAY_PATH);
      if (transport === "http") {
        return "mcp-tape http-proxy --replay " + safePath + " --port 4120";
      }
      return "mcp-tape proxy --replay " + safePath;
    }

    function highlightJson(obj) {
      const json = JSON.stringify(obj, null, 2);
      return escapeHtmlStr(json).replace(
        /("(\\\\u[a-zA-Z0-9]{4}|\\\\[^u]|[^\\\\"])*"(\\s*:)?|\\b(true|false|null)\\b|-?\\d+(?:\\.\\d*)?(?:[eE][+\\-]?\\d+)?)/g,
        (match) => {
          let cls = "jn";
          if (/^"/.test(match)) {
            cls = /:$/.test(match) ? "jk" : "js";
          } else if (/true|false/.test(match)) {
            cls = "jb";
          } else if (/null/.test(match)) {
            cls = "jnull";
          }
          return '<span class="' + cls + '">' + match + "</span>";
        }
      );
    }

    function getFilteredEntries() {
      if (!tapeData || !Array.isArray(tapeData.entries)) return [];
      const q = document.getElementById("searchInput").value.trim().toLowerCase();
      return tapeData.entries.filter((entry) => {
        if (activeFilter === "tools" && entry.method !== "tools/call") return false;
        if (activeFilter === "errors" && !(entry.response && entry.response.error)) return false;
        if (activeFilter === "faults" && (!entry.faults || entry.faults.length === 0)) return false;
        if (!q) return true;
        const hay = (
          entry.method + " " +
          (entry.toolName || "") + " " +
          JSON.stringify(entry.request) + " " +
          JSON.stringify(entry.response || {})
        ).toLowerCase();
        return hay.includes(q);
      });
    }

    function renderHeaderAndStats() {
      const entries = tapeData.entries || [];
      const reqs = entries.filter((e) => e.kind === "request");
      const totalDuration = reqs.reduce((acc, e) => acc + (e.durationMs || 0), 0);
      const avgLatency = reqs.length > 0 ? Math.round(totalDuration / reqs.length) : 0;
      const errors = entries.filter((e) => e.response && e.response.error).length;
      const faults = entries.reduce((acc, e) => acc + (e.faults ? e.faults.length : 0), 0);

      document.getElementById("statTotal").textContent = String(entries.length);
      document.getElementById("statLatency").textContent = avgLatency + "ms";
      document.getElementById("statErrors").textContent = String(errors);
      document.getElementById("statFaults").textContent = String(faults);

      const transport = detectTransport(tapeData);
      const badge = document.getElementById("transportBadge");
      badge.textContent = transport.toUpperCase();
      badge.className = "transport-badge " + (transport === "http" ? "transport-http" : "transport-stdio");

      const cmdStr = tapeData.targetUrl
        ? "target " + tapeData.targetUrl
        : tapeData.command && tapeData.command.length
        ? "$ " + tapeData.command.join(" ")
        : "Recorded session";
      document.getElementById("tapeMeta").textContent =
        cmdStr + " • Created " + new Date(tapeData.createdAt).toLocaleString();

      const loopBanner = document.getElementById("loopBanner");
      if (tapeData.loopDetected) {
        const ld = tapeData.loopDetected;
        document.getElementById("loopBannerText").textContent = ld.message;
        document.getElementById("loopBannerMeta").textContent =
          "tool=" + ld.toolName + " • count=" + ld.count + " • maxRetries=" + ld.maxRetries;
        loopBanner.classList.add("visible");
      } else {
        loopBanner.classList.remove("visible");
      }

      const replayBtn = document.getElementById("copyReplayBtn");
      replayBtn.title = buildReplayCommand(tapeData);
    }

    function renderTimeline() {
      const tbody = document.getElementById("timelineBody");
      const filtered = getFilteredEntries();

      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="empty-state">No matching JSON-RPC events found.</td></tr>';
        return;
      }

      const maxDuration = Math.max(
        1,
        ...tapeData.entries.map((e) => e.durationMs || 0)
      );

      tbody.innerHTML = filtered.map((entry) => {
        const isSelected = entry.index === selectedIndex;
        const hasErr = Boolean(entry.response && entry.response.error);
        const isNotify = entry.kind === "notification";
        const pct = Math.max(3, Math.round(((entry.durationMs || 0) / maxDuration) * 100));
        const entryTransport = entry.transport || detectTransport(tapeData);

        const pills = [];
        pills.push('<span class="pill ' + (entryTransport === "http" ? "pill-http" : "pill-stdio") + '">' + entryTransport + '</span>');
        if (isNotify) {
          pills.push('<span class="pill pill-notify">NOTIFY</span>');
        } else if (hasErr) {
          pills.push('<span class="pill pill-err">ERR ' + escapeHtmlStr(entry.response.error.code) + '</span>');
        } else {
          pills.push('<span class="pill pill-ok">OK</span>');
        }
        if (entry.replayed) {
          pills.push('<span class="pill pill-replay">REPLAY</span>');
        }
        for (const f of entry.faults || []) {
          const cls = f.kind === "delay" ? "pill-delay" : f.kind === "fail" ? "pill-fail" : "pill-corrupt";
          const label = f.kind === "delay" && f.delayMs ? "DELAY " + f.delayMs + "ms" : f.kind.toUpperCase();
          pills.push('<span class="pill ' + cls + '">' + escapeHtmlStr(label) + '</span>');
        }

        const barClass = hasErr ? "err" : (entry.durationMs || 0) >= 500 ? "slow" : "";

        return (
          '<tr data-index="' + entry.index + '" class="' + (isSelected ? "selected" : "") + '">' +
            '<td class="idx">#' + entry.index + '</td>' +
            '<td><div class="method-cell">' +
              '<span class="method-name">' + escapeHtmlStr(entry.method) + '</span>' +
              (entry.toolName ? '<span class="tool-name">tool: ' + escapeHtmlStr(entry.toolName) + '</span>' : '') +
            '</div></td>' +
            '<td><div class="badges">' + pills.join("") + '</div></td>' +
            '<td class="latency-cell">' +
              '<div class="latency-text">' + (isNotify ? "-" : (entry.durationMs || 0) + "ms") + '</div>' +
              (isNotify ? "" : '<div class="latency-track"><div class="latency-bar ' + barClass + '" style="width:' + pct + '%"></div></div>') +
            '</td>' +
          '</tr>'
        );
      }).join("");

      tbody.querySelectorAll("tr[data-index]").forEach((row) => {
        row.addEventListener("click", () => {
          selectedIndex = Number(row.getAttribute("data-index"));
          renderTimeline();
          renderInspector();
        });
      });
    }

    function extractParsedToolJson(entry) {
      const content = entry.response && entry.response.result && entry.response.result.content;
      if (!Array.isArray(content)) return null;
      const parsedBlocks = [];
      for (const item of content) {
        if (item && typeof item.text === "string") {
          try {
            parsedBlocks.push(JSON.parse(item.text));
          } catch {}
        }
      }
      return parsedBlocks.length === 1 ? parsedBlocks[0] : parsedBlocks.length > 1 ? parsedBlocks : null;
    }

    function renderInspector() {
      const pane = document.getElementById("inspectorPane");
      if (selectedIndex === null || !tapeData) {
        pane.innerHTML = '<div class="empty-state">Select a call from the timeline to inspect its JSON-RPC request, response, and injected faults.</div>';
        return;
      }
      const entry = tapeData.entries.find((e) => e.index === selectedIndex);
      if (!entry) return;
      const entryTransport = entry.transport || detectTransport(tapeData);

      const faultsHtml = (entry.faults && entry.faults.length > 0)
        ? '<div class="fault-box"><div class="fault-box-title">Injected Chaos Faults</div>' +
            entry.faults.map((f) => '<div class="fault-item">• [' + escapeHtmlStr(f.kind.toUpperCase()) + '] ' + escapeHtmlStr(f.detail) + '</div>').join("") +
          '</div>'
        : "";

      const parsedToolOutput = extractParsedToolJson(entry);
      const parsedHtml = parsedToolOutput !== null
        ? '<div class="json-section">' +
            '<div class="json-header"><span class="json-label">Decoded Tool Output (content[].text)</span></div>' +
            '<pre>' + highlightJson(parsedToolOutput) + '</pre>' +
          '</div>'
        : "";

      const responseHtml = entry.response
        ? '<div class="json-section">' +
            '<div class="json-header">' +
              '<span class="json-label">Response Payload</span>' +
              '<button type="button" id="copyResBtn">Copy JSON</button>' +
            '</div>' +
            '<pre>' + highlightJson(entry.response) + '</pre>' +
          '</div>'
        : '<div class="empty-state" style="padding: 16px;">No response (JSON-RPC notification)</div>';

      pane.innerHTML =
        '<div class="inspector-header">' +
          '<div>' +
            '<h2 class="inspector-title">' + escapeHtmlStr(entry.method) + (entry.toolName ? ' [' + escapeHtmlStr(entry.toolName) + ']' : '') + '</h2>' +
            '<div class="inspector-sub">#' + entry.index + ' • ' + entryTransport + ' • id=' + escapeHtmlStr(entry.id) + ' • ' + entry.direction + ' • ' + entry.durationMs + 'ms • ' + new Date(entry.timestamp).toLocaleTimeString() + '</div>' +
          '</div>' +
        '</div>' +
        faultsHtml +
        '<div class="json-section">' +
          '<div class="json-header">' +
            '<span class="json-label">Request Payload</span>' +
            '<button type="button" id="copyReqBtn">Copy JSON</button>' +
          '</div>' +
          '<pre>' + highlightJson(entry.request) + '</pre>' +
        '</div>' +
        parsedHtml +
        responseHtml;

      const copyReqBtn = document.getElementById("copyReqBtn");
      if (copyReqBtn) {
        copyReqBtn.addEventListener("click", () => {
          copyTextToClipboard(JSON.stringify(entry.request, null, 2));
          copyReqBtn.textContent = "Copied!";
          setTimeout(() => { copyReqBtn.textContent = "Copy JSON"; }, 1200);
        });
      }
      const copyResBtn = document.getElementById("copyResBtn");
      if (copyResBtn && entry.response) {
        copyResBtn.addEventListener("click", () => {
          copyTextToClipboard(JSON.stringify(entry.response, null, 2));
          copyResBtn.textContent = "Copied!";
          setTimeout(() => { copyResBtn.textContent = "Copy JSON"; }, 1200);
        });
      }
    }

    async function loadTape() {
      const res = await fetch("/api/tape");
      if (!res.ok) throw new Error("Failed to fetch tape");
      tapeData = await res.json();
      if (selectedIndex === null && tapeData.entries.length > 0) {
        const firstTool = tapeData.entries.find((e) => e.method === "tools/call");
        selectedIndex = firstTool ? firstTool.index : tapeData.entries[0].index;
      }
      renderHeaderAndStats();
      renderTimeline();
      renderInspector();
    }

    document.getElementById("searchInput").addEventListener("input", renderTimeline);
    document.getElementById("refreshBtn").addEventListener("click", loadTape);
    document.getElementById("copyReplayBtn").addEventListener("click", () => {
      if (!tapeData) return;
      const btn = document.getElementById("copyReplayBtn");
      copyTextToClipboard(buildReplayCommand(tapeData));
      btn.textContent = "Copied!";
      setTimeout(() => { btn.textContent = "Copy Replay Command"; }, 1400);
    });
    document.querySelectorAll(".chip[data-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".chip[data-filter]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        activeFilter = btn.getAttribute("data-filter");
        renderTimeline();
      });
    });

    loadTape().catch((err) => {
      document.getElementById("tapeMeta").textContent = "Error: " + err.message;
    });
  </script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function startViewer(
  filePath: string,
  port = 4110
): Promise<{ server: http.Server; url: string }> {
  const resolved = path.resolve(filePath);
  loadTapeFile(resolved);
  const fileName = path.basename(resolved);
  const relPath = path.relative(process.cwd(), resolved);
  const displayPath = relPath && !relPath.startsWith("..") ? relPath : resolved;

  const server = http.createServer((req, res) => {
    const reqUrl = req.url?.split("?")[0] ?? "/";
    if (reqUrl === "/api/tape") {
      try {
        const tape = loadTapeFile(resolved);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify(tape));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (reqUrl === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderViewerHtml(fileName, displayPath));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://127.0.0.1:${actualPort}`;
  return { server, url };
}
