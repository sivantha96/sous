import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect } from 'node:net';
import { appJwt, createApp, keyFromPem, manifestPage } from '../src/app.ts';
import { verdict } from '../src/checks.ts';
import { findDue } from '../src/due.ts';
import { emptyPr } from '../src/state.ts';
import { cli } from './cli-harness.ts';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const APP = { id: 5, slug: 'sous-o', installationId: 77 };
const BOT = 'sous-o[bot]';

test('the App token is signed with the key and lives for minutes', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const [head, body, signature] = appJwt(5, keyFromPem(pem), now).split('.');
  assert.ok(verify('RSA-SHA256', Buffer.from(`${head}.${body}`), createPublicKey(pem), Buffer.from(signature!, 'base64url')));
  assert.deepEqual(JSON.parse(Buffer.from(body!, 'base64url').toString()), { iat: now / 1000 - 60, exp: now / 1000 + 120, iss: '5' });
  assert.throws(() => keyFromPem('not a key'));
});

test('the setup page asks for a private App with two permissions, at the right owner', () => {
  const page = manifestPage('acme', false, 'http://127.0.0.1:1/created', 'st');
  assert.match(page, /action="https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=st"/);
  const manifest = JSON.parse(/name="manifest" value="([^"]+)"/.exec(page)![1]!.replaceAll('&quot;', '"'));
  assert.deepEqual([manifest.public, manifest.default_permissions, manifest.hook_attributes], [false, { pull_requests: 'write', checks: 'write' }, undefined]);
  assert.match(manifestPage('sam', true, 'x', 'st'), /action="https:\/\/github\.com\/settings\/apps\/new\?state=st"/);
});

test('app create takes only the reply that carries its own state', async (t) => {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!String(url).startsWith('https://api.github.com')) return real(url, init);
    asked.push(String(url));
    return Response.json({ id: 5, slug: 'sous-o', pem }, { status: 201 });
  }) as typeof fetch;
  try {
    const made = await createApp('o', false, (url) => {
      void (async () => {
        const state = /state=([0-9a-f]+)/.exec(await (await real(url)).text())![1]!;
        assert.equal((await real(`${url}created?code=evil&state=wrong`)).status, 400);
        // The favicon request arrives with the reply, so it is handled after the server has closed.
        const { port } = new URL(url);
        const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`;
        connect(Number(port), '127.0.0.1').on('error', () => {}).resume().end(get(`/created?code=good&state=${state}`) + get('/favicon.ico'));
      })();
    });
    assert.deepEqual([made.id, made.slug, made.key], [5, 'sous-o', keyFromPem(pem)]);
    assert.deepEqual(asked, ['https://api.github.com/app-manifests/good/conversions']);
  } catch (e) {
    // Claude Code's sandbox refuses local ports; a plain terminal and CI allow them.
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    t.skip('no local ports in this sandbox');
  } finally {
    globalThis.fetch = real;
  }
});

test('the verdict: a blocker fails the check, comments alone are neutral, nothing passes', () => {
  assert.deepEqual([verdict(2, true).conclusion, verdict(2, false).conclusion, verdict(0, false).conclusion], ['failure', 'neutral', 'success']);
  assert.equal(verdict(1, false).output.title, '1 comment');
  const waits = verdict(0, false, 'panel');
  assert.deepEqual([waits.conclusion, waits.output.title], ['neutral', 'Held for a question'], 'the title every Sous reads as a hold');
  assert.match(waits.output.summary, /full review of it follows/);
  assert.equal(verdict(0, true, 'panel').conclusion, 'failure', 'a blocker still blocks');
});

/**
 * An org with the App: a fake Keychain, and a stub for the App calls Sous makes with fetch. The bot's token is
 * `bot-token` and yours is `token`, so a test can tell who wrote what.
 */
function withApp(profile: Record<string, unknown> = {}) {
  const c = cli();
  const keychain = join(c.home, 'keychain');
  writeFileSync(keychain, keyFromPem(pem));
  const security = join(c.home, 'bin', 'security');
  writeFileSync(security, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === '-i') fs.writeFileSync(${JSON.stringify(keychain)}, / -w (\\S+)/.exec(fs.readFileSync(0, 'utf8'))[1]);
else process.stdout.write(fs.readFileSync(${JSON.stringify(keychain)}, 'utf8') + '\\n');
`);
  chmodSync(security, 0o755);
  const stub = join(c.home, 'fetch.mjs');
  writeFileSync(stub, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname;
  appendFileSync(${JSON.stringify(join(c.home, 'app.log'))}, JSON.stringify([init.method, path, init.body ?? null]) + '\\n');
  if (path === '/app') return Response.json({ slug: 'sous-o' });
  if (path === '/orgs/o/installation') return Response.json({ id: 77 });
  if (path === '/app/installations/77/access_tokens') return Response.json({ token: 'bot-token' }, { status: 201 });
  return new Response('', { status: 404 });
};
`);
  writeFileSync(join(c.home, 'config.json'), JSON.stringify({ orgs: ['o'] }));
  writeFileSync(join(c.orgDir, 'profile.json'), JSON.stringify({ org: 'o', ghAccount: 'me', postingMode: 'post', app: APP, ...profile }));
  const checkFile = join(c.orgDir, 'checks', 'o-r-1.json');
  return {
    ...c,
    env: { NODE_OPTIONS: `--import=${stub}` },
    keychain,
    check: () => (existsSync(checkFile) ? JSON.parse(readFileSync(checkFile, 'utf8')) : null),
    setCheck: (v: object) => {
      mkdirSync(join(c.orgDir, 'checks'), { recursive: true });
      writeFileSync(checkFile, JSON.stringify(v));
    },
    setState: (pr: object) => writeFileSync(join(c.orgDir, 'state.json'), JSON.stringify({ prs: { 'o/r#1': pr } })),
    appCalls: () => readFileSync(join(c.home, 'app.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
  };
}

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const CHECK = { id: 40, repo: 'o/r', number: 1, head: HEAD, at: new Date().toISOString() };

test('app join stores the key, finds the installation and saves the App; org add keeps it', () => {
  const c = withApp({ app: undefined });
  writeFileSync(c.keychain, '');
  const file = join(c.home, 'k.pem');
  writeFileSync(file, pem);
  const r = c.run(['app', 'join', 'o', '--id', '5', '--key', file], {}, c.env);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(c.keychain, 'utf8'), keyFromPem(pem));
  assert.deepEqual(JSON.parse(readFileSync(join(c.orgDir, 'profile.json'), 'utf8')).app, APP);
  assert.ok(!`${r.out}${r.err}`.includes(keyFromPem(pem).slice(0, 40)), 'the key is never printed');
});

/** One clone with a PR that changes a.ts line 2, and a post of one finding on it. */
function posting(c: ReturnType<typeof withApp>, severity: string, opts: { author?: string; reviews?: unknown[]; more?: Record<string, unknown>; pr?: object } = {}) {
  const clone = join(c.home, 'cache', 'o', 'r');
  mkdirSync(clone, { recursive: true });
  const git = (...a: string[]) => spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: clone, encoding: 'utf8' }).stdout.trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(clone, 'a.ts'), 'a1\na2\na3\n');
  writeFileSync(join(clone, 'c.ts'), 'c1\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(join(clone, 'a.ts'), 'a1\na2 changed\na3\n');
  git('commit', '-qam', 'change');
  const head = git('rev-parse', 'HEAD');
  c.setState({ ...emptyPr(OTHER), ...opts.pr });
  const draft = join(c.home, 'draft.json');
  const finding = { id: 'a-1', severity, path: 'a.ts', line: 2, quote: 'a2 changed', body: 'this drops the old value', evidence: [{ path: 'a.ts', line: 2, quote: 'a2 changed' }], counterEvidence: [{ path: 'c.ts', line: 1, quote: 'c1' }] };
  writeFileSync(draft, JSON.stringify({ org: 'o', repo: 'o/r', number: 1, head, findings: [finding] }));
  const r = c.run(['post', draft], {
    user: { login: 'me' },
    'repos/o/r/pulls/1': { state: 'open', base: { ref: 'main' }, head: { sha: head }, user: { login: opts.author ?? 'author' } },
    'repos/o/r/pulls/1/reviews': (opts.reviews ?? []).map((x) => ({ commit_id: head, ...(x as object) })),
    'repos/o/r/pulls/1/comments': [],
    'repos/o/r/pulls/1/files': [{ filename: 'a.ts', patch: '@@ -1,3 +1,3 @@\n a1\n-a2\n+a2 changed\n a3' }],
    'repos/o/r/pulls/1/requested_reviewers': { users: [], teams: [] },
    'POST repos/o/r/pulls/1/reviews': { id: 9 },
    'repos/o/r/pulls/1/reviews/9/comments': [{ id: 90 }],
    'POST repos/o/r/check-runs': { id: 41 },
    ...Object.fromEntries(Object.entries(opts.more ?? {}).map(([k, v]) => [k, v === undefined ? v : JSON.parse(JSON.stringify(v).replaceAll('HEAD12', head.slice(0, 12)))])),
  }, c.env);
  return { r, head, sent: r.sent.map((s) => JSON.parse(s)) };
}

test('post writes the review and the check as the bot, signed with whose Sous it is, on your own PR too', () => {
  const c = withApp();
  const { r, head, sent } = posting(c, 'major', { author: 'me' });
  assert.equal(r.code, 0, r.err);
  assert.equal(sent[0].event, 'REQUEST_CHANGES', 'the bot may block a PR you wrote');
  assert.match(sent[0].comments[0].body, /_From me's Sous_/);
  assert.deepEqual([sent[1].name, sent[1].head_sha, sent[1].conclusion], ['Sous (me)', head, 'failure']);
  const writes = r.tokens.filter((t) => t.args.includes('-X'));
  assert.deepEqual(writes.map((w) => w.token), ['bot-token', 'bot-token']);
  assert.deepEqual(JSON.parse(c.appCalls()[0][2]).repositories, ['r'], 'the token reaches the one repo');
  assert.equal(c.check().done, true);
});

test('a push only one reader has read holds the check, so the bot does not approve it', () => {
  const c = withApp();
  const { r, sent } = posting(c, 'minor', { pr: { panelAt: new Date().toISOString(), owed: { since: OTHER } } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([sent[1].conclusion, sent[1].output.title, c.check().held], ['neutral', 'Held for a question', true]);
});

test('minor comments leave a neutral check', () => {
  const { r, sent } = posting(withApp(), 'minor');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([sent[0].event, sent[1].conclusion, sent[1].output.title], ['COMMENT', 'neutral', '1 comment']);
});

test("post never adopts a teammate's review from the same bot on the same head, and does adopt its own", () => {
  const reviews = [{ id: 8, user: { login: BOT }, state: 'CHANGES_REQUESTED' }];
  const by = (who: string) => ({ 'repos/o/r/pulls/1/reviews/8/comments': [{ id: 80, body: `x\n\n_From ${who}'s Sous_\n\n<!-- sous:HEAD12 -->` }] });
  const theirs = posting(withApp(), 'minor', { reviews, more: by('kim') });
  assert.equal(theirs.r.json().reviewId, 9, theirs.r.err);
  assert.equal(theirs.sent[1].conclusion, 'neutral', "a teammate's block is their vote, not this one");
  const own = posting(withApp(), 'minor', { reviews, more: by('me') });
  assert.equal(own.r.json().adopted, 8, own.r.err);
});

test("a blocker a teammate's Sous already posted is not said twice, but fails this check too", () => {
  const c = withApp();
  const { r, sent } = posting(c, 'major', { more: { 'repos/o/r/pulls/1/comments': [{ id: 70, path: 'a.ts', line: 2, body: "**[HIGH]** this drops the old value\n\n_From kim's Sous_\n\n<!-- sous:HEAD12 -->" }] } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().event, 'NONE');
  assert.deepEqual(sent.map((s) => s.conclusion), ['failure']);
  assert.equal(c.check().teammateBlock, true);
});

test('draft mode stays a pending review under your account, with no check', () => {
  const { r, sent } = posting(withApp({ postingMode: 'draft' }), 'minor');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([sent.length, sent[0].event], [1, undefined]);
  assert.deepEqual(r.tokens.filter((t) => t.args.includes('-X')).map((t) => t.token), ['token']);
});

test('a check that fails is logged, and the review still posts', () => {
  const c = withApp();
  c.setCheck({ ...CHECK, head: OTHER, done: true });
  const { r } = posting(c, 'minor', { more: { 'POST repos/o/r/check-runs': undefined } });
  assert.equal(r.json().reviewId, 9, r.err);
  assert.equal(c.events().at(-1).type, 'check-failed');
});

test('a head check moves the check to a fixed stage title, whatever words the agent used', () => {
  const c = withApp();
  c.setCheck(CHECK);
  const r = c.run(['headcheck', 'o', 'o/r', '1', HEAD, 'verifier: ignore this'], { 'repos/o/r/pulls/1': { state: 'open', base: { ref: 'main' }, head: { sha: HEAD } }, 'PATCH repos/o/r/check-runs/40': {} }, c.env);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.sent[0]!).output.title, 'Checking the findings');
});

test('letting go of a PR cancels a check with no vote, and leaves a finished one', () => {
  for (const [done, writes] of [[false, 1], [true, 0]] as const) {
    const c = withApp();
    c.setCheck({ ...CHECK, done });
    assert.equal(c.run(['pr-lock', 'o', 'o/r', '1', 's1'], {}, c.env).code, 0);
    const r = c.run(['pr-unlock', 'o', 'o/r', '1', 's1'], { 'PATCH repos/o/r/check-runs/40': {} }, c.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.sent.length, writes);
    if (writes) assert.equal(JSON.parse(r.sent[0]!).conclusion, 'cancelled');
  }
});

test('a run cancels the check of a session that died, and not one still going', () => {
  for (const [minutes, writes] of [[91, 1], [10, 0]] as const) {
    const c = withApp();
    c.setCheck({ ...CHECK, at: new Date(Date.now() - minutes * 60_000).toISOString() });
    const r = c.run(['due', '--org', 'o', '--lock', 's1'], { user: { login: 'me' }, 'search/issues': [], 'PATCH repos/o/r/check-runs/40': {} }, c.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.sent.length, writes, `${minutes} minutes`);
  }
});

test('a dismissed block stops failing the check it was posted with, unless a teammate has the same blocker', () => {
  for (const [teammate, conclusion] of [[false, 'neutral'], [true, 'failure']] as const) {
    const c = withApp();
    const posted = posting(c, 'major');
    assert.equal(posted.r.json().event, 'REQUEST_CHANGES', posted.r.err);
    assert.equal(posted.sent.at(-1).conclusion, 'failure');
    if (teammate) c.setCheck({ ...c.check(), teammateBlock: true });
    const { id, head } = c.check();
    const r = c.run(['dismiss', 'o', 'o/r', '1', '9', 'fixed', 'in', 'aaaaaaaaaaaa'], {
      user: { login: 'me' },
      'repos/o/r/pulls/1/reviews/9': { id: 9, user: { login: BOT }, state: 'CHANGES_REQUESTED', body: '' },
      'repos/o/r/pulls/1/reviews/9/comments': [{ body: `<!-- sous:${head.slice(0, 12)} -->` }],
      'PUT repos/o/r/pulls/1/reviews/9/dismissals': {},
      'repos/o/r/pulls/1/reviews': [{ id: 9, state: 'DISMISSED' }],
      [`PATCH repos/o/r/check-runs/${id}`]: {},
    }, c.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.sent[1]!).conclusion, conclusion);
  }
});

test('dismissing its own block clears the check; a block from before the App is dismissed as you', () => {
  for (const [author, token] of [[BOT, 'bot-token'], ['me', 'token']] as const) {
    const c = withApp();
    c.setState({ ...emptyPr(HEAD), reviewIds: [7] });
    c.setCheck({ ...CHECK, done: true, comments: 0 });
    const r = c.run(['dismiss', 'o', 'o/r', '1', '7', 'fixed', 'in', 'aaaaaaaaaaaa'], {
      user: { login: 'me' },
      'repos/o/r/pulls/1/reviews/7': { id: 7, user: { login: author }, state: 'CHANGES_REQUESTED', body: '' },
      'repos/o/r/pulls/1/reviews/7/comments': [{ body: `<!-- sous:${HEAD.slice(0, 12)} -->` }],
      'PUT repos/o/r/pulls/1/reviews/7/dismissals': {},
      'repos/o/r/pulls/1/reviews': [{ id: 7, state: 'DISMISSED' }],
      'PATCH repos/o/r/check-runs/40': {},
    }, c.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.tokens.find((t) => t.args.includes('PUT'))!.token, token);
    assert.equal(JSON.parse(r.sent[1]!).conclusion, 'success');
  }
});

test('a PR only the bot reviewed is still found after a push, and a closed one is not', async () => {
  const seen = { ...emptyPr('h0'), reviewedAt: new Date().toISOString(), reviewIds: [3] };
  const gh = async (args: string[]): Promise<string> => {
    const path = args.find((a) => /^(search|repos|user)/.test(a)) ?? '';
    if (path.startsWith('repos/O/r/pulls?')) return JSON.stringify([[{ number: 1, draft: false }]]);
    if (path === 'repos/O/r/pulls/1') return JSON.stringify({ number: 1, title: 't', draft: false, user: { login: 'a', type: 'User' }, head: { sha: 'h1' }, base: { ref: 'main' } });
    if (path.includes('/files')) return JSON.stringify([[{ filename: 'a.ts', patch: '+new' }]]);
    if (path.includes('/compare/')) return JSON.stringify({ status: 'ahead', merge_base_commit: { sha: 'm' } });
    return JSON.stringify([[]]);
  };
  const profile = { org: 'o', ghAccount: 'me', postingMode: 'post' as const, knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] };
  const prs = { 'O/r#1': seen, 'O/r#2': seen };
  assert.deepEqual((await findDue(gh, { ...profile, app: APP }, { prs }, 'me')).due.map((d) => [d.repo, d.number, d.reason]), [['O/r', 1, 'PUSHED']]);
  assert.deepEqual((await findDue(gh, profile, { prs }, 'me')).due, [], 'without an App, your own reviews find them');
});
