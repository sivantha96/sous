import type { Finding } from './voice-lint.ts';

/** One point you made on a PR: the answer a replay is scored against. */
export interface Gold {
  path: string;
  line: number;
  text: string;
  /** `missed`: another reviewer raised it on a commit Sous reviewed, and the author fixed it. */
  source: 'inline' | 'ai-review' | 'missed';
}

/** A past PR at the commit you reviewed, with what you said about it. */
export interface Case {
  id: string;
  org: string;
  repo: string;
  number: number;
  head: string;
  base: string;
  /** Your account: its comments are the answers, so the replay must never read them. */
  me: string;
  /** The replay may only see comments made before this time. */
  before: string;
  gold: Gold[];
}

/**
 * How a replay hides what came later. Raise it when that changes: a score from a replay that let answers in can't be
 * compared with one that didn't.
 */
export const REPLAY_VERSION = 2;

/** What a review may see of a comment: not the excluded login's, and none written, or edited, at or after `before`. */
export const visibleAt = (c: { user: { login: string } | null; created_at?: string; submitted_at?: string; updated_at?: string }, before?: string, exclude?: string): boolean =>
  !(exclude && c.user?.login === exclude) && (!before || ((c.created_at ?? c.submitted_at ?? '') < before && (c.updated_at ?? '') < before));

/** A PR's title at a time, from its `renamed` events: the first rename after it says what it was. */
export function titleAt(title: string, events: { event?: string; created_at?: string; rename?: { from: string } }[], before: string): string {
  const later = events.filter((e) => e.event === 'renamed' && e.rename && (e.created_at ?? '') >= before).sort((a, b) => a.created_at!.localeCompare(b.created_at!));
  return later[0]?.rename?.from ?? title;
}

/**
 * A PR's description at a time, from GitHub's edit history. Null when it was edited later and the history can't show
 * the older text. GitHub's docs call an edit's `diff` a summary, so it is trusted only when the newest one equals
 * the description of today: then each holds the whole text.
 */
export function bodyAt(body: string, edits: { editedAt: string; diff: string | null }[], before: string): string | null {
  const byTime = [...edits].sort((a, b) => a.editedAt.localeCompare(b.editedAt));
  if (!byTime.some((e) => e.editedAt >= before)) return body;
  const flat = (t: string | null | undefined) => (t ?? '').replace(/\r\n/g, '\n').trim();
  if (flat(byTime.at(-1)!.diff) !== flat(body)) return null;
  // With no edit before the cutoff, the first entry is the description the PR was opened with.
  return (byTime.filter((e) => e.editedAt < before).at(-1) ?? byTime[0]!).diff;
}

/**
 * What each case of a run still needs, in the order an eval makes it: `lenses`, `verified`, `draft`, `judge`.
 * Without a verified file the lenses run again: a half-finished set of lens files looks like a whole one.
 */
export function evalLeft(cases: string[], files: string[]): { id: string; needs: string[] }[] {
  const has = new Set(files);
  return cases.flatMap((id) => {
    const needs = [
      ...(has.has(`${id}.verified.json`) ? [] : ['lenses']),
      ...[['verified', `${id}.verified.json`], ['draft', `${id}.json`], ['judge', `${id}.judge.json`]].flatMap(([n, f]) => (has.has(f!) ? [] : [n!])),
    ];
    return needs.length ? [{ id, needs }] : [];
  });
}

/** The last accepted score of the same cases, made by the same kind of replay: other cases have other answers to find. */
export function baselineFor<T extends { accepted?: boolean; provenance?: { cases?: string[]; replay?: number } }>(history: T[], cases: string[]): T | null {
  const key = (ids: string[]) => [...ids].sort().join(',');
  return history.filter((h) => h.accepted && h.provenance?.replay === REPLAY_VERSION && key(h.provenance.cases ?? []) === key(cases)).at(-1) ?? null;
}

const ITEM = /^\s*[-*]\s+\[[ xX]\]\s+(.*?)`([^`\s]+?):(\d+)(?:-\d+)?`(.*)$/;

/** The `path:line` checklist items of an "AI review" comment. */
export function parseAiReview(body: string): Omit<Gold, 'source'>[] {
  if (!/AI review/i.test(body)) return [];
  return body.split('\n').flatMap((row) => {
    const m = ITEM.exec(row);
    return m ? [{ path: m[2]!, line: Number(m[3]), text: `${m[1]}${m[4]}`.replace(/^[:\s*]+/, '').trim() }] : [];
  });
}

/** The newest commit made at or before `at`: the head an issue comment was written against. */
export function commitAt(commits: { sha: string; date: string }[], at: string): string | null {
  const before = commits.filter((c) => c.date <= at).sort((a, b) => b.date.localeCompare(a.date));
  return before[0]?.sha ?? null;
}

export interface CaseScore {
  id: string;
  gold: number;
  found: number;
  matched: number;
  nits: number;
}

/** Code names in a text: backticked spans, and identifiers with a capital, digit or underscore inside. */
export const codeNames = (text: string): Set<string> =>
  new Set([...text.matchAll(/`([^`\n]{3,60})`/g)].map((m) => m[1]!.toLowerCase()).concat([...text.matchAll(/\b([a-z]+[A-Z_][\w]{2,}|[A-Z][a-z]+[A-Z]\w+|[A-Z0-9]+_[A-Z0-9_]+)\b/g)].map((m) => m[1]!.toLowerCase())));

/**
 * The fallback when the judge didn't pair a point: same file, and within 3 lines, or within the
 * window when the finding and the point share a code name. Line distance alone matched different points.
 */
export function lineMatch(g: Gold, f: Pick<Finding, 'path' | 'line' | 'body'>, window = 10): boolean {
  if (!samePath(g.path, f.path)) return false;
  const d = Math.abs(g.line - f.line);
  if (d <= 3) return true;
  if (d > window) return false;
  const a = codeNames(g.text);
  return [...codeNames(f.body)].some((n) => a.has(n));
}

/** How many gold points any lens candidate came near: recall before the verifier. Compared with the final recall, it shows where points are lost. */
export function lensRecall(gold: Gold[], candidates: Pick<Finding, 'path' | 'line' | 'body'>[]): number {
  return gold.filter((g) => candidates.some((c) => lineMatch(g, c))).length;
}

/** The mean of several runs of the same cases: one run per case is too noisy to gate on. */
export function meanTotals(runs: Totals[]): Totals {
  const avg = (k: keyof Totals) => Math.round((runs.reduce((n, r) => n + r[k], 0) / runs.length) * 1000) / 1000;
  return { cases: runs[0]?.cases ?? 0, recall: avg('recall'), precision: avg('precision'), nitShare: avg('nitShare') };
}

/** Same file, allowing one side to be written without its folders (`a.md` and `docs/x/a.md`). */
export const samePath = (a: string, b: string): boolean => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

/**
 * Each gold point matches at most one finding. First the judge's pairs (gold index, finding index):
 * the same point made anywhere. Then a finding on the same file within `window` lines.
 */
export function scoreCase(id: string, gold: Gold[], findings: Finding[], window = 10, judged: [number, number][] = []): CaseScore {
  const free = gold.map((g) => ({ ...g, used: false }));
  const usedFindings = new Set<number>();
  let matched = 0;
  for (const [gi, fi] of judged) {
    const g = free[gi];
    if (!g || g.used || fi < 0 || fi >= findings.length || usedFindings.has(fi)) continue;
    g.used = true;
    usedFindings.add(fi);
    matched++;
  }
  for (const [fi, f] of findings.entries()) {
    if (usedFindings.has(fi)) continue;
    const hit = free
      .filter((g) => !g.used && lineMatch(g, f, window))
      .sort((a, b) => Math.abs(a.line - f.line) - Math.abs(b.line - f.line))[0];
    if (hit) {
      hit.used = true;
      matched++;
    }
  }
  return { id, gold: gold.length, found: findings.length, matched, nits: findings.filter((f) => f.severity === 'nit').length };
}

export interface Totals {
  cases: number;
  recall: number;
  precision: number;
  nitShare: number;
}

export function totals(scores: CaseScore[]): Totals {
  const sum = (k: keyof Omit<CaseScore, 'id'>) => scores.reduce((n, s) => n + s[k], 0);
  const ratio = (a: number, b: number) => (b === 0 ? 0 : Math.round((a / b) * 1000) / 1000);
  return { cases: scores.length, recall: ratio(sum('matched'), sum('gold')), precision: ratio(sum('matched'), sum('found')), nitShare: ratio(sum('nits'), sum('found')) };
}

/** How far a score may fall below the accepted baseline before a change is blocked. */
export const TOLERANCE = 0.05;

export function gateFails(now: Totals, baseline: Totals | null): string[] {
  if (!baseline) return [];
  const fails: string[] = [];
  if (now.recall < baseline.recall - TOLERANCE) fails.push(`recall ${now.recall} < baseline ${baseline.recall}`);
  if (now.precision < baseline.precision - TOLERANCE) fails.push(`precision ${now.precision} < baseline ${baseline.precision}`);
  return fails;
}
