import type { Profile } from './config.ts';
import { get, getAll, type Gh } from './gh.ts';
import { hasMarker } from './post.ts';
import { askedByHand, askedEver, panelDue, prKey, type OrgState } from './state.ts';
import { threadSignals, type PrComment, type ThreadSignal } from './threads.ts';

/** REPLY: teammates replied or reacted on Sous's comments, with no new push to review. REREQUESTED: the author asked for your review again after Sous's last review, with no new push. */
export type Reason = 'NEW' | 'PUSHED' | 'REPLY' | 'REREQUESTED';

export interface DueItem {
  org: string;
  repo: string;
  number: number;
  title: string;
  head: string;
  base: string;
  reason: Reason;
  /** How many open PRs this one is stacked on: a stack is reviewed from the bottom, which merges first. */
  depth: number;
  /** Replies and reactions on Sous's threads, for the reply judge. Empty when there are none. */
  threads: ThreadSignal[];
  /** `incremental`: the previous head is an ancestor, so `sous checkout --since` reviews only the files whose own patch changed after `since` (a base merge alone changes none). */
  scope: 'full' | 'incremental';
  since?: string;
  /** The full panel read this PR a short while ago: one reader takes this push, and the next panel reads it too. */
  oneReader?: true;
  /** On a pushed PR: the merge base Sous recorded and the one now, so a learning round can tell why a push was reviewed in full. */
  seenMergeBase?: string;
  mergeBase?: string;
}

/** How long a run keeps taking new PRs. Runs start at most once an hour and a review takes up to about 20 minutes. */
export const RUN_BUDGET_MINUTES = 40;

/** Every org's due PRs in one queue, an org at a time, without those the run already had. A run keeps `maxReviewsPerRun` of them going at once. */
export const takeOrder = <T extends { repo: string; number: number }>(orgs: { due: T[] }[], done: Set<string>): T[] => orgs.flatMap((o) => o.due.filter((d) => !done.has(prKey(d.repo, d.number).toLowerCase())));

/**
 * A content id for a PR's change, independent of commits and line numbers: the same patch rebased
 * onto a new base gets the same id while its hunks' surrounding lines are unchanged; a change to the
 * PR's lines or where they sit against the base changes it.
 */
export function patchId(files: { filename: string; patch?: string }[]): string {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => a.filename.localeCompare(b.filename))) {
    h.update(`${f.filename}\n`);
    for (const row of (f.patch ?? '').split('\n')) if (/^[+\- ]/.test(row) && !/^(\+\+\+|---)/.test(row)) h.update(`${row.trimEnd()}\n`);
  }
  return h.digest('hex').slice(0, 16);
}

/** How a push relates to what Sous reviewed: review only the delta, skip it, or review in full. */
export function pushScope(seen: { head: string; mergeBase?: string; patchId?: string }, now: { compareStatus: string; mergeBase: string; patchId: string }): 'incremental' | 'skip' | 'full' {
  if (seen.patchId && seen.patchId === now.patchId) return 'skip';
  // Only after a review Sous posted (post records mergeBase): a head only baselined was never reviewed in full.
  // A base merged in moves the merge base but not the PR's own patch; checkout --since compares patches per file.
  // A force push too: checkout --since compares each file's patch against the current base, and falls back to full when the old head is gone.
  if ((now.compareStatus === 'ahead' || now.compareStatus === 'diverged') && seen.mergeBase) return 'incremental';
  return 'full';
}

import { createHash } from 'node:crypto';
import { isNoiseOnly } from './noise.ts';
export { isNoiseOnly };

export function classify(state: OrgState, repo: string, n: number, head: string): Reason | null {
  const seen = state.prs[prKey(repo, n)];
  if (!seen) return 'NEW';
  return seen.head === head ? null : 'PUSHED';
}

/** Reviews that only wrap thread replies: GitHub files each reply as a review with no body, at the head of that moment. */
export function replyOnlyReviews(comments: { in_reply_to_id?: number; pull_request_review_id?: number | null }[]): number[] {
  const only = new Map<number, boolean>();
  for (const c of comments) if (c.pull_request_review_id) only.set(c.pull_request_review_id, (only.get(c.pull_request_review_id) ?? true) && !!c.in_reply_to_id);
  return [...only].filter(([, yes]) => yes).map(([id]) => id);
}

/** Your own latest review, ignoring reviews Sous posted. A head you reviewed yourself is not due. */
export function yourLatestHead(reviews: { id?: number; user: { login: string } | null; commit_id: string; body: string | null; submitted_at?: string }[], me: string, sousReviewIds: number[] = []): string | null {
  // Sous's thread replies come wrapped in reviews under your account; `sous reply` records their ids. Your own inline-only review still counts.
  const yours = reviews.filter((r) => r.user?.login === me && !hasMarker(r.body) && r.submitted_at && !(r.id !== undefined && sousReviewIds.includes(r.id)));
  return yours.sort((a, b) => b.submitted_at!.localeCompare(a.submitted_at!))[0]?.commit_id ?? null;
}

interface TimelineEvent {
  event: string;
  created_at?: string;
  actor?: { login: string } | null;
  requested_reviewer?: { login: string } | null;
}

/**
 * Whether someone other than you asked for your review after `since`. Sous gives back your review
 * request itself after posting (as you), so only a request by someone else counts.
 */
export function rerequestedAfter(events: TimelineEvent[], me: string, since: string): boolean {
  return events.some((e) => e.event === 'review_requested' && e.requested_reviewer?.login === me && e.actor?.login !== me && (e.created_at ?? '') > since);
}

/** Runs fn over items, at most `limit` at a time, keeping order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const RANK: Record<Reason, number> = { REPLY: 0, REREQUESTED: 1, PUSHED: 1, NEW: 2 };
/** Replies first (a push that answers Sous's threads too), then pushes, then new PRs: a waiting author is blocked on you. Then the bottom of each stack, then the oldest PR. */
const rank = (d: DueItem): number => (d.threads?.length ? 0 : RANK[d.reason]);
export const byPriority = (a: DueItem, b: DueItem): number => rank(a) - rank(b) || a.depth - b.depth || a.number - b.number;

/** How many of `prs` sit under a branch: its base is the head of one, whose base is the head of the next. */
export function stackDepth(prs: Map<string, string>, repo: string, base: string): number {
  const seen = new Set<string>();
  for (let ref: string | undefined = base; ref !== undefined && prs.has(`${repo} ${ref}`) && !seen.has(ref); ref = prs.get(`${repo} ${ref}`)) seen.add(ref);
  return seen.size;
}

interface SearchItem {
  number: number;
  repository_url: string;
}
interface Pull {
  number: number;
  title: string;
  draft: boolean;
  user: { login: string; type: string };
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base: { ref: string };
}
type Team = { slug: string; organization: { login: string } };

export async function findDue(gh: Gh, profile: Profile, state: OrgState, me: string): Promise<{ due: DueItem[]; skipped: { pr: string; why: string }[]; rebased: { pr: string; head: string; mergeBase?: string }[] }> {
  // Teammates' PRs that asked for you or that you reviewed, and your own PRs: Sous reviews those too.
  const queries = [`-author:${me} review-requested:${me}`, `-author:${me} reviewed-by:${me}`, `author:${me}`].map((q) => `is:pr is:open draft:false org:${profile.org} ${q}`);
  const found = new Map<string, SearchItem>();
  const requested = new Set<string>();
  for (const [i, q] of queries.entries()) {
    for (const item of await getAll<SearchItem>(gh, `search/issues?per_page=100&q=${encodeURIComponent(q)}`)) {
      found.set(`${item.repository_url}#${item.number}`, item);
      if (i === 0) requested.add(`${item.repository_url}#${item.number}`);
    }
  }

  // The bot's reviews are not yours, so no search above finds a PR that only it reviewed (one you asked for by hand).
  if (profile.app) {
    const recent = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const known = new Set([...found.values()].map((i) => prKey(i.repository_url.split('/repos/')[1]!, i.number).toLowerCase()));
    const missing = Object.entries(state.prs).flatMap(([k, p]) => (p.reviewedAt > recent && !known.has(k.toLowerCase()) ? [k] : []));
    for (const repo of new Set(missing.map((k) => k.slice(0, k.lastIndexOf('#'))))) {
      // A repo that was deleted or closed to you must not stop the others.
      const open = await getAll<{ number: number; draft: boolean }>(gh, `repos/${repo}/pulls?state=open&per_page=100`).catch(() => []);
      const url = `https://api.github.com/repos/${repo}`;
      for (const p of open) if (!p.draft && missing.includes(prKey(repo, p.number))) found.set(`${url}#${p.number}`, { number: p.number, repository_url: url });
    }
  }

  const due: Omit<DueItem, 'depth'>[] = [];
  /** Each open PR's head branch and the base it targets, by `<repo> <head branch>`. */
  const branches = new Map<string, string>();
  const skipped: { pr: string; why: string }[] = [];
  const rebased: { pr: string; head: string; mergeBase?: string }[] = [];
  let teams: Promise<Team[]> | undefined;
  const myTeams = (): Promise<Team[]> => (teams ??= getAll<Team>(gh, 'user/teams?per_page=100'));
  // One PR's failure is logged as skipped; it never stops the other PRs or the org.
  await mapLimit([...found.values()], 6, async (item) => {
    const repo = item.repository_url.split('/repos/')[1]!;
    try {
      await one(item, repo);
    } catch (e) {
      skipped.push({ pr: prKey(repo, item.number), why: `error: ${(e as Error).message.slice(0, 200)}` });
    }
  });
  return { due: due.map((d) => ({ ...d, depth: stackDepth(branches, d.repo, d.base) })).sort(byPriority), skipped, rebased };

  async function one(item: SearchItem, repo: string): Promise<void> {
    const pull = await get<Pull>(gh, `repos/${repo}/pulls/${item.number}`);
    const key = prKey(repo, item.number);
    // A fork's branch can carry the base's name, and no PR here is stacked on it.
    if (!pull.head.repo || pull.head.repo.full_name === repo) branches.set(`${repo} ${pull.head.ref}`, pull.base.ref);
    if (pull.draft) return;
    if (pull.user.type === 'Bot') return void skipped.push({ pr: key, why: 'bot author' });
    const seen = state.prs[key];
    let read: Promise<(PrComment & { pull_request_review_id?: number | null })[]> | undefined;
    const comments = () => (read ??= getAll<PrComment & { pull_request_review_id?: number | null }>(gh, `repos/${repo}/pulls/${item.number}/comments?per_page=100`));
    const threads = seen?.commentIds.length ? threadSignals(await comments(), seen, me, pull.user.login === me) : [];
    // Pushes only one reader has read are due again for the panel, with or without a new push.
    const owedPanel = !!seen?.owed && panelDue(seen);
    const pushed = classify(state, repo, item.number, pull.head.sha) ?? (owedPanel ? 'PUSHED' : null);
    const asksAgain = async () => !!seen?.reviewedAt && requested.has(`${item.repository_url}#${item.number}`)
      && rerequestedAfter(await getAll<TimelineEvent>(gh, `repos/${repo}/issues/${item.number}/timeline?per_page=100`), me, seen.reviewedAt);
    if (!pushed && (await asksAgain())) {
      due.push({ org: profile.org, repo, number: item.number, title: pull.title, head: pull.head.sha, base: pull.base.ref, reason: 'REREQUESTED', threads, scope: 'full' });
      return;
    }
    if (!pushed && threads.length === 0) return;
    if (!pushed) {
      due.push({ org: profile.org, repo, number: item.number, title: pull.title, head: pull.head.sha, base: pull.base.ref, reason: 'REPLY', threads, scope: 'full' });
      return;
    }
    const reason = pushed;
    // `sous post` posts only where you were asked. A teammate's PR found only because you reviewed it, never in
    // state, gets the same test here, before a review is spent on it.
    if (reason === 'NEW' && pull.user.login !== me && !requested.has(`${item.repository_url}#${item.number}`) && !askedByHand(profile.org, key)) {
      const events = await getAll<Parameters<typeof askedEver>[0][number]>(gh, `repos/${repo}/issues/${item.number}/timeline?per_page=100`);
      if (!askedEver(events, me, profile.org, await myTeams())) return void skipped.push({ pr: key, why: 'not asked: found only because you reviewed it; sous post would refuse (run sous ask to review it)' });
    }
    const reviews = await getAll<Parameters<typeof yourLatestHead>[0][number] & { id: number; state: string }>(gh, `repos/${repo}/pulls/${item.number}/reviews?per_page=100`);
    if (yourLatestHead(reviews, me, [...(seen?.reviewIds ?? []), ...replyOnlyReviews(await comments())]) === pull.head.sha) return;
    // GitHub allows one pending review per person per PR: yours blocks what Sous posts as you, never what its bot posts.
    const pendingReview = profile.app && profile.postingMode === 'post' ? undefined : reviews.find((r) => r.user?.login === me && r.state === 'PENDING' && !seen?.reviewIds.includes(r.id));
    if (pendingReview) return void skipped.push({ pr: key, why: `blocked: your pending review ${pendingReview.id} (commit ${pendingReview.commit_id.slice(0, 8)}) blocks posting; submit or delete it on GitHub` });
    const fileList = await getAll<{ filename: string; patch?: string }>(gh, `repos/${repo}/pulls/${item.number}/files?per_page=100`);
    const files = fileList.map((f) => f.filename);
    if (isNoiseOnly(files)) return void skipped.push({ pr: key, why: 'only lockfiles or generated files' });
    let scope: DueItem['scope'] = 'full';
    let bases: Pick<DueItem, 'seenMergeBase' | 'mergeBase'> = {};
    if (reason === 'PUSHED' && seen) {
      const [delta, base] = await Promise.all([
        get<{ status: string }>(gh, `repos/${repo}/compare/${seen.head}...${pull.head.sha}`).catch(() => ({ status: 'unknown' })),
        get<{ merge_base_commit: { sha: string } }>(gh, `repos/${repo}/compare/${encodeURIComponent(pull.base.ref)}...${pull.head.sha}`).catch(() => null),
      ]);
      const s = pushScope(seen, { compareStatus: delta.status, mergeBase: base?.merge_base_commit.sha ?? '', patchId: patchId(fileList) });
      if (s === 'skip' && !owedPanel) return void rebased.push({ pr: key, head: pull.head.sha, mergeBase: base?.merge_base_commit.sha });
      // The patch is the one a single reader read: the panel still reads what it has not seen.
      scope = s === 'skip' ? 'incremental' : s;
      bases = { ...(seen.mergeBase ? { seenMergeBase: seen.mergeBase } : {}), ...(base ? { mergeBase: base.merge_base_commit.sha } : {}) };
    }
    // Someone who asks again wants the full panel now, not one reader.
    const oneReader = scope === 'incremental' && !!seen && !panelDue(seen) && !(await asksAgain());
    due.push({
      org: profile.org,
      repo,
      number: item.number,
      title: pull.title,
      head: pull.head.sha,
      base: pull.base.ref,
      reason,
      threads,
      scope,
      ...(scope === 'incremental' && seen ? { since: oneReader ? seen.head : (seen.owed?.since ?? seen.head) } : {}),
      ...(oneReader ? { oneReader } : {}),
      ...bases,
    });
  }
}
