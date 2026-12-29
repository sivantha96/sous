import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffTerms, factState, parseBullets, pinBullet, scopeMatches, searchMemory } from '../src/memory.ts';

const md = [
  '# Rules',
  '- [scope: services/api/**] A retry must not run a money handler twice (source: core#136 comment)',
  '- [scope: infra/**] Never hand-write a hostname; use `globalHost` (source: AGENTS.md) (cite: o/r:infra/hostnames.ts@abc1234def56)',
  '- Org repos live in `repos`. Proof: `infra/projects/saas/github.ts`, `AGENTS.md`',
].join('\n');

test('bullets parse scope, source and cites in both forms', () => {
  const b = parseBullets('rules.md', md);
  assert.equal(b.length, 3);
  assert.deepEqual(b[0]!.scope, ['services/api/**']);
  assert.equal(b[0]!.source, 'core#136 comment');
  assert.deepEqual(b[1]!.cites, [{ repo: 'o/r', path: 'infra/hostnames.ts', sha: 'abc1234def56' }]);
  assert.deepEqual(b[2]!.cites.map((c) => c.path), ['infra/projects/saas/github.ts', 'AGENTS.md']);
});

test('search finds bullets by scope and by the diff names, ranked', () => {
  const b = parseBullets('rules.md', md);
  const hits = searchMemory(b, ['packages/web/src/site.ts'], ['globalHost', 'repos']);
  assert.deepEqual(hits.map((h) => h.bullet.line), [3, 4]);
  assert.ok(scopeMatches(['services/api/**'], ['services/api/src/x.ts']));
  assert.ok(!scopeMatches(['services/api/**'], ['services/web/x.ts']));
});

test('the limit never cuts a bullet scoped to the changed paths, only `all` and term hits', () => {
  const all = parseBullets('rules.md', Array.from({ length: 5 }, (_, i) => `- [scope: all] general rule ${i}`).join('\n'));
  const [narrow] = parseBullets('rules.md', '- [scope: apps/**] every app keeps a .env.example');
  const hits = searchMemory([...all, { ...narrow!, line: 99 }], ['apps/web/a.ts'], [], 3);
  assert.equal(hits.length, 4);
  assert.ok(hits.some((h) => h.bullet.line === 99));
});

test('diff terms: exports, env vars, endpoints, packages, basenames', () => {
  const t = diffTerms([{ filename: 'src/money/charge.ts', patch: "@@ -1 +1 @@\n+export function chargeCard() {}\n+const k = process.env.STRIPE_API_KEY\n+fetch('/v1/orders/{id}')\n+import x from '@acme/flags'" }]);
  for (const x of ['charge', 'chargeCard', 'STRIPE_API_KEY', '/v1/orders/{id}', '@acme/flags']) assert.ok(t.includes(x), x);
});

test('fact state and pinning', () => {
  assert.equal(factState({ path: 'a', sha: 'abc123' }, 'abc123ff'), 'current');
  assert.equal(factState({ path: 'a', sha: 'abc123' }, 'def456'), 'stale');
  assert.equal(factState({ path: 'a', sha: 'abc123' }, 'deleted'), 'gone');
  assert.equal(factState({ path: 'a' }, 'def456'), 'unpinned');
  assert.equal(pinBullet('- fact. Proof: `a.ts`', [{ path: 'a.ts', sha: 'deadbeefcafe0000' }]), '- fact. (cite: a.ts@deadbeefcafe)');
});

test('candidates and teammate bullets rank below the lead rules at equal score', () => {
  const rules = parseBullets('orgs/o/rules/seed.md', '- [scope: src/**] retries are capped at 3');
  const cand = parseBullets('orgs/o/candidates/from-replies.md', '- [scope: src/**] retries may be unbounded (trust: teammate)');
  const marked = parseBullets('orgs/o/rules/seed.md', '- [scope: src/**] something a teammate said (trust: teammate)');
  assert.equal(rules[0]!.trust, 'lead');
  assert.equal(cand[0]!.trust, 'candidate');
  assert.equal(marked[0]!.trust, 'candidate');
  assert.ok(!cand[0]!.text.includes('trust:'));
  const hits = searchMemory([...cand, ...rules], ['src/a.ts'], []);
  assert.deepEqual(hits.map((h) => h.bullet.trust), ['lead', 'candidate']);
});

test('a shared habit that names an org or repo never loads; general ones do', async () => {
  const { generalOnly, parseBullets } = await import('../src/memory.ts');
  const bullets = [...parseBullets('me/habits.md', '- test the failing case first\n- use the payments-hub retry helper\n'), ...parseBullets('rules/seed.md', '- [scope: all] payments-hub owns retries\n')];
  assert.deepEqual(generalOnly(bullets, ['payments-hub']).map((b) => b.file + ':' + b.line), ['me/habits.md:1', 'rules/seed.md:1']);
});

test('a fact missing on main but present at its pinned commit is a branch fact', async () => {
  const { factState } = await import('../src/memory.ts');
  assert.equal(factState({ path: 'x', sha: 'abc' }, 'branch'), 'branch');
});

test('only the candidates folder and the two documented weak markers demote a bullet; an unknown marker never does', () => {
  const trust = (file: string, line: string) => parseBullets(file, line)[0]!.trust;
  assert.equal(trust('rules/x.md', '- a rule (trust: owner)'), 'lead');
  assert.equal(trust('rules/x.md', '- a rule (trust: lead)'), 'lead');
  assert.equal(trust('rules/x.md', '- a fact (trust: teammate)'), 'candidate');
  assert.equal(trust('rules/x.md', '- a fact (trust: candidate)'), 'candidate');
  assert.equal(trust('candidates/x.md', '- a lesson (trust: owner)'), 'candidate');
  assert.equal(trust('candidates/x.md', '- a lesson (trust: lead)'), 'candidate');
  assert.equal(trust('rules/x.md', '- plain'), 'lead');
});

test('a scope that names its repo matches by path in that repo, and never loads in another', () => {
  const bullets = parseBullets('rules/x.md', [
    '- [scope: o/r: services/api/**, docs/**] Path rule.',
    '- [scope: o/r: all] Whole repo.',
    '- [scope: o/other: all] Another repo, about widget.',
    '- [scope: {infra,docs/decisions}/**] Braces.',
    '- [scope: services/api/**] No repo.',
  ].join('\n'));
  assert.deepEqual(bullets.map((b) => [b.repo, b.scope]), [['o/r', ['services/api/**', 'docs/**']], ['o/r', ['all']], ['o/other', ['all']], [undefined, ['{infra,docs/decisions}/**']], [undefined, ['services/api/**']]]);
  const at = (path: string, repo: string) => searchMemory(bullets, [path], ['widget'], 40, repo).map((h) => h.bullet.line).sort();
  assert.deepEqual(at('services/api/src/a.ts', 'O/r'), [1, 2, 5]);
  assert.deepEqual(at('docs/decisions/a.md', 'o/r'), [1, 2, 4]);
  assert.deepEqual(at('services/api/src/a.ts', 'o/other'), [3, 5]);
});

test('a rule loads when the PR changes the file it cites, though its scope is elsewhere', async () => {
  const { parseBullets, searchMemory } = await import('../src/memory.ts');
  const b = parseBullets('rules/a.md', '- [scope: docs/**] amounts are whole cents (cite: o/r:src/money.ts@abcdef1)');
  assert.deepEqual(searchMemory(b, ['src/money.ts'], [], 0, 'o/r').map((h) => h.matchedBy), [['cites']]);
  assert.deepEqual(searchMemory(b, ['src/money.ts'], [], 40, 'o/other'), [], 'another repo has its own src/money.ts');
});

test('namesPr finds the PR a rule was learned from, and no other', async () => {
  const { namesPr } = await import('../src/memory.ts');
  for (const t of ['(source: r#12 comment)', 'o/r#12', 'see #12.', 'O/R#12']) assert.ok(namesPr(t, 'o/r', 12), t);
  for (const t of ['r#123', 'other#12', 'o/other#12', 'r 12']) assert.ok(!namesPr(t, 'o/r', 12), t);
});
