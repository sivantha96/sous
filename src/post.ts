import { folded, headed } from './comment.ts';
import { diffLines } from './evidence.ts';
import { INVISIBLE } from './hidden.ts';
import { cleanForPublishing, findSecrets } from './published.ts';
import { get, send, type Gh } from './gh.ts';
import { lintFinding, lintText, type Finding } from './voice-lint.ts';

/** APPROVE is deliberately not in this type: a draft never approves. Only `settle` in approvals.ts does, from the votes. */
export type ReviewEvent = 'COMMENT' | 'REQUEST_CHANGES';

/** What the writer subagent hands to `sous post`. */
export interface Draft {
  org: string;
  repo: string;
  number: number;
  head: string;
  findings: Finding[];
  /** Points about the PR itself (its title, its description, a file GitHub serves no patch for): one line each, in the review body. */
  bodyPoints?: string[];
  /** On a partial review: how many changed files Sous read, and how many the PR has. */
  filesRead?: number;
  filesTotal?: number;
  /** The changed files a partial review did not read (the plan's `capped`). */
  filesNotRead?: string[];
  /** Set by `sous post` when the PR moved during the review: the body names the head that was read. */
  moved?: boolean;
}

/**
 * The review body, one line each: what a partial review did not read, and the points about the PR
 * itself, which have no diff line to sit on. Empty for a full review with no such point.
 */
export function bodyLines(d: Pick<Draft, 'bodyPoints' | 'filesRead' | 'filesTotal' | 'filesNotRead'> & Partial<Pick<Draft, 'moved' | 'head'>>): string[] {
  const lines: string[] = [];
  const partial = d.filesRead !== undefined && d.filesTotal !== undefined && d.filesRead < d.filesTotal;
  if (partial) {
    const named = (d.filesNotRead ?? []).slice(0, 10).map((f) => `\`${f}\``).join(', ');
    const more = (d.filesNotRead?.length ?? 0) - 10;
    lines.push(`Sous read ${d.filesRead} of ${d.filesTotal} changed files; the rest were not reviewed${named ? `: ${named}${more > 0 ? ` and ${more} more` : ''}` : ''}.`);
  }
  if (d.moved && d.head) lines.push(`This review read ${d.head.slice(0, 12)}. Commits pushed after it are reviewed next.`);
  for (const p of d.bodyPoints ?? []) if (p.trim()) lines.push(p.trim().replace(/\s*\n\s*/g, ' '));
  return lines.length > 1 ? lines.map((l) => `- ${l}`) : lines;
}

export interface ReviewPayload {
  commit_id: string;
  body: string;
  /** Omitted for a pending review that only you can see. */
  event?: ReviewEvent;
  comments: { path: string; line: number; side: 'RIGHT' | 'LEFT'; body: string; start_line?: number; start_side?: 'RIGHT' | 'LEFT' }[];
}

/** Hidden in every Sous comment, so Sous can tell its own comments from yours. */
export const marker = (head: string): string => `<!-- sous:${head.slice(0, 12)} -->`;
export const hasMarker = (body: string | null | undefined): boolean => /<!-- sous:[0-9a-f]+ -->/.test(body ?? '');

/** Every comment and reply Sous posts ends with the italic attribution, then the hidden marker. */
export const signed = (text: string, attribution: string, head: string): string => `${cleanForPublishing(text.trim())}\n\n_${attribution}_\n\n${marker(head)}`;

/** Every comment opens with its severity badge (CRITICAL, HIGH, MEDIUM or MINOR) and its title, and folds its fix. */
const render = (f: Finding): string => headed(f, [f.body, folded([f.fix?.trim(), f.replace ? `\`\`\`suggestion\n${f.replace.new ? `${f.replace.new}\n` : ''}\`\`\`` : ''].filter(Boolean).join('\n\n'))].filter(Boolean).join('\n\n'));

const MAX_REPLACED = 10;
const urls = (s: string): string[] => s.match(/\bhttps?:\/\/[^\s"'`<>)]+/gi) ?? [];

/** Why a finding's one-click edit can't be offered. A click commits it, so it must replace exactly the lines it was written for. */
function replaceProblems(f: Finding, lines: Map<number, string> | undefined): string[] {
  if (!f.replace) return [];
  const { old, new: text } = f.replace;
  if (typeof old !== 'string' || typeof text !== 'string') return ['`replace` needs `old` and `new`'];
  const out: string[] = [];
  const from = f.startLine ?? f.line;
  const now = Array.from({ length: Math.max(0, f.line - from + 1) }, (_, i) => lines?.get(from + i));
  if (f.side === 'LEFT') out.push('`replace` needs the RIGHT side: a removed line can\'t be edited');
  else if (now.some((l) => l === undefined) || now.join('\n') !== old) out.push(`\`replace.old\` is not exactly lines ${from}-${f.line} of the diff, indentation included`);
  if (old === text) out.push('`replace` changes nothing');
  if (now.length > MAX_REPLACED || text.split('\n').length > MAX_REPLACED) out.push(`\`replace\` is over ${MAX_REPLACED} lines: describe the fix instead`);
  if (text.includes('```')) out.push('`replace.new` holds a code fence, which would end the suggestion early');
  if (new RegExp(INVISIBLE.source, 'u').test(text)) out.push('`replace.new` holds an invisible character');
  if (urls(text).some((u) => !urls(old).includes(u))) out.push('`replace.new` adds a link the code does not have');
  out.push(...findSecrets(text).map((s) => `${s} in \`replace.new\``));
  return out.map((p) => `${p}; correct it, or leave \`replace\` out`);
}

/** RIGHT-side line numbers a review comment may anchor to: lines a hunk adds or keeps. */
export const rightLines = (patch: string | undefined): Set<number> => diffLines(patch).RIGHT;

export class LintError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`refusing to post:\n- ${problems.join('\n- ')}`);
    this.problems = problems;
  }
}

/** One open entry of an org's questions.md: /learn removes an entry once it is answered, so every entry is open. */
export type OpenQuestion = { heading: string; where: string; body: string; holds?: string };

/** Splits questions.md into its `## ` entries, each with its **Where:** line. */
export function openQuestions(text: string): OpenQuestion[] {
  return text
    .split(/^(?=## )/m)
    .filter((e) => e.startsWith('## '))
    .map((e) => ({ heading: e.slice(3, e.indexOf('\n') === -1 ? undefined : e.indexOf('\n')).trim(), where: /^- \*\*Where:\*\*(.*)$/m.exec(e)?.[1] ?? '', body: e, holds: /^- \*\*Holds:\*\*(.*)$/m.exec(e)?.[1] }));
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Names in backticks (identifiers, not paths or file names): what a question or a finding is about. */
const names = (s: string): Set<string> => new Set([...s.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!.replace(/\(\)$/, '')).filter((t) => /^[A-Za-z_$][\w$.]*$/.test(t) && !/\.[a-z]{1,4}$/.test(t)));

/**
 * The open question that holds a finding until Sivantha answers. Its **Where:** names this PR, and either its
 * **Holds:** line lists the anchor, or (with no such line) it cites a line within 3 of the anchor or of the
 * finding's evidence, and the two share a name when both name something. So a nearby finding on another subject
 * posts, and moving the anchor does not get past the question.
 */
/** Matches `repo#n` in a question's **Where:** line. */
export const namesPr = (repo: string, n: number): RegExp => new RegExp(`(^|[^\\w-])${escape(repo.split('/')[1] ?? repo)}#${n}(?!\\d)`, 'i');

export function heldBy(questions: OpenQuestion[], repo: string, n: number, f: { path: string; line: number; evidence?: { path: string; line: number }[]; text?: string }): OpenQuestion | undefined {
  const pr = namesPr(repo, n);
  const cites = (text: string, spots: { path: string; line: number }[]) => spots.some((s) => [...text.matchAll(new RegExp(`${escape(s.path)}:(\\d+)(?:-(\\d+))?`, 'g'))].some((m) => s.line >= Number(m[1]) - 3 && s.line <= Number(m[2] ?? m[1]) + 3));
  const about = names(f.text ?? '');
  const sameSubject = (q: OpenQuestion) => {
    const asked = names(q.body);
    return !about.size || !asked.size || [...about].some((t) => asked.has(t));
  };
  return questions.find((q) => pr.test(q.where) && (q.holds !== undefined ? cites(q.holds, [f]) : cites(q.body, [f, ...(f.evidence ?? [])]) && sameSubject(q)));
}

export function buildReview(
  d: Draft,
  opts: { pending: boolean; attribution: string; files: { filename: string; patch?: string }[]; suggestions?: boolean; ownPr?: boolean; questions?: OpenQuestion[]; commit?: string },
): ReviewPayload {
  const problems = d.findings.flatMap((f) => lintFinding(f).map((p) => `${f.path}:${f.line}: ${p}`));
  for (const f of d.findings) {
    const q = heldBy(opts.questions ?? [], d.repo, d.number, { path: f.path, line: f.line, evidence: f.evidence, text: `${f.title ?? ''}\n${f.body}\n${f.fix ?? ''}` });
    if (q) problems.push(`${f.path}:${f.line}: held by an open question in questions.md ("${q.heading}"); it goes to Sivantha, not the PR`);
  }
  if (!opts.suggestions) for (const f of d.findings.filter((f) => f.severity === 'suggestion')) problems.push(`${f.path}:${f.line}: suggestions are off for this org; leave them out (they still count in evals)`);
  for (const f of d.findings.filter((f) => f.owner)) problems.push(`${f.path}:${f.line}: owner decision; it goes to questions.md, never the PR`);
  const body = bodyLines(d);
  for (const l of body) problems.push(...lintText(l).map((p) => `review body: ${p}`));
  if (d.findings.length === 0 && !d.bodyPoints?.some((p) => p.trim())) problems.push('no findings; record the head with `sous mark` instead');
  if (!/^[0-9a-f]{40}$/.test(d.head)) problems.push('head is not a full commit sha');
  const anchors = new Map(opts.files.map((f) => [f.filename, diffLines(f.patch)]));
  for (const f of d.findings) {
    const lines = anchors.get(f.path)?.[f.side ?? 'RIGHT'];
    if (!lines?.has(f.line)) problems.push(`${f.path}:${f.line}: not a line in the diff; GitHub would reject the whole review`);
    problems.push(...replaceProblems(f, anchors.get(f.path)?.text).map((p) => `${f.path}:${f.line}: ${p}`));
    if (f.startLine !== undefined) {
      // GitHub needs every line of a range inside one hunk, so each line between must be a diff line too.
      const span = Array.from({ length: f.line - f.startLine + 1 }, (_, i) => f.startLine! + i);
      if (f.startLine >= f.line || !span.every((l) => lines?.has(l))) problems.push(`${f.path}:${f.startLine}-${f.line}: a range must run forward inside one hunk of the diff`);
    }
  }
  if (problems.length) throw new LintError(problems);

  const payload: ReviewPayload = {
    // The body is empty unless the review was partial or has a point about the PR itself.
    // The reviewed head, or the PR's new one when a force push dropped the reviewed head from the PR.
    commit_id: opts.commit ?? d.head,
    body: body.length ? signed(body.join('\n'), opts.attribution, d.head) : '',
    comments: d.findings.map((f) => ({
      path: f.path,
      line: f.line,
      side: f.side ?? 'RIGHT',
      ...(f.startLine !== undefined ? { start_line: f.startLine, start_side: f.side ?? 'RIGHT' } : {}),
      body: signed(render(f), opts.attribution, d.head),
    })),
  };
  // GitHub refuses REQUEST_CHANGES on your own PR, and Sous posts as you.
  if (!opts.pending) payload.event = !opts.ownPr && d.findings.some((f) => f.severity === 'critical' || f.severity === 'major') ? 'REQUEST_CHANGES' : 'COMMENT';
  return payload;
}

interface PostedReview {
  id: number;
}
interface ReviewComment {
  id: number;
  pull_request_review_id: number;
}

export async function postReview(gh: Gh, d: Draft, payload: ReviewPayload): Promise<{ reviewId: number; commentIds: number[] }> {
  if ((payload as { event?: string }).event === 'APPROVE') throw new Error('a draft never approves; only the votes do (approvals.ts)');
  const url = `repos/${d.repo}/pulls/${d.number}/reviews`;
  // If GitHub ever requires a body for this event, fall back to the attribution line alone.
  const review = await send<PostedReview>(gh, 'POST', url, payload).catch((e: Error) => {
    if (!/body/i.test(e.message) || payload.body) throw e;
    return send<PostedReview>(gh, 'POST', url, { ...payload, body: payload.comments[0]!.body.split('\n\n').slice(-2).join('\n\n') });
  });
  const comments = await get<ReviewComment[]>(gh, `repos/${d.repo}/pulls/${d.number}/reviews/${review.id}/comments?per_page=100`);
  return { reviewId: review.id, commentIds: comments.map((c) => c.id) };
}

interface Review {
  id: number;
  user: { login: string } | null;
  state: string;
  body: string | null;
}

/**
 * Dismisses a request-changes review once its Majors are fixed. Only a review Sous wrote:
 * recorded in state, posted by this account, and with the marker on its comments (the body is empty).
 */
export async function dismissOwn(gh: Gh, repo: string, n: number, reviewId: number, me: string, ownIds: number[], message: string): Promise<void> {
  const r = await get<Review>(gh, `repos/${repo}/pulls/${n}/reviews/${reviewId}`);
  const notOurs = (): never => {
    throw new Error(`review ${reviewId} is not a Sous review; not dismissing`);
  };
  if (!ownIds.includes(reviewId) || r.user?.login !== me) notOurs();
  if (r.body && !hasMarker(r.body)) notOurs();
  const comments = await get<{ body: string }[]>(gh, `repos/${repo}/pulls/${n}/reviews/${reviewId}/comments?per_page=100`);
  if (!comments.some((c) => hasMarker(c.body)) && !hasMarker(r.body)) notOurs();
  if (r.state !== 'CHANGES_REQUESTED') throw new Error(`review ${reviewId} is ${r.state}, nothing to dismiss`);
  const problems = lintText(message);
  if (problems.length) throw new LintError(problems);
  await send(gh, 'PUT', `repos/${repo}/pulls/${n}/reviews/${reviewId}/dismissals`, { message, event: 'DISMISS' });
}
