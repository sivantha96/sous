import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { codeLinks, hasTestingNotes, MAX_FILES, plan, noneSections } from '../src/plan.ts';

const f = (filename: string, additions = 10, deletions = 0) => ({ filename, additions, deletions });

test('a small low-risk PR names the core lenses as its full set', () => {
  const p = plan([f('src/utils/format.ts', 5), f('src/utils/format.test.ts', 5)], { stacked: false, orgRules: false });
  assert.ok(p.risk < 15);
  assert.deepEqual(p.fullLenses!.sort(), ['correctness', 'docs-and-decisions', 'pr-hygiene', 'tests-and-guards']);
  assert.equal(p.missedPass, false);
});

test('paths match on whole segments, not substrings', () => {
  const p = plan([f('src/tokenizer/threads.ts', 5), f('src/tokenizer/threads.test.ts')], { stacked: false, orgRules: false });
  assert.ok(!p.drivers.includes('auth, tenancy or money'));
});

test('migrations and money raise risk, add lenses and the missed pass', () => {
  const p = plan([f('services/api/src/db/migrations/0003.sql', 40), f('services/api/src/payments/charge.ts', 300)], { stacked: true, orgRules: true });
  assert.ok(p.risk >= 40, String(p.risk));
  for (const l of ['specs-and-safety', 'security', 'stack-consistency', 'org-rules']) assert.ok(p.lenses.includes(l), l);
  assert.equal(p.missedPass, true);
  assert.equal(p.order[0], 'services/api/src/payments/charge.ts');
});

test('code links are found with their lines', () => {
  const l = codeLinks('see https://github.com/o/r/blob/abc123/src/a.ts#L10-L20 and https://github.com/o/r/blob/main/README.md');
  assert.deepEqual(l[0], { owner: 'o', repo: 'r', ref: 'abc123', path: 'src/a.ts', lines: [10, 20] });
  assert.equal(l[1]!.path, 'README.md');
});

test('code comes before its tests in review order', () => {
  const p = plan([f('infra/packages/components/src/components.test.ts', 10), f('infra/packages/registry/src/hostnames.ts', 37)], { stacked: false, orgRules: false });
  assert.equal(p.order[0], 'infra/packages/registry/src/hostnames.ts');
});

test('past the core tier the breaker lens runs; testing notes are needed only when code changes', () => {
  const big = plan([f('services/api/src/payments/charge.ts', 300)], { stacked: false, orgRules: false, body: 'Adds refunds.' });
  assert.ok(big.lenses.includes('breaker'));
  assert.equal(big.testingNotes, false);
  assert.ok(big.drivers.includes('no testing notes in the PR description'));
  const small = plan([f('src/utils/format.ts', 5), f('src/utils/format.test.ts', 5)], { stacked: false, orgRules: false });
  assert.ok(!small.lenses.includes('breaker'));
  assert.equal(plan([f('docs/setup.md', 50)], { stacked: false, orgRules: false }).testingNotes, true);
});

test('testing notes are a testing heading, a checked test box, a command block or a screenshot', () => {
  for (const body of ['## Testing\nran it', '### How was this tested?', '### How it was tested\nran pnpm test', '## Evidence\nexit 0', '- [x] Tested on staging', '```\npnpm test\n```', '![after](https://x/a.png)', '<img src="a">'])
    assert.ok(hasTestingNotes(body), body);
  for (const body of ['', 'Adds refunds.', '- [ ] Tested', '## How it works', 'see the attestation flow']) assert.ok(!hasTestingNotes(body), body);
});

test("file-name words count as triggers, whole words only, and a plain or bold testing line counts as notes", () => {
  const p = plan([f('apps/x/src/components/Button.tsx', 300), f('apps/x/src/middlewares/auth.middleware.ts', 50)], { stacked: false, orgRules: false });
  assert.equal(p.order[0], 'apps/x/src/middlewares/auth.middleware.ts');
  assert.ok(plan([f('src/seeders/20260101-backfill.ts', 30)], { stacked: false, orgRules: false }).drivers.includes('database or migrations'));
  assert.ok(!plan([f('src/tokenizer.ts', 30)], { stacked: false, orgRules: false }).drivers.includes('auth, tenancy or money'));
  for (const body of ['How it was tested\n- ran it', '**Testing:**\n- ran it']) assert.ok(hasTestingNotes(body), body);
});

test('a whole-file deletion ranks after every file that still exists, tests included', () => {
  const p = plan(
    [
      { filename: 'apps/x/src/auth.service.ts', status: 'removed', additions: 0, deletions: 254 },
      { filename: 'tooling/scripts/put-secret.mjs', status: 'modified', additions: 12, deletions: 30 },
      { filename: 'tooling/scripts/lib.test.mjs', status: 'modified', additions: 5, deletions: 0 },
    ],
    { stacked: false, orgRules: false },
  );
  assert.deepEqual(p.order, ['tooling/scripts/put-secret.mjs', 'tooling/scripts/lib.test.mjs', 'apps/x/src/auth.service.ts']);
});

test('a PR is too large past 20,000 changed lines outside tests; test lines never make it so', () => {
  const opts = { stacked: false, orgRules: false };
  assert.equal(plan([f('vendor/lib.js', 20_001)], opts).tooLarge, true);
  assert.equal(plan([f('vendor/lib.js', 20_000)], opts).tooLarge, false);
  assert.equal(plan([f('src/a.test.ts', 26_000), f('src/a.ts', 74)], opts).tooLarge, false);
});

test("files past the cap are listed, and files carried from an earlier cap come right after this run's own", () => {
  const many = Array.from({ length: MAX_FILES + 2 }, (_, i) => f(`src/f${String(i).padStart(2, '0')}.ts`, 100 - i));
  const p = plan(many, { stacked: false, orgRules: false });
  assert.deepEqual(p.capped, ['src/f40.ts', 'src/f41.ts']);
  assert.deepEqual(plan([f('src/a.ts')], { stacked: false, orgRules: false }).capped, []);
  const carried = plan([f('src/payments/old.ts', 500), f('src/new.test.ts', 3), f('src/new.ts', 3)], { stacked: false, orgRules: false, carried: ['src/payments/old.ts'] });
  assert.deepEqual(carried.order, ['src/new.ts', 'src/new.test.ts', 'src/payments/old.ts']);
});

test('depth follows what changed: a small push, prose, a service named api, a workflows folder and deletions', () => {
  const row = (filename: string, additions = 9, deletions = 0, status?: string) => ({ filename, additions, deletions, ...(status ? { status } : {}) });
  const opts = { stacked: false, orgRules: true };
  const inc = plan([row('services/api/src/instrument.ts')], { ...opts, incremental: true });
  assert.ok(!inc.lenses.includes('breaker') && !inc.missedPass, 'a 9-line push gets the core lenses');
  assert.ok(plan([row('services/api/src/instrument.ts', 190)], { ...opts, incremental: true }).lenses.includes('breaker'));
  const full = plan([row('services/api/src/instrument.ts')], opts);
  assert.ok(!full.fullLenses!.includes('contracts') && full.drivers.includes('public contracts'), 'the folder name keeps its risk but adds no contracts lens');
  assert.ok(plan([row('services/api/src/routes/orders.ts')], opts).lenses.includes('contracts'));
  const doc = plan([row('docs/decisions/2026-10-27-database-migrations.md')], opts);
  assert.ok(doc.lenses.includes('breaker') && !doc.lenses.includes('security'));
  assert.ok(plan([row('db/migrations/0001.sql')], opts).lenses.includes('security'));
  assert.ok(!plan([row('plugins/x/workflows/build.js', 1)], opts).drivers.includes('infrastructure or CI'));
  assert.equal(plan([row('apps/old/big.ts', 0, 50_000, 'removed'), row('a.yaml', 4)], opts).tooLarge, false);
});

test('a plan gets the two plan lenses, which replace the code lenses when the PR holds only prose', () => {
  const opts = { stacked: false, orgRules: true };
  const doc = { filename: 'docs/engineering/plans/release-1/index.md', additions: 400, deletions: 0 };
  const only = plan([doc], opts).lenses;
  assert.ok(only.includes('plan-build') && only.includes('plan-behaviour') && !only.includes('correctness') && !only.includes('tests-and-guards'));
  const mixed = plan([doc, { filename: 'src/a.ts', additions: 5, deletions: 0 }], opts).lenses;
  assert.ok(mixed.includes('plan-build') && mixed.includes('correctness'));
  assert.ok(!plan([{ filename: 'docs/guide.md', additions: 5, deletions: 0 }], opts).lenses.includes('plan-build'));
  const push = (additions: number) => plan([{ ...doc, additions }], { ...opts, incremental: true });
  assert.ok(push(16).lenses.includes('plan-behaviour'), 'a push of more than 15 plan lines keeps them');
  assert.deepEqual(push(3).lenses, ['light'], 'a few plan lines get one reader');
  assert.ok(push(3).fullLenses!.includes('plan-behaviour'), 'who can still ask for the full set');
  const beside = plan([{ ...doc, additions: 2 }, { filename: 'src/a.ts', additions: 300, deletions: 0 }], opts).lenses;
  assert.ok(!beside.includes('plan-build') && beside.includes('docs-and-decisions'), 'two plan lines beside a code change are a doc edit');
});

test('a risky change runs its two bug finders twice; a quiet one runs each lens once', () => {
  const opts = { stacked: true, orgRules: true };
  assert.deepEqual(plan([f('services/api/src/db/migrations/0003.sql', 40), f('services/api/src/payments/charge.ts', 300)], opts).secondPass, ['correctness', 'breaker']);
  assert.deepEqual(plan([f('src/utils/format.ts', 5)], opts).secondPass, []);
});

test('a fixture never raises risk by its name, and a schema snapshot never counts as the change', () => {
  const opts = { stacked: false, orgRules: false };
  assert.ok(!plan([f('src/a.ts', 200), f('src/__fixtures__/payments/auth.json', 200)], opts).drivers.includes('auth, tenancy or money'));
  const schema = [f('packages/db/src/orders.tables.ts', 6), f('packages/db/migrations/0004_x/migration.sql', 3)];
  const small = plan([...schema, f('packages/db/migrations/0004_x/snapshot.json', 9000)], opts);
  assert.ok(small.risk < 40, String(small.risk));
  assert.equal(small.order.at(-1), 'packages/db/migrations/0004_x/snapshot.json');
  assert.equal(small.risk, plan(schema, opts).risk, 'the snapshot adds nothing');
});

test('sections the PR text calls none are relayed by label only', () => {
  assert.deepEqual(noneSections('## Infra\n\nnone\n\nDatabase: none: no index change.\nAudit: added.\n## Flag\n\nleadIntake'), ['Infra', 'Database']);
  assert.deepEqual(plan([{ filename: 'a.ts', additions: 1, deletions: 0 }], { stacked: false, orgRules: false, body: '## Infra\n\nnone' }).noneSections, ['Infra']);
});

test('every lens a plan can name has its file', () => {
  const all = new Set([['docs/plans/a.md', 'services/x/src/routes/auth.ts', 'infra/a.ts', 'package.json', 'apps/a.tsx', 'db/migrations/1.sql']].flatMap((f) => plan(f.map((filename) => ({ filename, additions: 900, deletions: 0 })), { stacked: true, orgRules: true }).lenses));
  for (const l of [...all, 'missed']) assert.ok(existsSync(new URL(`../prompts/lenses/${l}.md`, import.meta.url)), l);
  assert.ok(all.size >= 12);
});

test('a small, low-risk change gets one light lens, and names the full set it may ask for', () => {
  const opts = { stacked: false, orgRules: true };
  const row = (filename: string, additions = 10) => ({ filename, additions, deletions: 0 });
  const p = plan([row('packages/ui/src/button.tsx'), row('packages/ui/src/button.test.tsx', 80)], opts);
  assert.deepEqual([p.light, p.lenses], [true, ['light']]);
  assert.ok(p.fullLenses!.includes('correctness') && p.fullLenses!.includes('org-rules'));
  const deep = (files: Parameters<typeof plan>[0], more = {}) => plan(files, { ...opts, ...more }).light;
  assert.equal(deep([row('packages/ui/src/button.tsx', 101), row('a.test.ts')]), false, 'over 100 code lines');
  assert.equal(deep([row('src/auth/session.ts', 2)]), false, 'risky paths');
  assert.equal(deep([row('db/migrations/1.sql', 1)]), false);
  assert.equal(deep([row('.github/workflows/ci.yml', 1)]), false);
  assert.equal(deep([row('services/x/src/routes/orders.ts', 2)]), false, 'a published route');
  assert.equal(deep([row('docs/plans/a.md', 3)]), false, 'a plan');
  assert.equal(deep([row('services/api/src/worker.ts', 9), row('docs/guides/orders.md', 4)]), true, 'ordinary paths add up to no depth on a change this small');
  assert.equal(deep(Array.from({ length: 16 }, (_, i) => row(`src/f${i}.ts`, 1))), false, 'too many files');
  assert.equal(deep([row('src/a.ts', 2)], { carried: ['src/a.ts'] }), false, 'a file never read before');
  assert.equal(deep([row('src/auth/session.ts', 2)], { incremental: true }), true, 'a small push to a PR already read in full');
});

test('a checklist loads only for its file types, for a lens that runs', async () => {
  const { checklists } = await import('../src/plan.ts');
  assert.deepEqual(checklists(['src/a.ts', 'docs/.github.md'], ['correctness', 'security']), []);
  assert.deepEqual(checklists(['.github/workflows/ci.yml', 'db/migrations/1_a.sql'], ['correctness', 'security']), [{ name: 'github-workflows', lens: 'security' }, { name: 'sql', lens: 'correctness' }]);
  assert.deepEqual(checklists(['x/action.yaml'], ['correctness', 'pr-hygiene']), [{ name: 'github-workflows', lens: 'correctness' }]);
  assert.deepEqual(checklists(['q.sql'], ['light']), [{ name: 'sql', lens: 'light' }]);
});

test('between two panels one reader takes a push of any size and risk, and a re-review panel has no pr-hygiene lens', () => {
  const files = [f('services/api/src/payments/charge.ts', 600), f('db/migrations/0001.sql', 40)];
  const opts = { stacked: false, orgRules: true, incremental: true };
  const one = plan(files, { ...opts, oneReader: true });
  assert.deepEqual([one.lenses, one.oneReader, one.missedPass, one.secondPass], [['light'], true, false, []]);
  assert.ok(one.risk < 40 && one.fullLenses!.includes('security'), 'no adversarial round, and the full set is there to call in');
  const panel = plan(files, opts);
  assert.ok(panel.lenses.length > 5 && !panel.lenses.includes('pr-hygiene') && !panel.oneReader);
  assert.ok(plan(files, { ...opts, incremental: false }).lenses.includes('pr-hygiene'));
});
