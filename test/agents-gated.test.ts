import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const agent = (name: string) => read(`.claude/agents/${name}.md`);
const has = (text: string, ...parts: string[]) => {
  for (const p of parts) assert.ok(text.includes(p), `missing: ${p}`);
};

test('lenses read their own file first, sweep the since diff, skip a held point, and keep a docs rule at minor', () => {
  const l = agent('lens');
  has(l, 'never skip it for budget', 'sweep the since diff it names first', "a `held` memory bullet's", 'is at most `minor`');
});

test('the verifier shows each claim in a quote, splits questions between the author and the owner, and never keeps an unchecked platform claim', () => {
  const v = agent('verifier');
  has(v, 'needs an `evidence` line that shows it', 'rests on what you searched', 'each place you counted', 'never a line of the `.diff` file');
  has(v, '"askAuthor": true', 'is only for what the author cannot answer', 'is for every finding you keep', 'never keep it with "likely"', 'resolved, point stands', 'no caller yet', "at the lockfile's version tag", '`prLevel`');
});

test('the writer names both routes for a question and puts PR-level points in the review body', () => {
  const w = agent('writer');
  has(w, 'marked `askAuthor` is posted, as a question', 'marked `ownerDecision` is never posted', '`bodyPoints`', '`filesRead`', 'never as an inline comment');
  assert.ok(!w.includes('There is no review body'));
  has(read('prompts/question-format.md'), "Only what the PR's author cannot answer is asked here");
  has(read('prompts/lenses/pr-hygiene.md'), '"prLevel": true', 'read the description in `.pr-text.md` first');
  has(agent('reply-judge'), 'Answers a question Sous asked', 'only when every listed spot is');
});

test('the judges and the collector: a habit nit is not padding, and a dismissal by Sous or by a push is no signal', () => {
  has(agent('review-judge'), 'leaves the fix to the author is actionable', 'is not padding');
  has(agent('signal-collector'), 'pulls?state=all&sort=updated', 'updated_at', 'a `dismissed` event', 'dismiss_stale_reviews_on_push', 'collect since that `run`');
});

test('every agent with the shared tools paragraph is told to quote paths with parentheses', () => {
  for (const name of ['lens', 'verifier', 'writer', 'reply-judge', 'signal-collector']) has(agent(name), "'apps/web/app/(app)/page.tsx'");
});

test('review and run: head checks carry the session, an empty increment ends early, and nothing holds a PR back', () => {
  const review = read('.claude/commands/review.md');
  has(review, '--session ${CLAUDE_SESSION_ID}', 'never `run_in_background`', 'baseOnly: true', '`nothingNew`', 'On exit 4 the PR moved before any stage ran', 'A push never stops a review', '`tooLarge`', '--diff <the checkout', './bin/sous prepare <org> <repo> <n> <head> <base>', 'the `contextFile`, `tree`, `diffFile` and `sinceDiffFile`', '`ESCALATE`', './bin/sous no-findings <org> <repo> <n> <head>', 'never `cd` or glob');
  const run = read('.claude/commands/run.md');
  has(run, '${CLAUDE_SESSION_ID} --started <run start time>', 'Keep `parallel` PRs going', 'never wait for a group to finish', 'Nothing holds a PR back', '--started <run start time> --done <owner/repo#n>', 'never schedule another run', 'Never hand a PR to a `general-purpose`', 'never poll for their files');
  assert.ok(run.indexOf('./bin/sous unlock <org>') < run.indexOf('/learn-round <org> <run start time>'), 'the run lock is free before the learning round');
  has(read('.claude/commands/learn-round.md'), 'medianPaidTokensPerReview', './bin/sous learn-lock <org>', '--every 3', '--learn');
  for (const text of [review, run]) assert.doesNotMatch(text, /sous (gate|reask)\b/);
});

test('a draft is judged before it posts, for one rewrite and never a drop, and a second pass stays independent', () => {
  const review = read('.claude/commands/review.md');
  has(review, '<draftStem>.check.json', 'never judge the rewrite again', '`secondPass`', 'never tell it what the first pass found', '`prTextMissing`');
  has(agent('review-judge'), 'Draft check (before posting)', 'Never list a finding because it is small');
  has(agent('writer'), 'One comment explains one case', 'Never drop a finding', '`title`');
  has(agent('lens'), 'ends in `-b`', '"prTextQuote"', '"prTextAbsent"');
  has(agent('verifier'), 'A higher PR in the stack', 'a title or a resolved mark alone is not enough', 'Never leave out a place with the same fault', '**Until then:**');
  has(read('.claude/commands/learn-round.md'), './bin/sous misses <org>');
});

test('removed code, unopened files, questions instead of drops, checklists and the knowledge base are in the prompts', () => {
  has(read('prompts/lenses/correctness.md'), 'Removed lines, read as carefully', 'what triggers it, what happened before, what happens now');
  has(agent('verifier'), '**A question instead of a drop.**', 'nothing there rules the case out', 'Two of these a review at most');
  has(agent('lens'), "the context's checklists line", '`sous coverage`');
  for (const f of ['github-workflows', 'sql']) has(read(`prompts/checks/${f}.md`), 'Do not report:');
  has(read('prompts/lenses/unopened.md'), 'List every file you opened in `checked`');
  has(read('.claude/commands/review.md'), './bin/sous coverage <org> <repo> <n> <head>', '.lens-unopened.json', 'never code or PR text', 'never retry');
  has(read('.claude/commands/eval.md'), './bin/sous evalleft <org>', 'Never add cases to a `stale` run');
});
