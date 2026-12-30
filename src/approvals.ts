import { matchesGlob } from 'node:path';
import { get, getAll, send, type Gh } from './gh.ts';
import { hasMarker, marker } from './post.ts';
import { LOCK_MINUTES } from './state.ts';
import { reviewThreads } from './threads.ts';

/**
 * One person's latest check on one commit. `held` is a pass that an open question still holds; a check
 * that was cancelled, or ran with no news for LOCK_MINUTES, is no ballot at all.
 */
export interface Ballot {
  login: string;
  sha: string;
  state: 'pass' | 'held' | 'block' | 'running';
}

/** The repo's own rules for approval, read from `.github/sous.json` on the base branch. */
export interface Policy {
  approve: boolean;
  protected: string[];
}

export interface Tally {
  head: string;
  ballots: Ballot[];
  policy: Policy | null;
  changed: string[];
  /** Unresolved Sous threads on the PR, outdated ones included. */
  openThreads: number;
}

export type Outcome = { act: 'approve' | 'dismiss' | 'wait' | 'blocked'; why: string };

export const POLICY_PATH = '.github/sous.json';
/** Held for a question, or for the full panel's turn: the check's title, which is how a teammate's Sous reads it. */
export const HELD_TITLE = 'Held for a question';

/**
 * Combines every person's vote into the bot's one review state. Code only: no model text reaches it.
 * `dismiss` lifts the bot's blocks without approving; it needs everyone to have passed the latest commit, so a
 * pass never clears a teammate's block.
 */
export function decide(t: Tally): Outcome {
  const onHead = t.ballots.filter((b) => b.sha === t.head);
  if (onHead.some((b) => b.state === 'block')) return { act: 'blocked', why: 'a Sous review found a critical or high issue' };
  if (onHead.some((b) => b.state === 'running')) return { act: 'wait', why: 'a Sous review is still running' };
  if (!onHead.length) return { act: 'wait', why: 'no Sous review has finished on the latest commit' };
  const voted = new Set(onHead.map((b) => b.login.toLowerCase()));
  const behind = [...new Set(t.ballots.filter((b) => !voted.has(b.login.toLowerCase())).map((b) => b.login))];
  if (behind.length) return { act: 'wait', why: `${behind.join(', ')} reviewed an earlier commit and not the latest` };

  const no = (why: string): Outcome => ({ act: 'dismiss', why });
  if (!t.policy?.approve) return no(`${POLICY_PATH} on the base branch does not allow approvals`);
  if (onHead.some((b) => b.state === 'held')) return no('an open question, or a full review still to come, holds a pass');
  if (t.openThreads) return no(`${t.openThreads} Sous ${t.openThreads === 1 ? 'thread is' : 'threads are'} unresolved`);
  const globs = [POLICY_PATH, ...t.policy.protected];
  const hit = t.changed.find((p) => globs.some((g) => matchesGlob(p, g)));
  if (hit) return no(`a protected path changed: ${hit}`);
  return { act: 'approve', why: 'every Sous review passed the latest commit' };
}

interface CheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  started_at: string;
  external_id?: string | null;
  details_url?: string | null;
  output?: { title?: string | null };
}

/**
 * Each person's latest check on one commit, from this App only: anyone else could name a check "Sous (...)".
 * A check sits on a commit, which two PRs can share, so one whose link names another PR is no vote on this one.
 * A check with no such link (a running one from an older Sous) counts on every PR, which can only delay an approval.
 */
export function ballotsOf(runs: CheckRun[], n: number, now = Date.now()): Ballot[] {
  const latest = new Map<string, CheckRun>();
  for (const r of runs) {
    const login = /^Sous \((.+)\)$/.exec(r.name)?.[1];
    if (!login) continue;
    const pr = /\/pull\/(\d+)(?:#|$)/.exec(r.details_url ?? '')?.[1];
    if (pr && Number(pr) !== n) continue;
    const k = `${login.toLowerCase()} ${r.head_sha}`;
    if ((latest.get(k)?.id ?? -1) < r.id) latest.set(k, r);
  }
  return [...latest.values()].flatMap((r): Ballot[] => {
    const b = { login: /^Sous \((.+)\)$/.exec(r.name)![1]!, sha: r.head_sha };
    if (r.status !== 'completed') {
      // Every write stamps external_id, so a teammate's machine can tell a live review from a dead one.
      const news = Date.parse(r.external_id ?? '') || Date.parse(r.started_at);
      return now - news > LOCK_MINUTES * 60_000 ? [] : [{ ...b, state: 'running' }];
    }
    if (r.conclusion === 'failure') return [{ ...b, state: 'block' }];
    if (r.conclusion === 'success') return [{ ...b, state: 'pass' }];
    if (r.conclusion === 'neutral') return [{ ...b, state: r.output?.title === HELD_TITLE ? 'held' : 'pass' }];
    return [];
  });
}

/** The policy on the base branch. No file, or one that does not parse, means no approvals. */
export async function readPolicy(gh: Gh, repo: string, base: string): Promise<Policy | null> {
  let content: string;
  try {
    content = (await get<{ content: string }>(gh, `repos/${repo}/contents/${POLICY_PATH}?ref=${encodeURIComponent(base)}`)).content;
  } catch (e) {
    if (/HTTP 404|Not Found/i.test((e as Error).message)) return null;
    throw e;
  }
  try {
    const p = JSON.parse(Buffer.from(content, 'base64').toString('utf8')) as Partial<Policy>;
    return { approve: p.approve === true, protected: Array.isArray(p.protected) ? p.protected.filter((g): g is string => typeof g === 'string') : [] };
  } catch {
    return null;
  }
}

interface Review {
  id: number;
  user: { login: string } | null;
  state: string;
  commit_id: string;
  body: string | null;
}

/**
 * Reads every vote and sets the bot's review to match. `read` is the person's own token (the App cannot read
 * file contents); `bot` writes. Run after this person's own vote is on GitHub, so of two Sous finishing
 * together the later reader sees both votes.
 */
export async function settle(read: Gh, bot: { gh: Gh; login: string }, appId: number, repo: string, n: number, now = Date.now()): Promise<Outcome> {
  const pull = await get<{ state: string; head: { sha: string }; base: { ref: string } }>(read, `repos/${repo}/pulls/${n}`);
  if (pull.state !== 'open') return { act: 'wait', why: 'the PR is not open' };
  const head = pull.head.sha;
  const [commits, reviews, files, comments, threads, policy] = await Promise.all([
    getAll<{ sha: string }>(read, `repos/${repo}/pulls/${n}/commits?per_page=100`),
    getAll<Review>(read, `repos/${repo}/pulls/${n}/reviews?per_page=100`),
    getAll<{ filename: string; previous_filename?: string }>(read, `repos/${repo}/pulls/${n}/files?per_page=100`),
    getAll<{ id: number; body: string }>(read, `repos/${repo}/pulls/${n}/comments?per_page=100`),
    reviewThreads(read, repo, n),
    readPolicy(read, repo, pull.base.ref),
  ]);
  const mine = reviews.filter((r) => r.user?.login === bot.login);
  // A force push drops commits from the PR; a block posted on one still counts its voter in.
  const shas = new Set([...commits.map((c) => c.sha), ...mine.map((r) => r.commit_id), head]);
  // `filter=all`: by default GitHub returns only the newest check of a name, which may be the other PR's.
  const runs = (await Promise.all([...shas].map((sha) => get<{ check_runs: CheckRun[] }>(read, `repos/${repo}/commits/${sha}/check-runs?app_id=${appId}&filter=all&per_page=100`).then((r) => r.check_runs)))).flat();
  const sous = new Set(comments.filter((c) => hasMarker(c.body)).map((c) => c.id));
  const outcome = decide({
    head,
    ballots: ballotsOf(runs, n, now),
    policy,
    changed: files.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]),
    openThreads: threads.filter((t) => !t.isResolved && t.firstCommentId !== undefined && sous.has(t.firstCommentId)).length,
  });

  const dismiss = (r: Review, message: string) => send(bot.gh, 'PUT', `repos/${repo}/pulls/${n}/reviews/${r.id}/dismissals`, { message, event: 'DISMISS' });
  const approvals = mine.filter((r) => r.state === 'APPROVED');
  if (outcome.act === 'approve' || outcome.act === 'dismiss') {
    // Two blocks from the bot stand separately, so each is dismissed. Only Sous's own: its marker is in the body or a comment.
    for (const r of mine.filter((x) => x.state === 'CHANGES_REQUESTED')) {
      if (!hasMarker(r.body) && !(await getAll<{ body: string }>(read, `repos/${repo}/pulls/${n}/reviews/${r.id}/comments?per_page=100`)).some((c) => hasMarker(c.body))) continue;
      await dismiss(r, 'Every Sous review passed the latest commit.');
    }
  }
  if (outcome.act === 'approve') {
    // Of two Sous that both see every pass, the second finds the first one's approval and stops.
    if (!approvals.some((r) => r.commit_id === head)) await approve(bot.gh, repo, n, head);
  } else for (const r of approvals) await dismiss(r, `Sous no longer approves: ${outcome.why}.`);
  return outcome;
}

/** The only APPROVE Sous sends. Reached only through `decide`; `postReview` refuses APPROVE from any draft. */
function approve(gh: Gh, repo: string, n: number, head: string): Promise<unknown> {
  return send(gh, 'POST', `repos/${repo}/pulls/${n}/reviews`, {
    commit_id: head,
    event: 'APPROVE',
    body: `Every Sous review passed this commit, and it meets the rules in \`${POLICY_PATH}\`.\n\n${marker(head)}`,
  });
}
