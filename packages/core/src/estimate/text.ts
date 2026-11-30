/**
 * Deterministic text processing for the task estimator: a fixed tokenizer,
 * a small suffix stemmer, and Okapi BM25. No randomness, no model calls.
 */

const STOP_WORDS = new Set(
  (
    "a an and are as at be been but by can do does done for from has have if in into is it its " +
    "of on or our so that the their them then there these they this to too was we were what when " +
    "where which while who will with you your yours i me my us not no yes just also only very should " +
    "would could must need needs make makes made get gets let all any each every some more most other " +
    "than via per use using used like etc please now new"
  ).split(" "),
);

/** Strip common English suffixes so "rebuilds", "rebuilding" and "rebuilt" land near each other. */
export function stem(word: string): string {
  let w = word;
  if (w.length <= 3) return w;
  const rules: Array<[RegExp, string]> = [
    [/ies$/, "y"],
    [/(ss)es$/, "$1"],
    [/([^s])s$/, "$1"],
  ];
  for (const [re, rep] of rules) {
    if (re.test(w)) {
      w = w.replace(re, rep);
      break;
    }
  }
  if (w.length > 5) {
    const tail: Array<[RegExp, string]> = [
      [/ational$/, "ate"],
      [/ization$/, "ize"],
      [/fulness$/, "ful"],
      [/ments?$/, ""],
      [/ingly$/, ""],
      [/edly$/, ""],
      [/ing$/, ""],
      [/ed$/, ""],
      [/ly$/, ""],
    ];
    for (const [re, rep] of tail) {
      if (re.test(w)) {
        const next = w.replace(re, rep);
        if (next.length >= 3) w = next;
        break;
      }
    }
  }
  return w;
}

/** Lowercase, split on anything that is not a letter or digit, drop stop words and long numbers, stem. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2) continue;
    if (STOP_WORDS.has(raw)) continue;
    if (/^\d+$/.test(raw) && raw.length > 3) continue;
    out.push(stem(raw));
  }
  return out;
}

export interface Bm25Options {
  k1?: number;
  b?: number;
}

/** Okapi BM25 over a fixed corpus. Scores are a pure function of the corpus and the query. */
export class Bm25 {
  private readonly k1: number;
  private readonly b: number;
  private readonly tf: Array<Map<string, number>>;
  private readonly lengths: number[];
  private readonly df = new Map<string, number>();
  private readonly avgdl: number;

  constructor(docs: string[][], opts: Bm25Options = {}) {
    this.k1 = opts.k1 ?? 1.2;
    this.b = opts.b ?? 0.75;
    this.tf = docs.map((doc) => {
      const m = new Map<string, number>();
      for (const t of doc) m.set(t, (m.get(t) ?? 0) + 1);
      for (const t of m.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      return m;
    });
    this.lengths = docs.map((d) => d.length);
    const total = this.lengths.reduce((a, b) => a + b, 0);
    this.avgdl = docs.length > 0 ? total / docs.length || 1 : 1;
  }

  get size(): number {
    return this.tf.length;
  }

  idf(term: string): number {
    const n = this.tf.length;
    const df = this.df.get(term) ?? 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  score(query: string[], index: number): number {
    const tf = this.tf[index];
    if (!tf) return 0;
    const dl = this.lengths[index] ?? 0;
    let s = 0;
    for (const term of new Set(query)) {
      const f = tf.get(term) ?? 0;
      if (f === 0) continue;
      const denom = f + this.k1 * (1 - this.b + (this.b * dl) / this.avgdl);
      s += this.idf(term) * ((f * (this.k1 + 1)) / denom);
    }
    return s;
  }

  scores(query: string[]): number[] {
    return this.tf.map((_, i) => this.score(query, i));
  }
}
