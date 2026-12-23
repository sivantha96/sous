import type { Profile } from './config.ts';
import { get, getAll, type Gh } from './gh.ts';

/** What GitHub shows about CodeRabbit on one head commit. */
export interface CodeRabbitSignal {
  /** The "CodeRabbit" check run on the head commit, or null when it has none yet. */
  check: { status: 'queued' | 'in_progress' | 'completed'; conclusion: string | null } | null;
  /** CodeRabbit posted its "rate limited" comment. */
  rateLimited: boolean;
}

export type GateResult =
  | { action: 'review'; note?: string }
  | { action: 'wait'; recheckSeconds: number }
  | { action: 'defer'; reason: string };

export const POLL_SECONDS = 180;
/** How long one run keeps polling a PR before leaving it to the next run. */
export const MAX_WAIT_IN_RUN_SECONDS = 15 * 60;
/** How long after a push Sous waits for CodeRabbit to start at all. */
export const START_GRACE_SECONDS = 30 * 60;
/** A head pushed this recently is likely to move again: wait for it to settle, with or without CodeRabbit. */
export const QUIET_SECONDS = 15 * 60;
/** A bot's comment on this head that the author has not answered yet: the fix is probably on its way. */
export const ANSWER_SECONDS = 30 * 60;

export function gate(input: {
  enabled: boolean;
  signal: CodeRabbitSignal;
  pushedAt: Date;
  runStartedAt: Date;
  now: Date;
  /** When a bot last commented on this head with no answer from the author. */
  unansweredAt?: Date | null;
}): GateResult {
  const { check, rateLimited } = input.signal;
  const waitedInRun = (input.now.getTime() - input.runStartedAt.getTime()) / 1000;
  const wait = (reason: string): GateResult =>
    waitedInRun + POLL_SECONDS > MAX_WAIT_IN_RUN_SECONDS
      ? { action: 'defer', reason }
      : { action: 'wait', recheckSeconds: POLL_SECONDS };
  const sincePush = (input.now.getTime() - input.pushedAt.getTime()) / 1000;
  // A review of a head the author is still pushing to is thrown away at the next head check.
  if (sincePush < QUIET_SECONDS) return wait('the author pushed under 15 minutes ago');
  if (input.unansweredAt && (input.now.getTime() - input.unansweredAt.getTime()) / 1000 < ANSWER_SECONDS) return wait('a bot commented on this head and the author has not answered yet');
  if (!input.enabled) return { action: 'review' };

  if (check && check.status !== 'completed') return wait('CodeRabbit is still reviewing');
  if (check) {
    if (check.conclusion === 'success') return { action: 'review' };
    // CodeRabbit completes as neutral when it is rate limited, paused or skips the PR.
    return { action: 'review', note: rateLimited ? 'CodeRabbit was rate limited on this commit' : `CodeRabbit finished as ${check.conclusion ?? 'unknown'} without a review` };
  }
  if (rateLimited) return { action: 'review', note: 'CodeRabbit was rate limited on this commit' };
  if (sincePush < START_GRACE_SECONDS) return wait('CodeRabbit has not started yet');
  return { action: 'review', note: 'CodeRabbit did not run on this commit' };
}

interface CheckRuns {
  check_runs: { name: string; status: 'queued' | 'in_progress' | 'completed'; conclusion: string | null; started_at: string }[];
}
interface IssueComment {
  user: { login: string } | null;
  body: string;
  created_at: string;
}

/** Reads CodeRabbit's check run and its rate-limit comment for one head commit. */
export async function readCodeRabbit(gh: Gh, profile: Profile, repo: string, n: number, head: string, pushedAt: Date): Promise<CodeRabbitSignal> {
  const cr = profile.coderabbit;
  if (!cr) return { check: null, rateLimited: false };
  const runs = await get<CheckRuns>(gh, `repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(cr.checkName)}`);
  const latest = runs.check_runs.sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
  const comments = await get<IssueComment[]>(gh, `repos/${repo}/issues/${n}/comments?per_page=100&since=${pushedAt.toISOString()}`);
  const rateLimited = comments.some((c) => c.user?.login === cr.login && /rate limited by coderabbit/i.test(c.body));
  return { check: latest ? { status: latest.status, conclusion: latest.conclusion } : null, rateLimited };
}

export interface InlineComment {
  id: number;
  in_reply_to_id?: number;
  original_commit_id?: string;
  created_at?: string;
  user: { login: string; type?: string } | null;
}

/** The newest inline comment a bot started on this head that the PR's author has not replied to, or null. */
export function unansweredBotComment(comments: InlineComment[], head: string, author: string): Date | null {
  const answered = new Set(comments.filter((c) => c.in_reply_to_id && c.user?.login === author).map((c) => c.in_reply_to_id));
  const open = comments.filter((c) => !c.in_reply_to_id && c.user?.type === 'Bot' && c.original_commit_id === head && c.created_at && !answered.has(c.id)).map((c) => c.created_at!);
  return open.length ? new Date(open.sort().at(-1)!) : null;
}

/**
 * Polls CodeRabbit until the PR can be reviewed, following the PR's head: after a push during the wait,
 * the gate and the review are for the new head, never the one the run started with.
 */
export async function pollGate(gh: Gh, profile: Profile, repo: string, n: number, head: string, runStartedAt: Date, opts: { sleep: (seconds: number) => Promise<unknown>; budgetMs: number }): Promise<GateResult & { head: string }> {
  const pushedAtOf = async (sha: string) => new Date((await get<{ commit: { committer: { date: string } } }>(gh, `repos/${repo}/commits/${sha}`)).commit.committer.date);
  let pushedAt = await pushedAtOf(head);
  const started = Date.now();
  for (;;) {
    const pull = await get<{ head: { sha: string }; user?: { login: string } | null }>(gh, `repos/${repo}/pulls/${n}`);
    const now = pull.head.sha;
    if (now !== head) {
      head = now;
      pushedAt = await pushedAtOf(head);
    }
    const signal = await readCodeRabbit(gh, profile, repo, n, head, pushedAt);
    const unansweredAt = unansweredBotComment(await getAll<InlineComment>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`), head, pull.user?.login ?? '');
    const result = gate({ enabled: profile.coderabbit !== null, signal, pushedAt, runStartedAt, now: new Date(), unansweredAt });
    if (result.action !== 'wait' || Date.now() - started + POLL_SECONDS * 1000 > opts.budgetMs) return { ...result, head };
    await opts.sleep(result.recheckSeconds);
  }
}
