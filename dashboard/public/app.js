"use strict";
const COLORS = { claude: "#e08a63", codex: "#7c8fe0", grok: "#4fa77a" };
const OTHER = "#b39ddb";
const SERIES = { claude: "#5c5c5c", codex: "#bdbdbd" };
const BLOB = "M24 4c9 0 18 6 19 16s-4 22-17 23S4 37 5 26 13 4 24 4z";
let data = null, win = localStorage.getItem("win") || "today", showAll = false, openId = null, hidden = new Set();

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const $ = (id) => document.getElementById(id);
function mascot(key, size) {
  const c = COLORS[key] || OTHER;
  return `<svg class="mascot" width="${size}" height="${size}" viewBox="0 0 48 48" aria-hidden="true"><path d="${BLOB}" fill="${c}"/>
<ellipse cx="18" cy="22" rx="4" ry="5" fill="#fff"/><ellipse cx="30" cy="22" rx="4" ry="5" fill="#fff"/>
<circle cx="19" cy="23" r="2" fill="#1a1a1a"/><circle cx="31" cy="23" r="2" fill="#1a1a1a"/></svg>`;
}
const fmtTime = (iso) => new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const fmtDT = (iso) => iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET" : "-";
function ago(iso) {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}
const winLabel = () => (win === "today" ? "today" : "7 days");

function render() {
  if (!data) return;
  $("updated").textContent = `Updated ${fmtTime(data.generatedAt)} ET${data.stale ? " (stale)" : ""}`;
  const err = $("error");
  err.hidden = !data.stale;
  err.textContent = data.stale ? `Showing last good data. ${data.error || ""}` : "";
  document.querySelectorAll(".seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.win === win)));

  $("hero").innerHTML = data.agents.map((a) => {
    const w = a.windows[win];
    const sec = a.kind === "orchestrator"
      ? `${w.sessionsDispatched} sessions dispatched · ${w.prompts} prompts`
      : `${w.activeHours} active hrs ${winLabel()} · ${w.prompts} prompts`;
    return `<div class="card" data-agent="${esc(a.key)}"><div class="who">${mascot(a.key, 48)}${esc(a.name)}</div>
<div class="big num">${a.workingNow}</div><div class="lbl">${a.kind === "orchestrator" ? "in flight" : "working now"}</div>
<div class="sec num">${sec}</div>${a.kind === "orchestrator" ? `<div class="note">From kennel; Grok Bot's own chat work isn't tracked yet</div>` : ""}</div>`;
  }).join("");

  $("attention").innerHTML = data.attention.length
    ? data.attention.map((r) => `<div class="att ${r.severity}" role="button" tabindex="0" data-id="${esc(r.id)}"><span class="dot"></span>
<span class="mono">${esc(r.shortId)}</span><span class="trunc">${esc(r.repoName)}</span><span class="trunc">${esc(r.reason)}</span><span class="muted num">${ago(r.since)}</span></div>`).join("")
    : `<div class="calm"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>Nothing needs you</div>`;

  const rows = showAll ? data.sessions : data.sessions.slice(0, 12);
  $("table").innerHTML = `<div class="row head"><span></span><span>Repo</span><span>State</span><span>Summary</span><span>Last activity</span></div>` +
    rows.map((s) => `<div class="row" role="button" tabindex="0" data-id="${esc(s.id)}">${mascot(s.agent, 20)}<span class="trunc">${esc(s.repoName)}</span>
<span><span class="pill ${s.state === "running" ? "running" : ""}">${esc(s.state)}</span></span><span class="trunc">${esc(s.summary || "")}</span><span class="muted num">${ago(s.updatedAt)}</span></div>`).join("");
  const sa = $("showall");
  sa.hidden = data.sessions.length <= 12;
  sa.textContent = showAll ? "Show fewer" : `Show all (${data.sessions.length})`;

  renderChart();
  renderDrawer();
}

function renderChart() {
  const keys = [...new Set(data.chart.days.flatMap((d) => Object.keys(d.byAgent)))];
  const visible = keys.filter((k) => !hidden.has(k));
  const totals = data.chart.days.map((d) => visible.reduce((a, k) => a + (d.byAgent[k] || 0), 0));
  const max = Math.max(1, ...totals), W = 700, H = 140, bw = 56, gap = (W - bw * 7) / 7;
  let svg = `<svg width="100%" viewBox="0 0 ${W} ${H + 36}" role="img" aria-label="Active hours per day">`;
  data.chart.days.forEach((d, i) => {
    let y = H; const x = i * (bw + gap) + gap / 2;
    for (const k of visible) {
      const h = ((d.byAgent[k] || 0) / max) * (H - 20);
      y -= h;
      svg += `<rect x="${x}" y="${y}" width="${bw}" height="${h}" fill="${SERIES[k] || "#8f8f8f"}"/>`;
    }
    const today = i === 6;
    svg += `<text x="${x + bw / 2}" y="${y - 4}" text-anchor="middle" font-size="11" fill="${today ? "#1f7a4d" : "#6b6b6b"}" ${today ? 'font-weight="600"' : ""}>${totals[i].toFixed(1)}h</text>`;
    const label = new Date(d.date + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
    svg += `<text x="${x + bw / 2}" y="${H + 16}" text-anchor="middle" font-size="11" fill="#6b6b6b">${today ? "Today" : label}</text>`;
  });
  svg += `</svg><div class="legend">` + keys.map((k) => `<button data-series="${esc(k)}" aria-pressed="${!hidden.has(k)}"><span class="sw" style="background:${SERIES[k] || "#8f8f8f"}"></span>${esc(data.agents.find((a) => a.key === k)?.name || k)}</button>`).join("") + `</div>`;
  $("chart").innerHTML = svg;
}

function renderDrawer() {
  const d = $("drawer");
  const s = openId && data.sessions.find((x) => x.id === openId);
  if (!s) { d.hidden = true; return; }
  d.hidden = false;
  d.innerHTML = `<button class="close" aria-label="Close"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
<h3>${mascot(s.agent, 24)}${esc(s.repoName)}</h3>
<dl><dt>Session</dt><dd class="mono">${esc(s.shortId)}</dd><dt>Agent</dt><dd>${esc(s.agentName)}</dd>
<dt>State</dt><dd><span class="pill ${s.state === "running" ? "running" : ""}">${esc(s.state)}</span>${s.queueDepth ? ` · ${s.queueDepth} queued` : ""}</dd>
<dt>Summary</dt><dd>${esc(s.summary || "-")}</dd><dt>Last batch</dt><dd>${esc(s.lastBatchSummary || "-")}</dd>
<dt>Branch</dt><dd class="mono">${esc(s.branch || "-")}</dd><dt>Base</dt><dd class="mono">${esc(s.baseBranch || "-")}</dd><dt>Model</dt><dd>${esc(s.model || "-")}</dd>
<dt>Created</dt><dd>${fmtDT(s.createdAt)}</dd><dt>Updated</dt><dd>${fmtDT(s.updatedAt)}</dd>
${s.error ? `<dt>Error</dt><dd>${esc(s.error)}</dd>` : ""}
<dt>Flags</dt><dd>${s.flags.length ? s.flags.map((f) => `<div><b>${esc(f.severity)}</b>: ${esc(f.summaries.join("; "))}${f.suggestedAction ? ` <span class="muted">(${esc(f.suggestedAction)})</span>` : ""}</div>`).join("") : "None"}</dd></dl>`;
}

// One-shot quick retry after a failed load (cold Modal container); never more than one pending.
function retryOnce(fn, key, ms = 10000) {
  if (retryOnce[key]) return;
  retryOnce[key] = setTimeout(() => { retryOnce[key] = null; fn(); }, ms);
}
async function load() {
  try {
    const r = await fetch("/api/workload", { credentials: "same-origin" });
    if (r.status === 401) { location.href = "/"; return; }
    const j = await r.json();
    if (!r.ok) { $("error").hidden = false; $("error").textContent = j.error || "Could not load data"; retryOnce(load, "load"); return; }
    data = j; render();
  } catch { $("error").hidden = false; $("error").textContent = "Could not reach the dashboard server"; retryOnce(load, "load"); }
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-win],[data-id],[data-series],#showall,.close");
  if (!t) return;
  if (t.dataset.win) { win = t.dataset.win; localStorage.setItem("win", win); }
  else if (t.dataset.series) { hidden.has(t.dataset.series) ? hidden.delete(t.dataset.series) : hidden.add(t.dataset.series); }
  else if (t.id === "showall") showAll = !showAll;
  else if (t.classList.contains("close")) openId = null;
  else if (t.dataset.id) openId = t.dataset.id;
  render();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openId) { openId = null; render(); }
  if ((e.key === "Enter" || e.key === " ") && e.target.dataset?.id) { e.preventDefault(); openId = e.target.dataset.id; render(); }
});
load();
setInterval(load, 20000);

// Estimates vs actual (kennel /estimates via /api/estimates).
const DASH = "—";
const n1 = (v) => (typeof v === "number" && Number.isFinite(v) ? String(Math.round(v * 10) / 10) : null);
const signed = (v) => { const s = n1(v); return s == null ? DASH : v > 0 ? `+${s}` : s; };
const fmtWhen = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : DASH);
function estSummaryLine(label, s) {
  if (!s) return `<div><b>${label}</b>: ${DASH}</div>`;
  const m = (v) => (n1(v) == null ? DASH : `${n1(v)} min`);
  const pct = typeof s.p80Coverage === "number" ? `${Math.round(s.p80Coverage * 100)}%` : DASH;
  return `<div class="num"><b>${label}</b>: ${s.count ?? DASH} estimates, ${s.withActual ?? DASH} with actual, median miss ${m(s.medianAbsErrorMinutes)}, mean miss ${m(s.meanAbsErrorMinutes)}, bias ${n1(s.meanErrorMinutes) == null ? DASH : signed(s.meanErrorMinutes) + " min"} (positive = took longer), p80 hit rate ${pct}</div>`;
}
function renderEstimates(j) {
  const sum = $("est-summary"), tbl = $("est-table");
  if (!j || j.available === false) {
    sum.textContent = j?.message || j?.error || "Could not load estimates";
    tbl.innerHTML = "";
    return;
  }
  sum.innerHTML = estSummaryLine("Live", j.summary?.live) + estSummaryLine("Backfill", j.summary?.backfill) +
    (j.stale ? `<div>Showing last good data. ${esc(j.error || "")}</div>` : "");
  const rows = (j.rows || []).slice(0, 50);
  if (!rows.length) { tbl.innerHTML = `<p class="muted">No estimates yet</p>`; return; }
  const cell = (v) => esc(n1(v) ?? DASH);
  tbl.innerHTML = `<table class="est"><thead><tr><th>When (ET)</th><th>Task</th><th>Repo</th><th>Agent</th><th class="r">p50</th><th class="r">p80</th><th class="r">Actual active min</th><th class="r">Miss</th><th>Within p80</th><th>Source</th></tr></thead><tbody>` +
    rows.map((r) => {
      const hasActual = typeof r.actualActiveMinutes === "number";
      const actual = hasActual ? cell(r.actualActiveMinutes) : esc(r.actualStatus && r.actualStatus !== "completed" ? r.actualStatus : "pending");
      const within = r.withinP80 === true ? "yes" : r.withinP80 === false ? "no" : DASH;
      return `<tr class="est-row"><td class="num">${esc(fmtWhen(r.createdAt))}</td><td class="task">${esc(r.briefLabel || DASH)}</td><td>${esc(r.repo ? r.repo.split("/").pop() : DASH)}</td><td>${esc(r.agent || DASH)}</td>
<td class="r num">${cell(r.p50Minutes)}</td><td class="r num">${cell(r.p80Minutes)}</td><td class="r num">${actual}</td><td class="r num">${hasActual ? esc(signed(r.errorMinutes)) : DASH}</td><td>${within}</td><td>${esc(r.source || DASH)}</td></tr>`;
    }).join("") + `</tbody></table>`;
}
async function loadEstimates() {
  try {
    const r = await fetch("/api/estimates", { credentials: "same-origin" });
    if (r.status === 401) return;
    const j = await r.json();
    renderEstimates(j);
    if (j?.error) retryOnce(loadEstimates, "est");
  } catch { renderEstimates({ available: false, error: "Could not reach the dashboard server" }); retryOnce(loadEstimates, "est"); }
}
loadEstimates();
setInterval(loadEstimates, 60000);
