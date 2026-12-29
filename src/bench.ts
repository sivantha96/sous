export interface BenchItem {
  repo: string;
  number: number;
  head: string;
  /** A branch name, or the 40-character sha the PR is compared with. */
  base: string;
  comments: { path: string; line: number; body: string }[];
}

/** One AACR-Bench row: one comment on one PR (https://huggingface.co/datasets/Alibaba-Aone/aacr-bench). */
interface AacrRow {
  pr_url: string;
  /** Despite its name, the commit the PR is compared with. */
  pr_source_commit: string;
  /** The PR's head when it was annotated. */
  pr_target_commit: string;
  note: string;
  path: string;
  side?: string;
  from_line?: number | null;
  to_line?: number | null;
  category?: string;
  /** 0 marks a comment the annotators called wrong. */
  label?: number;
}

const REPO = /^[A-Za-z0-9][\w.-]*\/(?!\.\.?$)[\w.-]+$/;
export const SHA = /^[0-9a-f]{40}$/;

/** Reads a JSON array, or one JSON object per line. */
function rows(text: string): unknown[] {
  try {
    const v = JSON.parse(text) as unknown;
    return Array.isArray(v) ? v : [v];
  } catch {
    return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as unknown);
  }
}

/**
 * Benchmark PRs from a file in Sous's own shape, or in AACR-Bench's, which is grouped by PR here. Its wrong comments
 * and its style comments are left out: Sous doesn't look for the second kind, so they would only lower recall.
 */
export function benchItems(text: string): BenchItem[] {
  const all = rows(text);
  const items = all.length && all.every((r) => typeof (r as AacrRow)?.pr_url === 'string') ? fromAacr(all as AacrRow[]) : (all as BenchItem[]);
  for (const it of items) {
    // The names become folder and git arguments, and the file came from someone else.
    if (!REPO.test(it.repo) || !Number.isInteger(it.number) || !SHA.test(it.head) || !it.base || it.base.startsWith('-') || !Array.isArray(it.comments)) throw new Error(`not a benchmark PR: ${JSON.stringify({ repo: it.repo, number: it.number, head: it.head, base: it.base })}`);
  }
  return items;
}

function fromAacr(all: AacrRow[]): BenchItem[] {
  const prs = new Map<string, BenchItem>();
  for (const r of all) {
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(r.pr_url);
    if (!m) throw new Error(`not a GitHub PR link: ${r.pr_url}`);
    const line = r.to_line || r.from_line;
    if (r.label === 0 || r.category?.startsWith('Maintainability') || (r.side && r.side !== 'right') || !r.path || !line) continue;
    const key = `${m[1]}#${m[2]}@${r.pr_target_commit}`;
    const it = prs.get(key) ?? { repo: m[1]!, number: Number(m[2]), head: r.pr_target_commit, base: r.pr_source_commit, comments: [] };
    it.comments.push({ path: r.path, line, body: r.note });
    prs.set(key, it);
  }
  return [...prs.values()];
}
