import { etDayStart, etDateKey } from "./time.mjs";

const NAMES = { claude: "Claude Code", codex: "Codex" };
export const agentName = (k) => NAMES[k] ?? (k ? k[0].toUpperCase() + k.slice(1) : "Unknown");
const repoName = (r) => (r ? String(r).split("/").pop() : "");
const SEV = { urgent: 3, warn: 2, info: 1 };
const clip = (s, n) => (s == null ? null : String(s).length > n ? String(s).slice(0, n - 1) + "…" : String(s));

/** Build the UI-ready payload. Never includes prompt text, tokens, paths or sandbox ids. */
export function aggregate({ digest, sessions, flags, history }, now = Date.now()) {
  const sess = sessions?.sessions ?? [];
  const dig = new Map((digest?.sessions ?? []).map((d) => [d.id, d]));
  const openFlags = (flags?.flags ?? []).filter((f) => !f.acknowledgedAt);
  const samples = history?.samples ?? [];
  const windows = { today: etDayStart(now), week: etDayStart(now, -6) };

  const flagsBy = new Map();
  for (const f of openFlags) {
    if (!flagsBy.has(f.sessionId)) flagsBy.set(f.sessionId, []);
    flagsBy.get(f.sessionId).push({
      severity: f.severity,
      summaries: (f.reasons ?? []).map((r) => clip(r.summary, 200)),
      suggestedAction: clip(f.suggestedAction, 200),
      createdAt: f.createdAt,
    });
  }

  const keys = new Set(["claude", "codex"]);
  for (const s of sess) if (s.agent) keys.add(s.agent);
  for (const s of samples) if (s.agent) keys.add(s.agent);

  const inflight = (s) => s.state === "running" || s.state === "queued";
  const inWin = (iso, start) => { const t = Date.parse(iso); return t >= start && t <= now; };

  const agents = [...keys].map((key) => {
    const mine = sess.filter((s) => s.agent === key);
    const w = {};
    for (const [name, start] of Object.entries(windows)) {
      const hs = samples.filter((h) => h.agent === key && inWin(h.finishedAt, start));
      w[name] = { activeHours: round1(hs.reduce((a, h) => a + (h.activeMinutes || 0), 0) / 60), prompts: hs.length };
    }
    return { key, name: agentName(key), kind: "worker", workingNow: mine.filter(inflight).length, windows: w };
  });

  const nInflight = sess.filter(inflight).length;
  const grokW = {};
  for (const [name, start] of Object.entries(windows)) {
    const ids = new Set(samples.filter((h) => inWin(h.finishedAt, start)).map((h) => h.sessionId));
    for (const s of sess) if (inWin(s.createdAt, start)) ids.add(s.id);
    grokW[name] = { sessionsDispatched: ids.size, prompts: samples.filter((h) => inWin(h.finishedAt, start)).length + nInflight };
  }
  agents.unshift({ key: "grok", name: "Grok Bot", kind: "orchestrator", workingNow: nInflight, windows: grokW });

  const rows = sess.map((s) => {
    const fl = flagsBy.get(s.id) ?? [];
    const top = fl.reduce((m, f) => Math.max(m, SEV[f.severity] ?? 0), 0);
    const highest = dig.get(s.id)?.highestSeverity ?? (Object.keys(SEV).find((k) => SEV[k] === top) || null);
    return {
      id: s.id, shortId: String(s.id).slice(0, 8), agent: s.agent, agentName: agentName(s.agent),
      repo: s.repo, repoName: repoName(s.repo), state: s.state,
      summary: clip(s.sessionSummary ?? dig.get(s.id)?.sessionSummary ?? s.lastBatchSummary, 600),
      lastBatchSummary: clip(s.lastBatchSummary, 600),
      branch: s.branch ?? null, baseBranch: s.baseBranch ?? null, model: s.model ?? null,
      queueDepth: s.queueDepth ?? 0, error: clip(s.error, 300),
      createdAt: s.createdAt, updatedAt: s.updatedAt,
      highestSeverity: highest, flags: fl,
    };
  });
  const rank = (r) => (r.state === "running" ? 0 : r.state === "queued" ? 1 : r.flags.length || r.state === "error" ? 2 : 3);
  rows.sort((a, b) => rank(a) - rank(b) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const attention = [];
  for (const r of rows) {
    const bad = r.flags.filter((f) => f.severity === "urgent" || f.severity === "warn")
      .sort((a, b) => SEV[b.severity] - SEV[a.severity]);
    if (r.state !== "error" && !bad.length) continue;
    const urgent = r.state === "error" || bad[0]?.severity === "urgent";
    attention.push({
      id: r.id, shortId: r.shortId, agent: r.agent, repoName: r.repoName,
      severity: urgent ? "urgent" : "warn",
      reason: clip(bad[0]?.summaries[0] ?? (r.error ? `Error: ${r.error.split("\n")[0]}` : "Session in error"), 140),
      since: bad[0]?.createdAt ?? r.updatedAt,
    });
  }
  attention.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "urgent" ? -1 : 1));

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const start = etDayStart(now, -i), end = i === 0 ? now : etDayStart(now, -i + 1);
    const byAgent = {};
    for (const h of samples) {
      const t = Date.parse(h.finishedAt);
      if (t >= start && t < end + (i === 0 ? 1 : 0)) byAgent[h.agent] = (byAgent[h.agent] || 0) + (h.activeMinutes || 0) / 60;
    }
    for (const k in byAgent) byAgent[k] = round1(byAgent[k]);
    days.push({ date: etDateKey(start + 3600e3 * 12), byAgent });
  }

  return { generatedAt: new Date(now).toISOString(), stale: false, agents, attention, sessions: rows, chart: { days } };
}

const round1 = (n) => Math.round(n * 10) / 10;
