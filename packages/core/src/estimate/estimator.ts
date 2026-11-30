/**
 * kNN task-time estimator. Similarity = alpha * BM25 (normalised) + (1 - alpha)
 * * feature similarity, scaled by repo and agent match. The p50 blends the
 * neighbours' weighted median with a log-linear fit on complexity. Everything
 * is closed-form and sorted with explicit tie-breaks, so it is deterministic.
 */

import { Bm25, tokenize } from "./text.js";
import {
  complexityOf,
  extractFeatures,
  FEATURE_WEIGHTS,
  featureVector,
  normalizeRepo,
  round,
  type BriefFeatures,
  type Complexity,
} from "./features.js";
import type { TaskSample } from "./history.js";

export interface EstimatorParams {
  /** Weight of text similarity versus feature similarity. */
  alpha: number;
  /** Neighbours used. */
  k: number;
  /** Weight of the kNN estimate versus the complexity regression, in log space. */
  lambda: number;
  /** Multiplier on similarity when the repo differs. */
  repoMismatch: number;
  /** Multiplier on similarity when the agent differs. */
  agentMismatch: number;
  /** p80 is at least p50 times this. */
  p80Floor: number;
}

/** Defaults picked by leave-one-out grid search on the Kennel history (see calibrate). */
export const DEFAULT_PARAMS: EstimatorParams = {
  alpha: 0.5,
  k: 9,
  lambda: 0.55,
  repoMismatch: 0.8,
  agentMismatch: 0.9,
  p80Floor: 1.35,
};

export interface EstimateInput {
  brief: string;
  repo?: string;
  agent?: string;
  k?: number;
}

export interface MatchedSample {
  sessionId: string;
  promptId: string;
  repo: string | null;
  agent: string;
  similarity: number;
  textSimilarity: number;
  featureSimilarity: number;
  activeMinutes: number;
  numTurns: number | null;
  costUsd: number | null;
  filesChanged: number;
  textSource: TaskSample["textSource"];
  /** First 160 characters of the matched brief. */
  excerpt: string;
}

export interface TaskEstimate {
  p50Minutes: number;
  p80Minutes: number;
  complexity: Complexity;
  features: BriefFeatures;
  /** How the p50 was formed, so the number can be checked by hand. */
  basis: {
    knnP50Minutes: number | null;
    regressionMinutes: number | null;
    lambda: number;
    regression: { intercept: number; slope: number } | null;
  };
  matches: MatchedSample[];
  historySize: number;
  params: EstimatorParams;
  method: string;
}

interface Prepared {
  sample: TaskSample;
  tokens: string[];
  features: BriefFeatures;
  complexity: number;
  vector: number[];
}

export class TaskEstimator {
  private readonly prepared: Prepared[];
  private readonly bm25: Bm25;
  readonly params: EstimatorParams;

  constructor(samples: TaskSample[], params: Partial<EstimatorParams> = {}) {
    this.params = { ...DEFAULT_PARAMS, ...params };
    const ordered = [...samples]
      .filter((s) => s.activeMinutes > 0)
      .sort((a, b) => (a.promptId < b.promptId ? -1 : a.promptId > b.promptId ? 1 : 0));
    this.prepared = ordered.map((sample) => {
      const features = extractFeatures(sample.text, { repo: sample.repo, agent: sample.agent });
      const complexity = complexityOf(features).score;
      return { sample, tokens: tokenize(sample.text), features, complexity, vector: featureVector(features, complexity) };
    });
    this.bm25 = new Bm25(this.prepared.map((p) => p.tokens));
  }

  get size(): number {
    return this.prepared.length;
  }

  estimate(input: EstimateInput, opts: { excludePromptId?: string } = {}): TaskEstimate {
    const params = { ...this.params, ...(input.k ? { k: input.k } : {}) };
    const features = extractFeatures(input.brief, { repo: input.repo ?? null, agent: input.agent ?? null });
    const complexity = complexityOf(features);
    const vector = featureVector(features, complexity.score);
    const queryTokens = tokenize(input.brief);
    const pool = this.prepared.map((p, i) => ({ p, i })).filter(({ p }) => p.sample.promptId !== opts.excludePromptId);

    const raw = pool.map(({ i }) => this.bm25.score(queryTokens, i));
    const maxRaw = Math.max(0, ...raw);
    const repo = normalizeRepo(input.repo ?? null);
    const scored = pool.map(({ p }, j) => {
      const text = maxRaw > 0 ? (raw[j] ?? 0) / maxRaw : 0;
      let dist = 0;
      let wsum = 0;
      for (let d = 0; d < vector.length; d += 1) {
        const w = FEATURE_WEIGHTS[d] ?? 1;
        dist += w * Math.abs((vector[d] ?? 0) - (p.vector[d] ?? 0));
        wsum += w;
      }
      const feat = Math.exp((-3 * dist) / wsum);
      let sim = params.alpha * text + (1 - params.alpha) * feat;
      if (repo && p.sample.repo && repo !== p.sample.repo) sim *= params.repoMismatch;
      if (input.agent && input.agent !== p.sample.agent) sim *= params.agentMismatch;
      return { p, sim, text, feat };
    });
    scored.sort((a, b) => b.sim - a.sim || (a.p.sample.promptId < b.p.sample.promptId ? -1 : 1));
    const top = scored.slice(0, Math.max(1, params.k));

    const knn = top.length > 0 ? weightedQuantiles(top.map((t) => ({ v: Math.log(t.p.sample.activeMinutes), w: t.sim * t.sim + 1e-9 }))) : null;
    const reg = fitLogLinear(pool.map(({ p }) => ({ x: p.complexity, y: Math.log(p.sample.activeMinutes) })));
    const regLog = reg ? reg.intercept + reg.slope * complexity.score : null;

    let p50Log: number;
    let lambda = params.lambda;
    if (knn && regLog !== null) p50Log = lambda * knn.q50 + (1 - lambda) * regLog;
    else if (knn) {
      p50Log = knn.q50;
      lambda = 1;
    } else if (regLog !== null) {
      p50Log = regLog;
      lambda = 0;
    } else {
      p50Log = Math.log(30);
      lambda = 0;
    }
    const p50 = Math.exp(p50Log);
    const spread = knn ? Math.exp(knn.q80 - knn.q50) : 1;
    const p80 = p50 * Math.max(params.p80Floor, spread);

    return {
      p50Minutes: round(p50, 0),
      p80Minutes: round(p80, 0),
      complexity,
      features,
      basis: {
        knnP50Minutes: knn ? round(Math.exp(knn.q50), 1) : null,
        regressionMinutes: regLog === null ? null : round(Math.exp(regLog), 1),
        lambda,
        regression: reg ? { intercept: round(reg.intercept, 4), slope: round(reg.slope, 5) } : null,
      },
      matches: top.map((t) => ({
        sessionId: t.p.sample.sessionId,
        promptId: t.p.sample.promptId,
        repo: t.p.sample.repo,
        agent: t.p.sample.agent,
        similarity: round(t.sim, 3),
        textSimilarity: round(t.text, 3),
        featureSimilarity: round(t.feat, 3),
        activeMinutes: t.p.sample.activeMinutes,
        numTurns: t.p.sample.numTurns,
        costUsd: t.p.sample.costUsd,
        filesChanged: t.p.sample.filesChanged,
        textSource: t.p.sample.textSource,
        excerpt: t.p.sample.text.replace(/\s+/g, " ").trim().slice(0, 160),
      })),
      historySize: pool.length,
      params,
      method:
        "BM25 over brief text + weighted feature distance (kNN, similarity-squared weights) blended in log space with a least-squares fit of log(active minutes) on complexity. No model calls.",
    };
  }
}

/** Weighted 50th and 80th percentiles of values (log minutes here). Ties keep input order. */
export function weightedQuantiles(points: Array<{ v: number; w: number }>): { q50: number; q80: number } {
  const sorted = points.map((p, i) => ({ ...p, i })).sort((a, b) => a.v - b.v || a.i - b.i);
  const total = sorted.reduce((acc, p) => acc + p.w, 0);
  const at = (q: number) => {
    let acc = 0;
    for (const p of sorted) {
      acc += p.w;
      if (acc >= q * total - 1e-12) return p.v;
    }
    return sorted[sorted.length - 1]?.v ?? 0;
  };
  return { q50: at(0.5), q80: at(0.8) };
}

/** Ordinary least squares y = a + b x. Null when there are fewer than 3 points or no spread in x. */
export function fitLogLinear(points: Array<{ x: number; y: number }>): { intercept: number; slope: number } | null {
  if (points.length < 3) return null;
  const n = points.length;
  const mx = points.reduce((a, p) => a + p.x, 0) / n;
  const my = points.reduce((a, p) => a + p.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const p of points) {
    sxx += (p.x - mx) ** 2;
    sxy += (p.x - mx) * (p.y - my);
  }
  if (sxx === 0) return { intercept: my, slope: 0 };
  const slope = sxy / sxx;
  return { intercept: my - slope * mx, slope };
}

export interface LooReport {
  n: number;
  /** Mean absolute error of p50, minutes. */
  maeMinutes: number;
  medianAbsErrorMinutes: number;
  /** Mean absolute error of a constant "history median" guess, for comparison. */
  baselineMaeMinutes: number;
  /** Share of held-out turns that finished at or under p80. */
  p80Coverage: number;
  /** Share of held-out turns within a factor of 1.5 of p50. */
  within50Percent: number;
  params: EstimatorParams;
  rows: Array<{ promptId: string; sessionId: string; actual: number; p50: number; p80: number; absError: number }>;
}

/** Leave-one-out: estimate each sample from all the others, using its own text, repo and agent. */
export function leaveOneOut(samples: TaskSample[], params: Partial<EstimatorParams> = {}): LooReport {
  const est = new TaskEstimator(samples, params);
  const usable = [...samples].filter((s) => s.activeMinutes > 0).sort((a, b) => (a.promptId < b.promptId ? -1 : 1));
  const rows = usable.map((s) => {
    const e = est.estimate({ brief: s.text, ...(s.repo ? { repo: s.repo } : {}), agent: s.agent }, { excludePromptId: s.promptId });
    return { promptId: s.promptId, sessionId: s.sessionId, actual: s.activeMinutes, p50: e.p50Minutes, p80: e.p80Minutes, absError: round(Math.abs(e.p50Minutes - s.activeMinutes), 2) };
  });
  const errs = rows.map((r) => r.absError);
  const baseline = usable.map((s) => {
    const others = usable.filter((o) => o.promptId !== s.promptId).map((o) => o.activeMinutes).sort((a, b) => a - b);
    const med = others.length ? (others[Math.floor((others.length - 1) / 2)] ?? 0) : 0;
    return Math.abs(med - s.activeMinutes);
  });
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const sortedErr = [...errs].sort((a, b) => a - b);
  return {
    n: rows.length,
    maeMinutes: round(mean(errs), 1),
    medianAbsErrorMinutes: round(sortedErr[Math.floor((sortedErr.length - 1) / 2)] ?? 0, 1),
    baselineMaeMinutes: round(mean(baseline), 1),
    p80Coverage: round(rows.filter((r) => r.actual <= r.p80).length / (rows.length || 1), 3),
    within50Percent: round(rows.filter((r) => r.actual <= r.p50 * 1.5 && r.actual >= r.p50 / 1.5).length / (rows.length || 1), 3),
    params: est.params,
    rows,
  };
}

/** Deterministic grid search over alpha, k, lambda and p80Floor minimising LOO MAE. */
export function calibrate(samples: TaskSample[]): { best: LooReport; grid: Array<{ params: Partial<EstimatorParams>; mae: number; coverage: number }> } {
  const grid: Array<{ params: Partial<EstimatorParams>; mae: number; coverage: number }> = [];
  let best: LooReport | null = null;
  for (const alpha of [0.3, 0.5, 0.7, 0.85]) {
    for (const k of [3, 5, 7, 9]) {
      for (const lambda of [0.4, 0.55, 0.7, 0.85, 1]) {
        const report = leaveOneOut(samples, { alpha, k, lambda });
        grid.push({ params: { alpha, k, lambda }, mae: report.maeMinutes, coverage: report.p80Coverage });
        if (!best || report.maeMinutes < best.maeMinutes) best = report;
      }
    }
  }
  // Pick the smallest p80 floor that reaches 80% coverage with the best alpha/k/lambda.
  const chosen = best ?? leaveOneOut(samples);
  for (const p80Floor of [1.15, 1.25, 1.35, 1.5, 1.75, 2, 2.5]) {
    const report = leaveOneOut(samples, { ...chosen.params, p80Floor });
    if (report.p80Coverage >= 0.8) return { best: report, grid };
  }
  return { best: leaveOneOut(samples, { ...chosen.params, p80Floor: 2.5 }), grid };
}
