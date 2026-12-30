import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { botFor, type Bot } from './app.ts';
import { HELD_TITLE, settle } from './approvals.ts';
import { isPaused, loadConfig, type Profile } from './config.ts';
import { getAll, ghFor, send, type Gh } from './gh.ts';
import { orgDir, readJson, writeJson } from './home.ts';
import { namesPr, openQuestions } from './post.ts';
import { keyIn, loadState, LOCK_MINUTES, logEvent, prKey, prLockHolder } from './state.ts';

/** This person's check on one PR. The check is also their vote, so a teammate's Sous has a check of its own. */
interface CheckRecord {
  id: number;
  repo: string;
  number: number;
  head: string;
  at: string;
  done?: boolean;
  comments?: number;
  /** Found a blocker a teammate's Sous had posted. This person's own blocks are read from the PR, so a dismissed one stops counting. */
  teammateBlock?: boolean;
  /** An open question names the PR, or the full panel has not read its last push: this pass does not let the bot approve. */
  held?: boolean;
}

export interface Vote {
  /** Comments this review posted. */
  comments: number;
  /** Whether it found a critical or high issue, even one a teammate's Sous had already posted. */
  severe: boolean;
  /** Whether one of those was a teammate's comment, so no review of this person's holds it. */
  teammateBlock?: boolean;
  reviewId?: number;
}

/** Where a check links. `ballotsOf` reads the PR number from it, so every check has one from its start. */
const prUrl = (repo: string, n: number): string => `https://github.com/${repo}/pull/${n}`;

export const checkName = (profile: Profile): string => `Sous (${profile.ghAccount})`;

/** Reviews in draft mode or a paused org are for your eyes only, so nothing about them shows on the PR. */
export const postsAsBot = (profile: Profile): boolean => !!profile.app && profile.postingMode === 'post' && !isPaused(loadConfig(), profile.org);

const dir = (org: string): string => join(orgDir(org), 'checks');
const recordPath = (org: string, repo: string, n: number): string => join(dir(org), `${prKey(repo, n).toLowerCase().replace(/[^\w.-]+/g, '-')}.json`);
const read = (org: string, repo: string, n: number): CheckRecord | null => readJson<CheckRecord | null>(recordPath(org, repo, n), null);
const write = (org: string, r: Omit<CheckRecord, 'at'>): void => writeJson(recordPath(org, r.repo, r.number), { ...r, at: new Date().toISOString() });

/** A check only reports on a review: when one fails, the review goes on and the learning round sees why. */
async function quietly(profile: Profile, repo: string, n: number, fn: (bot: Gh) => Promise<void>, vote = false): Promise<void> {
  if (!profile.app) return;
  try {
    if (!postsAsBot(profile)) return;
    const bot = (await botFor(profile, repo))!;
    await fn(bot.gh);
    if (vote) await tally(profile, bot, repo, n);
  } catch (e) {
    logEvent(profile.org, 'check-failed', { pr: prKey(repo, n), error: (e as Error).message.slice(0, 300) });
  }
}

/** This person's vote is on GitHub: now read everyone's and set the bot's review to match. */
async function tally(profile: Profile, bot: Bot, repo: string, n: number): Promise<void> {
  const outcome = await settle(await ghFor(profile.ghAccount), bot, profile.app!.id, repo, n);
  logEvent(profile.org, 'tally', { pr: prKey(repo, n), ...outcome });
}

// external_id carries the time of every write, so a teammate's Sous can tell a live review from a dead one.
const running = (title: string) => ({ status: 'in_progress', external_id: new Date().toISOString(), output: { title, summary: 'Sous is reviewing this commit.' } });
const completed = (conclusion: string, title: string, summary: string) => ({ status: 'completed', conclusion, external_id: new Date().toISOString(), output: { title, summary } });
const update = (bot: Gh, r: CheckRecord, body: object): Promise<unknown> => send(bot, 'PATCH', `repos/${r.repo}/check-runs/${r.id}`, body);
const cancelled = completed('cancelled', 'Review did not finish', 'Sous reviews this commit again on its next run.');

/** What the check says once a review is done. Fixed words only: no model text reaches it. */
export function verdict(comments: number, blocked: boolean, held: false | 'question' | 'panel' = false): ReturnType<typeof completed> {
  const count = `${comments} ${comments === 1 ? 'comment' : 'comments'}`;
  if (blocked) return completed('failure', 'Changes requested', `A critical or high finding is open. This review posted ${count}.`);
  // Teammates' machines read the hold from the title, older ones too, so both holds carry the same one.
  if (held === 'panel') return completed('neutral', HELD_TITLE, `One reader read the latest push. The full review of it follows within about 3 hours. This review posted ${count}.`);
  if (held) return completed('neutral', HELD_TITLE, `An open question holds a finding on this PR. This review posted ${count}.`);
  if (comments) return completed('neutral', count, 'Nothing here blocks the merge.');
  return completed('success', 'No new findings', 'Sous read this commit and has nothing to add.');
}

/** Shows the review as in progress on the head it reads. */
export const startCheck = (profile: Profile, repo: string, n: number, head: string): Promise<void> =>
  quietly(profile, repo, n, async (bot) => {
    const old = read(profile.org, repo, n);
    if (old && !old.done && old.head === head) {
      await update(bot, old, running('Reading the change'));
      return write(profile.org, old);
    }
    if (old && !old.done) await update(bot, old, cancelled);
    const { id } = await send<{ id: number }>(bot, 'POST', `repos/${repo}/check-runs`, { name: checkName(profile), head_sha: head, details_url: prUrl(repo, n), ...running('Reading the change') });
    write(profile.org, { id, repo, number: n, head });
  }, true);

const STAGES: [RegExp, string][] = [
  [/verif|decision/i, 'Checking the findings'],
  [/writ|post|mark/i, 'Writing the review'],
  [/breaker|adversarial/i, 'Trying to break the change'],
];

/** Moves the check to the stage a head check names. The stage is an agent's own word, so it only picks a fixed title. */
export const stageCheck = (profile: Profile, repo: string, n: number, stage: string): Promise<void> => {
  const r = read(profile.org, repo, n);
  if (!r || r.done) return Promise.resolve();
  return quietly(profile, repo, n, async (bot) => {
    await update(bot, r, running(STAGES.find(([re]) => re.test(stage))?.[1] ?? 'Reading the change'));
    write(profile.org, r);
  });
};

/** Whether a request-changes review of this person's Sous still stands on the PR. */
async function standing(gh: Gh, repo: string, n: number, own: number[]): Promise<boolean> {
  const reviews = await getAll<{ id: number; state: string }>(gh, `repos/${repo}/pulls/${n}/reviews?per_page=100`);
  return reviews.some((r) => own.includes(r.id) && r.state === 'CHANGES_REQUESTED');
}

/** What keeps this pass from approving: an open question in this person's questions.md that names the PR, or a push the full panel has not read. */
function held(org: string, repo: string, n: number): false | 'question' | 'panel' {
  const file = join(orgDir(org), 'questions.md');
  if (existsSync(file) && openQuestions(readFileSync(file, 'utf8')).some((q) => namesPr(repo, n).test(q.where))) return 'question';
  const state = loadState(org);
  return state.prs[keyIn(state, prKey(repo, n))]?.owed ? 'panel' : false;
}

/** Ends the check with this person's vote. `own` is every review their Sous posted on the PR: an old block that still stands counts. */
export const finishCheck = (profile: Profile, repo: string, n: number, head: string, own: number[], vote: Vote): Promise<void> =>
  quietly(profile, repo, n, async (bot) => {
    const old = read(profile.org, repo, n);
    const hold = held(profile.org, repo, n);
    const body = {
      ...verdict(vote.comments, vote.severe || (await standing(bot, repo, n, own)), hold),
      details_url: `${prUrl(repo, n)}${vote.reviewId ? `#pullrequestreview-${vote.reviewId}` : ''}`,
    };
    let id: number;
    if (old && old.head === head) {
      id = old.id;
      await update(bot, old, body);
    } else id = (await send<{ id: number }>(bot, 'POST', `repos/${repo}/check-runs`, { name: checkName(profile), head_sha: head, ...body })).id;
    write(profile.org, { id, repo, number: n, head, done: true, comments: vote.comments, teammateBlock: vote.teammateBlock, held: !!hold });
  }, true);

/** After a block is dismissed: the same vote, without it. */
export const refreshCheck = (profile: Profile, repo: string, n: number, own: number[]): Promise<void> => {
  const r = read(profile.org, repo, n);
  if (!r?.done) return Promise.resolve();
  return quietly(profile, repo, n, async (bot) => {
    await update(bot, r, verdict(r.comments ?? 0, !!r.teammateBlock || (await standing(bot, repo, n, own)), held(profile.org, repo, n)));
  }, true);
};

/** Ends a check whose review stopped before it voted. */
export const cancelCheck = (profile: Profile, repo: string, n: number): Promise<void> => {
  const r = read(profile.org, repo, n);
  if (!r || r.done) return Promise.resolve();
  return quietly(profile, repo, n, async (bot) => {
    await update(bot, r, cancelled);
    write(profile.org, { ...r, done: true });
  });
};

/** Cancels the checks of sessions that died: no news for LOCK_MINUTES, and nobody holds the PR. */
export async function sweepChecks(profile: Profile, now = Date.now()): Promise<void> {
  if (!profile.app || !existsSync(dir(profile.org))) return;
  for (const f of readdirSync(dir(profile.org)).filter((x) => x.endsWith('.json'))) {
    const r = readJson<CheckRecord | null>(join(dir(profile.org), f), null);
    if (r && !r.done && now - Date.parse(r.at) > LOCK_MINUTES * 60_000 && !prLockHolder(profile.org, prKey(r.repo, r.number))) await cancelCheck(profile, r.repo, r.number);
  }
}
