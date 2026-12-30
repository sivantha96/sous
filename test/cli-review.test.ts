import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli } from './cli-harness.ts';

const HEAD = 'a'.repeat(40);

test('decisions reads the lens files beside the verified file, and with --diff lists a kept anchor outside the diff', () => {
  const c = cli();
  const dir = join(c.home, 'drafts');
  mkdirSync(dir);
  const at = (name: string) => join(dir, name);
  const verified = at('r-1-abc.verified.json');
  const kept = (line: number) => ({ kept: [{ id: 'a-1', path: 'b.ts', line, counterEvidence: [{ path: 'b.ts' }], verified: 'Read lib/c.ts:9.' }], dropped: [{ id: 'b-1' }] });
  writeFileSync(verified, JSON.stringify(kept(11)));
  assert.match(c.run(['decisions', verified]).err, /no lens files next to/);
  writeFileSync(at('r-1-abc.lens-a.json'), JSON.stringify({ lens: 'a', candidates: [{ id: 'a-1' }] }));
  writeFileSync(at('r-1-abc.lens-b.json'), JSON.stringify({ lens: 'b', candidates: [{ id: 'b-1' }] }));
  // Another head's lens file is never read.
  writeFileSync(at('r-1-def.lens-a.json'), JSON.stringify({ lens: 'a', candidates: [{ id: 'other-1' }] }));
  const plain = c.run(['decisions', verified]);
  assert.equal(plain.code, 0, plain.err);
  assert.deepEqual([plain.json().candidates, plain.json().missing, plain.json().outsideDiff, plain.json().unshown], [2, [], undefined, ['a-1 lib/c.ts:9']]);
  const diff = at('r-1-abc.diff');
  writeFileSync(diff, 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-x\n+y\n');
  const outside = c.run(['decisions', verified, '--diff', diff]);
  assert.equal(outside.code, 1);
  assert.deepEqual([outside.json().outsideDiff, outside.json().missing], [['a-1 b.ts:11'], ['a-1']]);
  writeFileSync(diff, 'diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -10,1 +10,2 @@\n kept\n+added\n');
  const inside = c.run(['decisions', verified, '--diff', diff]);
  assert.deepEqual([inside.code, inside.json().outsideDiff], [0, []]);
});

test('post refuses a review whose verifier kept a major until the adversarial round has a file for that head', () => {
  const c = cli();
  const dir = join(c.home, 'drafts');
  mkdirSync(dir);
  const draft = join(dir, 'r-1-aaaaaaaaaaaa.draft.json');
  writeFileSync(draft, JSON.stringify({ org: 'o', repo: 'o/r', number: 1, head: HEAD, findings: [] }));
  const verified = join(dir, 'r-1-aaaaaaaaaaaa.verified.json');
  writeFileSync(verified, JSON.stringify({ kept: [{ id: 'a-1', severity: 'major' }], dropped: [] }));
  const refused = c.run(['post', draft]);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /the adversarial round \(review\.md step 5a\) has not run for this head/);
  assert.deepEqual(c.events().map((e) => [e.type, e.pr]), [['lint-refused', 'o/r#1']]);
  assert.deepEqual(refused.calls, [], 'refused before any call to GitHub');
  writeFileSync(join(dir, 'r-1-aaaaaaaaaaaa.lens-breaker2.json'), JSON.stringify({ lens: 'breaker2', candidates: [] }));
  assert.doesNotMatch(c.run(['post', draft]).err, /adversarial round/);
  // A risk of 40 or more needs the round too, whatever the verifier kept.
  const risky = cli();
  mkdirSync(join(risky.home, 'drafts'));
  const d3 = join(risky.home, 'drafts', 'r-1-aaaaaaaaaaaa.draft.json');
  writeFileSync(d3, JSON.stringify({ org: 'o', repo: 'o/r', number: 1, head: HEAD, findings: [] }));
  writeFileSync(join(risky.home, 'drafts', 'r-1-aaaaaaaaaaaa.verified.json'), JSON.stringify({ kept: [], dropped: [] }));
  writeFileSync(join(risky.home, 'drafts', 'r-1-aaaaaaaaaaaa.plan.json'), JSON.stringify({ risk: 40 }));
  assert.match(risky.run(['post', d3]).err, /the plan's risk is 40 and the adversarial round/);
  // No major kept: nothing to wait for.
  const minor = cli();
  mkdirSync(join(minor.home, 'drafts'));
  const d2 = join(minor.home, 'drafts', 'r-1-aaaaaaaaaaaa.draft.json');
  writeFileSync(d2, JSON.stringify({ org: 'o', repo: 'o/r', number: 1, head: HEAD, findings: [] }));
  writeFileSync(join(minor.home, 'drafts', 'r-1-aaaaaaaaaaaa.verified.json'), JSON.stringify({ kept: [{ id: 'a-1', severity: 'minor' }], dropped: [] }));
  assert.doesNotMatch(minor.run(['post', d2]).err, /adversarial round/);
});

test('owners counts your own team as asked once you reviewed, since GitHub drops the team request then', () => {
  const c = cli();
  const clone = join(c.home, 'cache', 'o', 'r');
  mkdirSync(join(clone, '.github'), { recursive: true });
  const git = (...a: string[]) => spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: clone, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(clone, '.github', 'CODEOWNERS'), '/lib/ @o/platform\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const routes = (state: string) => ({
    user: { login: 'me' },
    'user/teams': [{ slug: 'platform', organization: { login: 'O' } }, { slug: 'elsewhere', organization: { login: 'other' } }],
    'repos/o/r/pulls/1/files': [{ filename: 'lib/x.ts' }],
    'repos/o/r/pulls/1/requested_reviewers': { users: [], teams: [] },
    'repos/o/r/pulls/1/reviews': [{ user: { login: 'me' }, state }],
  });
  assert.deepEqual(c.run(['owners', 'o', 'o/r', '1', 'main'], routes('COMMENTED')).json(), { codeowners: '.github/CODEOWNERS', unowned: [] });
  assert.deepEqual(c.run(['owners', 'o', 'o/r', '1', 'main'], routes('PENDING')).json().unowned, [{ path: 'lib/x.ts', owners: ['@o/platform'] }]);
});

test("grep adds the org's code search hits, leaves out the repo under review, and reports a failed search as an error", () => {
  const c = cli();
  const r = c.run(['grep', 'o', 'o/r', 'useThing'], { search: [{ repository: { nameWithOwner: 'o/other' }, path: 'src/b.ts' }, { repository: { nameWithOwner: 'o/other' }, path: 'src/a.ts' }, { repository: { nameWithOwner: 'o/R' }, path: 'src/own.ts' }] });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), [{ repo: 'o/other', matches: ['src/a.ts', 'src/b.ts'], source: 'search' }]);
  assert.deepEqual(r.calls.at(-1), ['search', 'code', 'useThing', '--owner', 'o', '--json', 'repository,path', '--limit', '50']);
  const failed = c.run(['grep', 'o', 'o/r', 'useThing'], {}).json();
  assert.deepEqual([failed.length, failed[0].repo, failed[0].source, /^useThing: /.test(failed[0].error)], [1, 'o/*', 'search', true]);
});

test('prtext --out writes the pr-text file itself, only inside the org drafts folder', () => {
  const c = cli();
  const routes = {
    'repos/o/r/pulls/1': { title: 'Add a thing', body: 'Why.<!-- hidden -->', labels: [{ name: 'bug' }] },
    'repos/o/r/issues/1/comments': [{ user: { login: 'a' }, body: 'looks fine', created_at: '2026-01-01T00:00:00Z' }],
    'repos/o/r/pulls/1/reviews': [],
    'repos/o/r/pulls/1/comments': [],
  };
  const printed = c.run(['prtext', 'o', 'o/r', '1'], routes).out;
  const file = join(c.orgDir, 'drafts', 'r-1-abc.pr-text.md');
  const r = c.run(['prtext', 'o', 'o/r', '1', '--out', file], routes);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(file, 'utf8'), printed);
  assert.deepEqual(r.json(), { file, lines: printed.trimEnd().split('\n').length, hiddenRemoved: 1 });
  const outside = c.run(['prtext', 'o', 'o/r', '1', '--out', join(c.home, 'x.md')], routes);
  assert.equal(outside.code, 1);
  assert.match(outside.err, /--out must be a file in/);
});

test('no-findings stands in for the verifier only when every lens finished with nothing and no earlier finding is open', () => {
  const c = cli();
  const dir = join(c.orgDir, 'drafts');
  mkdirSync(dir);
  const put = (name: string, v: unknown) => writeFileSync(join(dir, `r-1-aaaaaaaaaaaa.${name}.json`), JSON.stringify(v));
  const run = (routes = {}) => c.run(['no-findings', 'o', 'o/r', '1', HEAD], routes);
  assert.match(run().err, /no plan at/);
  put('plan', { risk: 5, light: true, lenses: ['light'], fullLenses: ['correctness', 'pr-hygiene'] });
  assert.match(run().err, /light wrote no readable file/);
  put('lens-light', { lens: 'light', candidates: [{ id: 'light-1' }] });
  assert.match(run().err, /light raised 1/);
  put('lens-light', { lens: 'light', candidates: [], escalate: 'changes a shared helper' });
  assert.match(run().err, /correctness wrote no readable file; pr-hygiene wrote no readable file/);
  assert.match(c.run(['candidates', join(dir, 'r-1-aaaaaaaaaaaa.lens-light.json')]).out, /light ESCALATE: changes a shared helper/);
  put('lens-light', { lens: 'light', candidates: [] });
  const ok = run();
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(JSON.parse(readFileSync(ok.json().verified, 'utf8')), { kept: [], dropped: [], noCandidates: ['light'] });
  put('plan', { risk: 40, lenses: ['light'] });
  assert.match(run().err, /needs the adversarial round/);
  put('plan', { risk: 5, lenses: ['light'] });
  writeFileSync(join(c.orgDir, 'state.json'), JSON.stringify({ prs: { 'o/r#1': { head: HEAD, commentIds: [7] } } }));
  const thread = (isResolved: boolean) => ({ graphql: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'T', isResolved, isOutdated: false, comments: { nodes: [{ databaseId: 7 }] } }] } } } } } });
  assert.match(run(thread(false)).err, /1 earlier Sous finding\(s\) still open/);
  assert.equal(run(thread(true)).code, 0);
});

test('due stops taking PRs 40 minutes into a run, and never takes one the run already had', () => {
  const c = cli();
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'], maxReviewsPerRun: 1 }));
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const late = c.run(['due', '--org', 'o', '--lock', 's1', '--started', ago(41)], {});
  assert.deepEqual([late.code, late.json().take, late.calls.length], [0, [], 0]);
  assert.match(late.json().stop, /^41 minutes into the run/);
  const pull = (n: number) => ({ [`repos/o/r/pulls/${n}`]: { number: n, title: 't', draft: false, user: { login: 'me', type: 'User' }, head: { sha: HEAD, ref: `b${n}` }, base: { ref: n === 2 ? 'b3' : 'main' } }, [`repos/o/r/pulls/${n}/files`]: [{ filename: 'a.ts', patch: '+x' }], [`repos/o/r/pulls/${n}/reviews`]: [], [`repos/o/r/pulls/${n}/comments`]: [] });
  const routes = { user: { login: 'me' }, 'search/issues': [1, 2, 3].map((number) => ({ number, repository_url: 'https://api.github.com/repos/o/r' })), ...pull(1), ...pull(2), ...pull(3) };
  const next = c.run(['due', '--org', 'o', '--started', ago(10), '--done', 'O/r#1'], routes);
  assert.equal(next.code, 0, next.err);
  assert.deepEqual(next.json().take.map((d: { number: number }) => d.number), [3, 2], 'the whole queue, the stack from the bottom');
  assert.deepEqual([next.json().parallel, next.json().orgs[0].due], [1, 3]);
  assert.equal(c.run(['due', '--started', 'soon'], routes).code, 1);
});

test('a command\'s output reaches a pipe whole, however long it is', () => {
  const c = cli();
  const lens = join(c.home, 'big.json');
  writeFileSync(lens, JSON.stringify({ lens: 'a', candidates: Array.from({ length: 4000 }, (_, i) => ({ id: `a-${i}`, severity: 'minor', path: 'src/some/long/path.ts', line: i, claim: 'x'.repeat(100) })) }));
  // Through a slow reader, as another process reads it: the pipe holds 64 KB.
  const r = spawnSync('sh', ['-c', `"${process.execPath}" "${new URL('../bin/sous', import.meta.url).pathname}" candidates "${lens}" | (sleep 1; cat)`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, SOUS_HOME: c.home } });
  assert.equal(r.stdout.trimEnd().split('\n').length, 4000);
});

test('memory --paths matches only the files a capped review reads', () => {
  const c = cli();
  mkdirSync(join(c.orgDir, 'rules'));
  writeFileSync(join(c.orgDir, 'rules', 'seed.md'), '- [scope: src/**] Read rule.\n- [scope: docs/**] Capped rule.\n');
  const paths = join(c.home, 'reviewed.json');
  writeFileSync(paths, JSON.stringify(['src/a.ts']));
  const routes = { 'repos/o/r/pulls/1/files': [{ filename: 'src/a.ts', patch: '+x' }, { filename: 'docs/b.md', patch: '+y' }] };
  const at = (...more: string[]) => c.run(['memory', 'o', 'o/r', '1', ...more], routes).json().map((h: { at: string }) => h.at);
  assert.deepEqual(at(), ['rules/seed.md:1', 'rules/seed.md:2']);
  assert.deepEqual(at('--paths', paths), ['rules/seed.md:1']);
});

test('decisions checks a quote of the description against the title and description, never the comments below them', () => {
  const c = cli();
  const stem = join(c.home, 'r-1-abc');
  writeFileSync(`${stem}.lens-a.json`, JSON.stringify({ lens: 'a', candidates: ['a-1', 'a-2', 'a-3', 'a-4'].map((id) => ({ id })) }));
  const kept = (id: string, more: object) => ({ id, path: 'b.ts', line: 1, counterEvidence: [{ path: 'b.ts' }], ...more });
  writeFileSync(`${stem}.verified.json`, JSON.stringify({ kept: [kept('a-1', { prTextQuote: 'Adds a  retry' }), kept('a-2', { prTextQuote: 'said below' }), kept('a-3', { prTextAbsent: 'Evidence' }), kept('a-4', { prTextAbsent: 'retry' })], dropped: [] }));
  const missing = () => c.run(['decisions', `${stem}.verified.json`]);
  assert.deepEqual(missing().json().prTextMissing, ['a-1', 'a-2', 'a-3', 'a-4'], 'with no PR text nothing is proven');
  writeFileSync(`${stem}.pr-text.md`, '# T\n\nThis adds a\nretry.\n\n## Conversation\n\nsaid below\n');
  const r = missing();
  assert.deepEqual([r.code, r.json().prTextMissing], [1, ['a-2', 'a-4']]);
  // In an eval the verified file is in the run folder, and the PR text stays in the org's drafts.
  const runDir = join(c.orgDir, 'replay', 'runs', 'x-r1');
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(c.orgDir, 'drafts'));
  for (const f of ['lens-a.json', 'verified.json']) writeFileSync(join(runDir, `r-1-abc.${f}`), readFileSync(`${stem}.${f}`));
  writeFileSync(join(c.orgDir, 'drafts', 'r-1-abc.pr-text.md'), readFileSync(`${stem}.pr-text.md`));
  assert.deepEqual(c.run(['decisions', join(runDir, 'r-1-abc.verified.json')]).json().prTextMissing, ['a-2', 'a-4']);
});

test('post refuses a draft with findings until the judge has read it', () => {
  const c = cli();
  const stem = join(c.home, 'r-1-aaaaaaaaaaaa');
  writeFileSync(`${stem}.draft.json`, JSON.stringify({ org: 'o', repo: 'o/r', number: 1, head: HEAD, findings: [{ severity: 'nit', path: 'a.ts', line: 1, body: 'x' }] }));
  writeFileSync(`${stem}.verified.json`, JSON.stringify({ kept: [{ id: 'a-1', severity: 'nit' }], dropped: [] }));
  const refused = c.run(['post', `${stem}.draft.json`]);
  assert.deepEqual([refused.code, refused.calls], [2, []]);
  assert.match(refused.err, /no draft check/);
  writeFileSync(`${stem}.check.json`, JSON.stringify({ rewrite: [] }));
  assert.doesNotMatch(c.run(['post', `${stem}.draft.json`]).err, /no draft check/);
});
