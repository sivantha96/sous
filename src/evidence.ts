import { unheaded } from './comment.ts';
import type { Finding, Quote, Side } from './voice-lint.ts';

/** A model copies a quote exactly but often miscounts its line by a few. */
export const QUOTE_SLACK = 3;

/** Line numbers a review comment may anchor to on each side: lines a hunk keeps or adds (RIGHT), keeps or removes (LEFT). `text` is each RIGHT line's own text. */
export function diffLines(patch: string | undefined): { RIGHT: Set<number>; LEFT: Set<number>; text: Map<number, string> } {
  const out = { RIGHT: new Set<number>(), LEFT: new Set<number>(), text: new Map<number, string>() };
  let left = 0;
  let right = 0;
  let inHunk = false;
  for (const row of (patch ?? '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) {
      left = Number(hunk[1]);
      right = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    // A deleted file's header is `+0,0`, so `right === 0` can't mean "before the first hunk".
    if (!inHunk || row.startsWith('\\')) continue;
    if (!row.startsWith('-')) out.text.set(right, row.slice(1));
    if (row.startsWith('-')) out.LEFT.add(left++);
    else if (row.startsWith('+')) out.RIGHT.add(right++);
    else {
      out.LEFT.add(left++);
      out.RIGHT.add(right++);
    }
  }
  return out;
}

/** Where `quote` sits: the given line if it holds it, else the one line within the slack that does. A tie, or none, fails. */
export function locate(lines: string[], line: number, quote: string): number | null {
  const q = quote.trim();
  // A blank line is cited by an empty quote, at its exact line: a table a blank line breaks has no other proof.
  if (!q) return lines[line - 1]?.trim() === '' ? line : null;
  if (lines[line - 1]?.includes(q)) return line;
  const near: number[] = [];
  for (let l = Math.max(1, line - QUOTE_SLACK); l <= Math.min(lines.length, line + QUOTE_SLACK); l++) if (l !== line && lines[l - 1]?.includes(q)) near.push(l);
  return near.length === 1 ? near[0]! : null;
}

/** A path written without its folders is completed only when exactly one file in the tree ends with it. */
export function completePath(path: string, tree: string[]): string | null {
  if (tree.includes(path)) return path;
  const hits = tree.filter((t) => t.endsWith(`/${path}`));
  return hits.length === 1 ? hits[0]! : null;
}

export interface EvidenceContext {
  files: { filename: string; patch?: string }[];
  /** Every path at the head. */
  tree: string[];
  /** File lines at the head (RIGHT) or at the base (LEFT); null when the file isn't there. */
  read: (side: Side, path: string) => string[] | null;
}

/**
 * Checks every finding mechanically before anything is posted: its path, its anchor quote,
 * its evidence and its counter-evidence must all be exact text at the cited lines (moved within
 * ±3 lines when the count is off), and its anchor must be a line of the diff on its side.
 * Returns corrected findings and, per finding index, what still fails.
 */
export function verifyEvidence(findings: Finding[], ctx: EvidenceContext): { findings: Finding[]; problems: { index: number; problem: string }[] } {
  const anchors = new Map(ctx.files.map((f) => [f.filename, diffLines(f.patch)]));
  const problems: { index: number; problem: string }[] = [];
  // A file the PR deletes is gone from the head tree, but a short path to it still completes.
  const paths = [...new Set([...ctx.tree, ...ctx.files.map((f) => f.filename)])];
  const fixQuote = (q: Quote, index: number, what: string): Quote => {
    const side = q.side ?? 'RIGHT';
    const path = completePath(q.path, paths) ?? q.path;
    if (!q.side) {
      // No side given and the file is gone at the head (the PR deleted it): its quote can only be removed code, on a LEFT diff line.
      const head = ctx.read('RIGHT', path);
      if (!head) {
        const base = ctx.read('LEFT', path);
        const at = base ? locate(base, q.line, q.quote) : null;
        if (at !== null && anchors.get(path)?.LEFT.has(at)) return { ...q, path, line: at, side: 'LEFT' };
      }
    }
    const lines = ctx.read(side, path);
    if (!lines) {
      problems.push({ index, problem: `${what} ${q.path}: file not found at ${side === 'LEFT' ? 'the base' : 'the head'}` });
      return q;
    }
    const at = locate(lines, q.line, q.quote);
    if (at === null) {
      // Evidence cited by a line of the .diff file, or miscounted by more than the slack: a quote the whole
      // file holds on exactly one line is the line that was meant. An anchor never moves this far.
      const text = q.quote.trim();
      const hits = what === 'anchor' || !text ? [] : lines.flatMap((l, i) => (l.includes(text) ? [i + 1] : []));
      if (hits.length === 1) return { ...q, path, line: hits[0]! };
      problems.push({ index, problem: `${what} ${path}:${q.line}: quote not found within ${QUOTE_SLACK} lines (or found twice)` });
      return { ...q, path };
    }
    return { ...q, path, line: at };
  };
  const out = findings.map((f, index) => {
    const side = f.side ?? 'RIGHT';
    let { path, line } = f;
    path = completePath(path, paths) ?? path;
    // A one-line "range" is a plain comment.
    const startLine = f.startLine === f.line ? undefined : f.startLine;
    // A range's quote may be its first line (the verifier's anchor); the writer moves `line` to the last.
    const inRange = startLine !== undefined && startLine < line && !!f.quote?.trim() && !!ctx.read(side, path)?.slice(startLine - 1, line).some((l) => l.includes(f.quote!.trim()));
    if (!f.quote) problems.push({ index, problem: `${f.path}:${f.line}: no anchor quote` });
    else if (!inRange) {
      const fixed = fixQuote({ path, line, quote: f.quote, side }, index, 'anchor');
      ({ path, line } = fixed);
    }
    if (!anchors.get(path)?.[side].has(line)) {
      const noPatch = ctx.files.some((x) => x.filename === path && x.patch === undefined);
      problems.push({
        index,
        problem: noPatch
          ? `${path}:${line}: GitHub serves no patch for this file (too large or binary), so no line of it takes an inline comment; anchor on the same point in another changed file, or drop it`
          : `${path}:${line}: not a ${side === 'LEFT' ? 'removed or kept' : 'added or kept'} line of the diff; GitHub would reject the whole review`,
      });
    }
    const evidence = (f.evidence ?? []).map((q) => fixQuote(q, index, 'evidence'));
    if (!f.counterEvidence?.length) problems.push({ index, problem: `${path}:${line}: no counter-evidence (the guard, caller or test checked while trying to refute it)` });
    const counterEvidence = (f.counterEvidence ?? []).map((q) => fixQuote(q, index, 'counter-evidence'));
    const wrong = wrongSection(`${f.body}\n${f.fix ?? ''}`, evidence, ctx.read, [f.quote ?? '', ...evidence.map((q) => q.quote)]);
    if (wrong) problems.push({ index, problem: wrong });
    const out = { ...f, path, line, evidence, counterEvidence };
    if (startLine === undefined) delete out.startLine;
    return out;
  });
  return { findings: out, problems };
}

const SECTION = /^#{1,6}\s+(\d+(?:\.\d+)*[a-z]?)[.\s]/;

/**
 * A finding that cites a numbered doc section (`§3.3`) while every evidence line it quotes from a Markdown
 * file sits under another numbered heading. A cite of a parent section (`§3` for a line under 3.11) stands.
 */
function wrongSection(text: string, evidence: Quote[], read: EvidenceContext['read'], quotes: string[]): string | null {
  const sections = (s: string) => [...s.matchAll(/§\s?(\d+(?:\.\d+)*[a-z]?)/g)].map((m) => m[1]!);
  // A section a quoted line already names is that line's own reference, repeated.
  const repeated = new Set(quotes.flatMap(sections));
  const cited = sections(text).filter((c) => !repeated.has(c));
  if (!cited.length) return null;
  const under: { q: Quote; section: string }[] = [];
  for (const q of evidence) {
    if (!/\.mdx?$/i.test(q.path)) continue;
    const lines = read(q.side ?? 'RIGHT', q.path);
    for (let l = Math.min(q.line, lines?.length ?? 0); l >= 1; l--) {
      const section = SECTION.exec(lines![l - 1]!)?.[1];
      if (section) {
        under.push({ q, section });
        break;
      }
    }
  }
  if (!under.length || under.some((u) => cited.some((c) => u.section === c || u.section.startsWith(`${c}.`)))) return null;
  const { q, section } = under[0]!;
  return `${q.path}:${q.line} is under §${section}, but the finding cites §${cited[0]}`;
}

/** The only fields a repair may change. Anything else in a correction is ignored. */
export interface Correction {
  index: number;
  target: 'anchor' | 'evidence' | 'counterEvidence';
  item?: number;
  field: 'line' | 'side' | 'path' | 'quote';
  value: string | number;
}

export function applyCorrections(findings: Finding[], corrections: Correction[]): Finding[] {
  const out = findings.map((f) => ({ ...f, evidence: [...(f.evidence ?? [])], counterEvidence: [...(f.counterEvidence ?? [])] }));
  for (const c of corrections) {
    const f = out[c.index];
    // A correction that matches nothing would be dropped silently and use up the one repair.
    if (!f) throw new Error(`correction for finding #${c.index}: no such finding`);
    if (!['line', 'side', 'path', 'quote'].includes(c.field)) continue;
    const value = c.field === 'line' ? Number(c.value) : c.field === 'side' ? (c.value === 'LEFT' ? 'LEFT' : 'RIGHT') : String(c.value);
    if (c.target === 'anchor') Object.assign(f, { [c.field]: value });
    else {
      const q = f[c.target]?.[c.item ?? -1];
      if (!q) throw new Error(`correction for finding #${c.index}: no ${c.target} item ${c.item ?? '(none given)'}; a repair fixes an existing quote and can't add one`);
      Object.assign(q, { [c.field]: value });
    }
  }
  return out;
}

const words = (s: string): Set<string> => new Set(s.toLowerCase().replace(/<!--[\s\S]*?-->|`[^`]*`/g, ' ').split(/[^a-z0-9]+/).filter((w) => w.length > 2));
const firstSentence = (s: string): string => s.split(/\n|(?<=\.)\s/)[0] ?? s;

/** Same point already posted by Sous: same file, within 3 lines, and mostly the same words in the first sentence. */
export function isDuplicate(f: Pick<Finding, 'path' | 'line' | 'body'>, existing: { path: string; line: number | null; body: string }): boolean {
  if (existing.path !== f.path || existing.line === null || Math.abs(existing.line - f.line) > QUOTE_SLACK) return false;
  const a = words(firstSentence(f.body));
  const b = words(firstSentence(unheaded(existing.body)));
  if (a.size === 0 || b.size === 0) return false;
  const shared = [...a].filter((w) => b.has(w)).length;
  return shared / Math.min(a.size, b.size) >= 0.6;
}

type Verified = { kept?: { id?: string; merged?: string[] }[]; dropped?: { id?: string }[] };

/** How many decisions the verifier made for each id: kept, merged into a kept one, or dropped. */
export function decisionCounts(verified: Verified): Map<string, number> {
  const decided = new Map<string, number>();
  const count = (id: string | undefined) => id && decided.set(id, (decided.get(id) ?? 0) + 1);
  for (const k of verified.kept ?? []) {
    count(k.id);
    for (const m of k.merged ?? []) count(m);
  }
  for (const d of verified.dropped ?? []) count(d.id);
  return decided;
}

/** Every lens candidate id has exactly one verifier decision: kept, merged into a kept one, or dropped. */
export function missingDecisions(candidateIds: string[], verified: Verified): string[] {
  const decided = decisionCounts(verified);
  return candidateIds.filter((id) => decided.get(id) !== 1);
}

/** Ids the verifier decided more than once (e.g. merged and dropped): the fix is to pick one, not to decide. */
export function decidedTwice(candidateIds: string[], verified: Verified): string[] {
  const decided = decisionCounts(verified);
  return candidateIds.filter((id) => (decided.get(id) ?? 0) > 1);
}

/** The files of a `git diff` output with their line sets per side, for checking an anchor before the writer runs. */
export function diffFileLines(diff: string): Map<string, ReturnType<typeof diffLines>> {
  const out = new Map<string, ReturnType<typeof diffLines>>();
  for (const part of diff.split(/^(?=diff --git )/m)) {
    const name = /^diff --git a\/.+? b\/(.+)$/m.exec(part)?.[1];
    // Without the part's last newline, which `diffLines` would count as one more kept line.
    if (name) out.set(name, diffLines(part.replace(/\n$/, '')));
  }
  return out;
}

/** `path:line` cites in a verifier's `verified` note that none of the finding's quotes show: the reader of the comment can't check them. */
export function unshownCites(kept: { verified?: string; path?: string; line?: number; evidence?: { path?: string; line?: number }[]; counterEvidence?: { path?: string; line?: number }[]; memory?: string[] }): string[] {
  const memory = (kept.memory ?? []).flatMap((m) => (/:\d+$/.test(m) ? [{ path: m.slice(0, m.lastIndexOf(':')), line: Number(m.slice(m.lastIndexOf(':') + 1)) }] : []));
  const shown = [{ path: kept.path, line: kept.line }, ...(kept.evidence ?? []), ...(kept.counterEvidence ?? []), ...memory].filter((q) => q.path && q.line);
  const same = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
  const cites = [...(kept.verified ?? '').matchAll(/([\w@.\/\[\]()-]+\.[A-Za-z]\w*):(\d+)/g)].map((m) => ({ path: m[1]!, line: Number(m[2]) }));
  return [...new Set(cites.filter((c) => !shown.some((q) => same(q.path!, c.path) && Math.abs(q.line! - c.line) <= QUOTE_SLACK)).map((c) => `${c.path}:${c.line}`))];
}
