/**
 * Deterministic features of a task brief, and a complexity score built from
 * fixed weights. Every rule here is a regex or a word list so the same brief
 * always produces the same numbers.
 */

export interface BriefFeatures {
  /** Distinct work items: bullets or numbered points, else comma/semicolon clauses. */
  items: number;
  /** Screens, pages, panels and similar UI surfaces named in the brief. */
  screens: string[];
  /** File paths or file names named in the brief. */
  files: string[];
  /** Big-change verbs found (rebuild, redesign, new, implement...). */
  heavyVerbs: string[];
  /** Medium verbs found (add, wire, extend...). */
  mediumVerbs: string[];
  /** Small-change verbs found (fix, remove, rename...). */
  lightVerbs: string[];
  ui: boolean;
  backend: boolean;
  /** Unit or integration tests are asked for. */
  tests: boolean;
  /** End-to-end or Playwright work is asked for. */
  e2e: boolean;
  /** The agent is asked to take and review screenshots. */
  visualCheck: boolean;
  words: number;
  repo: string | null;
  agent: string | null;
}

export interface ComplexityTerm {
  feature: string;
  value: number;
  weight: number;
  contribution: number;
}

/** Raw points at which the score reaches 63 (1 - 1/e). */
export const COMPLEXITY_SCALE = 70;

export interface Complexity {
  /** 0 to 100: 100 * (1 - exp(-rawPoints / COMPLEXITY_SCALE)). */
  score: number;
  /** Sum of the breakdown contributions. */
  rawPoints: number;
  breakdown: ComplexityTerm[];
}

const HEAVY = [
  "rebuild", "rebuilt", "redesign", "rewrite", "rewrote", "revamp", "overhaul", "migrate", "refactor",
  "new", "build", "create", "implement", "scaffold", "integrate", "restyle", "replace", "port",
];
const MEDIUM = ["add", "wire", "extend", "support", "hook", "connect", "enable", "introduce", "show"];
const LIGHT = [
  "fix", "remove", "rename", "tweak", "adjust", "update", "change", "hide", "delete", "move", "bump",
  "polish", "clean", "drop", "swap", "align", "deflake", "soften", "shorten",
];

const UI_WORDS =
  /\b(ui|ux|screens?|pages?|css|layout|buttons?|avatars?|panels?|charts?|graphs?|designs?|visual|screenshots?|colou?rs?|sidebar|modal|tsx|jsx|components?|react|styles?|styling|thread|chat|widgets?|icons?|logos?|typography|font|animation|transitions?|header|dashboard|onboarding|landing|light mode|dark mode)\b/i;
const BACKEND_WORDS =
  /\b(api|endpoints?|server|database|db|sql|sqlite|postgres|schema|migrations?|backend|routes?|queue|workers?|webhooks?|auth|oauth|engine|cron|cli|sdk|integrations?|pipeline|service)\b/i;
const TEST_WORDS = /\b(tests?|unit|vitest|jest|pytest|specs?|typecheck|lint)\b/i;
const E2E_WORDS = /\b(e2e|playwright|end[- ]to[- ]end|electron e2e)\b/i;
const VISUAL_WORDS = /\b(screenshots?|visual(?:ly)? check|self-check|read every png)\b/i;
const SCREEN_RE =
  /\b([a-z][a-z0-9-]*(?:\s[a-z][a-z0-9-]*)?)\s+(screen|page|view|panel|modal|dialog|tab|dashboard|sidebar|drawer|flow|form)s?\b/gi;
const FILE_RE = /(?:^|[\s`'"(])((?:[\w.-]+\/)*[\w-]+\.(?:tsx?|jsx?|mjs|py|css|scss|html|md|json|ya?ml|sql|go|rs|sh|toml))\b/g;
const SCREEN_NOISE = new Set(["the", "a", "an", "this", "that", "each", "every", "one", "new", "same", "whole", "side", "right", "left"]);

function wordsIn(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean);
}

function verbHits(words: string[], list: string[]): string[] {
  const set = new Set(list);
  const hits = new Set<string>();
  for (const w of words) {
    const base = w.replace(/(ing|ed|es|s)$/, "");
    if (set.has(w)) hits.add(w);
    else if (set.has(base)) hits.add(base);
    else if (set.has(base + "e")) hits.add(base + "e");
  }
  return [...hits].sort();
}

/** Count distinct work items. Bullets and numbered points win; otherwise count clauses. */
export function countItems(text: string): number {
  const lines = text.split(/\r?\n/);
  const bullets = lines.filter((line) => /^\s*(?:[-*\u2022]|\d+[.)]|\[[ x]\])\s+\S/.test(line)).length;
  if (bullets >= 2) return Math.min(bullets, 60);
  const clauses = text
    .split(/[,;\n]|\.\s|\band\b/i)
    .map((part) => wordsIn(part).length)
    .filter((n) => n >= 2).length;
  return Math.max(1, Math.min(clauses, 60));
}

export function extractFeatures(brief: string, ctx: { repo?: string | null; agent?: string | null } = {}): BriefFeatures {
  const words = wordsIn(brief);
  const screens = new Set<string>();
  for (const m of brief.matchAll(SCREEN_RE)) {
    const lead = (m[1] ?? "").toLowerCase().split(/\s+/).filter((w) => !SCREEN_NOISE.has(w));
    const kind = (m[2] ?? "").toLowerCase();
    const name = [...lead.slice(-1), kind].join(" ").trim();
    if (name) screens.add(name);
  }
  const files = new Set<string>();
  for (const m of brief.matchAll(FILE_RE)) if (m[1]) files.add(m[1]);
  return {
    items: countItems(brief),
    screens: [...screens].sort(),
    files: [...files].sort(),
    heavyVerbs: verbHits(words, HEAVY),
    mediumVerbs: verbHits(words, MEDIUM),
    lightVerbs: verbHits(words, LIGHT),
    ui: UI_WORDS.test(brief),
    backend: BACKEND_WORDS.test(brief),
    tests: TEST_WORDS.test(brief),
    e2e: E2E_WORDS.test(brief),
    visualCheck: VISUAL_WORDS.test(brief),
    words: words.length,
    repo: normalizeRepo(ctx.repo ?? null),
    agent: ctx.agent ?? null,
  };
}

/** "https://github.com/Org/Repo.git" and "github.com/org/repo" both become "org/repo". */
export function normalizeRepo(repo: string | null): string | null {
  if (!repo) return null;
  const cleaned = repo.trim().toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");
  const m = /github\.com[/:]([^/]+\/[^/]+)$/.exec(cleaned);
  if (m?.[1]) return m[1];
  const parts = cleaned.split("/").filter(Boolean);
  return parts.slice(-2).join("/") || cleaned;
}

function term(feature: string, value: number, weight: number): ComplexityTerm {
  return { feature, value, weight, contribution: round(value * weight, 2) };
}

export function round(n: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** Fixed-weight complexity score. The breakdown shows what drove it. */
export function complexityOf(f: BriefFeatures): Complexity {
  const lightOnly = f.heavyVerbs.length === 0 && f.mediumVerbs.length === 0 && f.lightVerbs.length > 0 ? 1 : 0;
  const breakdown = [
    term("items (log2)", round(Math.log2(1 + f.items), 3), 6),
    term("screens named", Math.min(f.screens.length, 5), 3),
    term("files named", Math.min(f.files.length, 10), 1.5),
    term("big-change verbs", Math.min(f.heavyVerbs.length, 3), 6),
    term("medium verbs", Math.min(f.mediumVerbs.length, 3), 2),
    term("small-fix-only brief", lightOnly, -6),
    term("ui work", f.ui ? 1 : 0, 5),
    term("backend work", f.backend ? 1 : 0, 5),
    term("full stack (ui + backend)", f.ui && f.backend ? 1 : 0, 4),
    term("tests required", f.tests ? 1 : 0, 4),
    term("e2e / playwright", f.e2e ? 1 : 0, 6),
    term("screenshot self-check", f.visualCheck ? 1 : 0, 4),
    term("brief length (log2 words/50)", round(Math.log2(1 + f.words / 50), 3), 5),
  ];
  const raw = Math.max(0, breakdown.reduce((acc, t) => acc + t.contribution, 0));
  // Soft saturation keeps long, many-item briefs apart instead of clipping them all at 100.
  return {
    score: round(100 * (1 - Math.exp(-raw / COMPLEXITY_SCALE)), 1),
    rawPoints: round(raw, 2),
    breakdown: breakdown.filter((t) => t.contribution !== 0),
  };
}

/** Normalised numeric vector used for feature distance. Order is fixed. */
export function featureVector(f: BriefFeatures, complexity: number): number[] {
  return [
    Math.log1p(Math.min(f.items, 60)) / Math.log1p(60),
    Math.min(f.screens.length, 5) / 5,
    Math.min(f.files.length, 10) / 10,
    Math.min(f.heavyVerbs.length, 3) / 3,
    Math.min(f.lightVerbs.length, 5) / 5,
    f.ui ? 1 : 0,
    f.backend ? 1 : 0,
    f.tests ? 1 : 0,
    f.e2e ? 1 : 0,
    Math.log1p(Math.min(f.words, 4000)) / Math.log1p(4000),
    complexity / 100,
  ];
}

export const FEATURE_WEIGHTS = [1.5, 1, 0.5, 1.5, 0.5, 0.75, 0.75, 0.5, 1, 1.5, 2];
