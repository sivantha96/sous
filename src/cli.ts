import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, matchesGlob, resolve, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { botFor, createApp, findApp, keyFromPem, storeKey, type Bot } from './app.ts';
import { cancelCheck, finishCheck, postsAsBot, refreshCheck, stageCheck, startCheck, sweepChecks } from './checks.ts';
import { isPaused, loadConfig, loadProfile, saveConfig, saveProfile, type Config, type Profile } from './config.ts';
import { checkOutbound, ensureCanaries, otherOrgTerms } from './outbound.ts';
import { prLockHolder, touchLocks } from './state.ts';
import { hiddenInDiff, stripHidden } from './hidden.ts';
import { saveFailedLogs, type CheckRun } from './ci-logs.ts';
import { saveScreenshots } from './screenshots.ts';
import { CODEOWNERS_PATHS, parseCodeowners, unownedChanges } from './owners.ts';
import { dropBotBoilerplate } from './boilerplate.ts';
import { findSkill } from './skills.ts';
import { changedPatches, conventionsFor, diffFiles, diffSizes, fetchArgs, fetchLocked, filesIn, generatedGlobs, headMove, parseNumstat, prefetchBase, sameHead, type HeadMove } from './checkout.ts';
import { helpFor } from './help.ts';
import { findDue, mapLimit, patchId, RUN_BUDGET_MINUTES, takeOrder } from './due.ts';
import { changedNames, gist, relevant, renderContext, trimBullet, type Comment, type ContextInput } from './context.ts';
import { plainBadges, unheaded } from './comment.ts';
import { missed, withMisses, type Raised, type Reviewed } from './misses.ts';
import { get, getAll, ghFor, send, whoami } from './gh.ts';
import { appendLine, focusPath, meDir, orgDir, readJson, sousHome, writeJson } from './home.ts';
import { buildDenylist, findLeaks } from './leak.ts';
import { applyCorrections, completePath, decidedTwice, diffFileLines, isDuplicate, locate, missingDecisions, unshownCites, verifyEvidence, type Correction } from './evidence.ts';
import { buildReview, dismissOwn, hasMarker, LintError, marker, openQuestions, postReview, signed, type Draft } from './post.ts';
import { baselineFor, bodyAt, commitAt, evalLeft, gateFails, lensRecall, meanTotals, parseAiReview, REPLAY_VERSION, scoreCase, titleAt, totals, visibleAt, type Case, type Gold, type Totals } from './replay.ts';
import { assertOwnThread, reviewThreads, sousHasLastWord, threadIdFor, type PrComment } from './threads.ts';
import { lintText } from './voice-lint.ts';
import { checklists, codeLinks, plan } from './plan.ts';
import { benchItems, SHA } from './bench.ts';
import { unopened, type LensFile } from './coverage.ts';
import { carriedFor, recordCapped } from './unreviewed.ts';
import { mergeUsage, projectsDir, spanSeconds, subagentLogs, usageByModel, type Usage } from './usage.ts';
import { checkScores, cycleTimes, qualityAverages, retro, runSummary, unscored } from './retro.ts';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { diffTerms, factState, generalOnly, namesPr, parseBullets, pinBullet, scopeMatches, searchMemory, type Bullet, type Cite } from './memory.ts';
import { gapSeconds, sleepGaps } from './usage.ts';
import { AI_CONFIG, CONVENTION_FILES, isNoise, sparsePatterns } from './noise.ts';
import { askByHand, askedByHand, askedEver, askedYou, afterReview, emptyPr, keyIn, loadState, logEvent, prKey, readEvents, repoArg, releaseLock, prLocksHeld, learnDue, recordLearnRound, releasePrLock, saveState, takeLock, takePrLock, watchedOrg, type LoggedEvent, type PrState } from './state.ts';

const run = promisify(execFile);

/** Refuses any text bound for GitHub that fails the outbound check (outbound.ts). */
function guardOutbound(org: string, profile: Profile, key: string, texts: string[]): void {
  let rules: Parameters<typeof checkOutbound>[1];
  try {
    ensureCanaries();
    // Your own login signs the bot's comments; being a member of another org too makes it no secret of that org.
    rules = { org, otherOrgTerms: otherOrgTerms(org).filter((t) => t.toLowerCase() !== profile.ghAccount.toLowerCase()), linkHosts: profile.linkHosts };
  } catch (e) {
    // A check that cannot run is a failed post the retro must show, not a silent exit 1.
    logEvent(org, 'post-failed', { pr: key, error: (e as Error).message.slice(0, 300) });
    throw e;
  }
  // The badges are Sous's own images, from an address no draft can change.
  const problems = texts.flatMap((t, i) => checkOutbound(plainBadges(t), rules).map((p) => (texts.length > 1 ? `comment ${i + 1}: ${p}` : p)));
  if (problems.length === 0) return;
  logEvent(org, 'outbound-refused', { pr: key, problems });
  throw new LintError(problems);
}
/** A draft file of one head: beside the others, or in the newest stale folder a later plan moved it to. */
function draftFile(org: string, repo: string, n: string | number, head: string, ext: string): string | undefined {
  const drafts = join(orgDir(org), 'drafts');
  if (!existsSync(drafts)) return undefined;
  const name = `${repo.split('/')[1]}-${n}-${head.slice(0, 12)}.${ext}`;
  return ['', ...readdirSync(drafts).filter((d) => d.startsWith('stale-')).sort().reverse()].map((d) => join(drafts, d, name)).find((f) => existsSync(f));
}
/** What this head's review leaves for the next panel, from its plan and whether its one reader asked for the full set. No plan (a hand-made draft) changes nothing. */
function reviewLeaves(org: string, repo: string, n: string | number, head: string, prev: PrState): Pick<PrState, 'panelAt' | 'owed'> {
  const planned = readJson<{ lenses?: string[]; light?: boolean; oneReader?: boolean; since?: string } | null>(draftFile(org, repo, n, head, 'plan.json') ?? '', null);
  if (!planned?.lenses) return { panelAt: prev.panelAt, owed: prev.owed };
  const escalated = !!readJson<{ escalate?: string }>(draftFile(org, repo, n, head, 'lens-light.json') ?? '', {}).escalate;
  return afterReview(prev, { since: planned.since, oneReader: !!planned.oneReader && !escalated, panel: !planned.light || escalated });
}

/** What this PR's reviews from `since` on wrote down: the points they dropped, newest first, and the files they opened. */
function sinceReview(org: string, repo: string, n: string, since: string): { dropped: { claim?: string; why?: string }[]; opened: string[] } {
  const first = draftFile(org, repo, n, since, 'verified.json');
  if (!first) return { dropped: [], opened: [] };
  const drafts = join(orgDir(org), 'drafts');
  const from = statSync(first).mtimeMs;
  const prefix = `${repo.split('/')[1]}-${n}-`;
  const verified = [drafts, ...readdirSync(drafts).filter((d) => d.startsWith('stale-')).map((d) => join(drafts, d))]
    .flatMap((dir) => readdirSync(dir).filter((f) => f.startsWith(prefix) && /^[0-9a-f]{12}\.verified\.json$/.test(f.slice(prefix.length))).map((f) => ({ dir, stem: f.slice(0, -'.verified.json'.length), at: statSync(join(dir, f)).mtimeMs })))
    .filter((v) => v.at >= from)
    .sort((a, b) => b.at - a.at);
  const dropped = verified.flatMap((v) => readJson<{ dropped?: { claim?: string; why?: string }[] }>(join(v.dir, `${v.stem}.verified.json`), {}).dropped ?? []).filter((d) => d.claim);
  const opened = verified.flatMap((v) => readdirSync(v.dir).filter((f) => f.startsWith(`${v.stem}.lens-`) && f.endsWith('.json')).flatMap((f) => {
    // A lens file is a model's own JSON: one that does not parse only loses its list.
    try {
      const { checked } = JSON.parse(readFileSync(join(v.dir, f), 'utf8')) as { checked?: unknown };
      return Array.isArray(checked) ? checked.filter((p): p is string => typeof p === 'string') : [];
    } catch {
      return [];
    }
  }));
  return { dropped: dropped.slice(0, 30), opened: [...new Set(opened)] };
}

/** The line that ends every comment. A shared bot posts for several people, so there it names whose Sous wrote it. */
const attributionOf = (config: Config, profile: Profile, bot: Bot | null): string => (bot ? `From ${profile.ghAccount}'s Sous` : config.attribution);

/** Downloads a PR's new head and its base into the clone and says what the push changed since the reviewed head. */
async function moveOf(profile: Profile, repo: string, base: string, reviewed: string, now: string): Promise<HeadMove & { sameDiff: boolean }> {
  const clone = join(sousHome(), 'cache', repo);
  const { stdout: token } = await run('gh', ['auth', 'token', '--user', profile.ghAccount]);
  const env = { ...process.env, GH_TOKEN: token.trim() };
  await fetchLocked(() => run('git', ['fetch', '-q', 'origin', now, `+refs/heads/${base}:refs/remotes/origin/${base}`], { cwd: clone, env }), clone);
  const git = async (...a: string[]) => (await run('git', ['-c', 'core.quotePath=false', ...a], { cwd: clone, env, maxBuffer: 256 * 1024 * 1024 })).stdout;
  const diffOf = async (sha: string) => (await git('diff', '--no-ext-diff', `origin/${base}...${sha}`)).split('\n').filter((l) => !l.startsWith('index ')).join('\n');
  const [move, before, after] = await Promise.all([headMove(git, base, reviewed, now), diffOf(reviewed), diffOf(now)]);
  return { ...move, sameDiff: before === after };
}
const print = (v: unknown): void => console.log(JSON.stringify(v, null, 2));
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));

async function gitInit(dir: string): Promise<void> {
  if (existsSync(join(dir, '.git'))) return;
  await run('git', ['init', '-q'], { cwd: dir });
}

async function commitMemory(dir: string, message: string): Promise<void> {
  await run('git', ['add', '-A'], { cwd: dir });
  const { stdout } = await run('git', ['status', '--porcelain'], { cwd: dir });
  if (stdout.trim()) await run('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', message], { cwd: dir });
}

/** Repo names and member logins never leave local memory; keep the list current. */
async function refreshDenylist(org: string, account: string): Promise<void> {
  const gh = await ghFor(account);
  const repos = await getAll<{ name: string }>(gh, `orgs/${org}/repos?per_page=100`);
  const members = await getAll<{ login: string }>(gh, `orgs/${org}/members?per_page=100`).catch(() => []);
  const path = join(orgDir(org), 'denylist.json');
  const kept = readJson<string[]>(path, []);
  writeJson(path, [...new Set([...kept, ...repos.map((r) => r.name), ...members.map((m) => m.login)])].sort());
}

/**
 * Marks open PRs you already reviewed or commented on as seen at their current head,
 * so adding an org never floods the backlog. They come back on their next push.
 */
async function baseline(org: string, account: string): Promise<number> {
  const gh = await ghFor(account);
  const me = await whoami(gh);
  const state = loadState(org);
  let marked = 0;
  for (const q of [`reviewed-by:${me}`, `commenter:${me}`]) {
    const items = await getAll<{ number: number; repository_url: string }>(gh, `search/issues?per_page=100&q=${encodeURIComponent(`is:pr is:open org:${org} -author:${me} ${q}`)}`);
    for (const item of items) {
      const repo = item.repository_url.split('/repos/')[1]!;
      const key = prKey(repo, item.number);
      if (state.prs[key]) continue;
      const pull = await get<{ head: { sha: string } }>(gh, `repos/${repo}/pulls/${item.number}`);
      state.prs[key] = emptyPr(pull.head.sha);
      marked++;
    }
  }
  saveState(org, state);
  return marked;
}

/** Every memory bullet for an org: its rules, system facts and candidates, then the lead's own habits. */
function memoryBullets(org: string): Bullet[] {
  const out: Bullet[] = [];
  for (const [label, dir] of [['org', orgDir(org)], ['me', meDir()]] as const) {
    for (const sub of label === 'org' ? ['rules', 'system', 'candidates'] : ['.']) {
      const d = join(dir, sub);
      if (!existsSync(d)) continue;
      for (const f of readdirSync(d).filter((x) => x.endsWith('.md'))) out.push(...parseBullets(`${label === 'me' ? 'me' : sub}/${f}`, readFileSync(join(d, f), 'utf8')));
    }
  }
  // `me/` is shared by every org, so it holds only general practice. A bullet there that names an
  // org, a repo or a person belongs to one org and never reaches a review, whichever org it is.
  return generalOnly(out, buildDenylist());
}

/** A PR's title and description as they stood at `before`. A description whose older text GitHub can't show is left out. */
async function wordsAt(gh: Awaited<ReturnType<typeof ghFor>>, repo: string, n: string | number, now: { title: string; body: string | null }, before: string): Promise<{ title: string; body: string }> {
  const [owner, name] = repo.split('/');
  const query = 'query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){userContentEdits(first:100){nodes{editedAt diff}}}}}';
  const [events, edits] = await Promise.all([
    getAll<{ event?: string; created_at?: string; rename?: { from: string } }>(gh, `repos/${repo}/issues/${n}/events?per_page=100`),
    gh(['api', 'graphql', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `n=${n}`]).then((o) => (JSON.parse(o) as { data: { repository: { pullRequest: { userContentEdits: { nodes: { editedAt: string; diff: string | null }[] } | null } } } }).data.repository.pullRequest.userContentEdits?.nodes ?? []),
  ]);
  return { title: titleAt(now.title, events, before), body: bodyAt(now.body ?? '', edits, before) ?? '(description left out: it was edited after this replay\'s cutoff)' };
}

/** A benchmark's answers can be any comment on the PR, so its replay sees none, and the description as first written. */
const BENCH_BEFORE = '1970-01-01T00:00:00.000Z';

/** The prompts and agents an eval ran with, as one hash. */
function promptsHash(here: string): string {
  const hash = createHash('sha256');
  for (const d of ['prompts/lenses', 'prompts/checks', '.claude/agents', '.claude/commands']) for (const f of readdirSync(join(here, d), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort()) hash.update(readFileSync(join(here, d, f)));
  return hash.digest('hex').slice(0, 16);
}

/** What an eval costs, said before it starts. shortcut: one average, from three plan PRs on 2026-12-29 (2.6 to 3 million each); use `sous tokens` figures when cases differ a lot. */
function evalCost(caseRuns: number): string {
  return `${caseRuns} case-runs take about ${caseRuns * 3} million tokens, more for PRs with code.`;
}

/** The cases of a run folder that are not finished. A case the verifier kept nothing in has no draft to write or judge. */
function runLeft(runDir: string, cases: string[]): { id: string; needs: string[] }[] {
  const none = cases.filter((id) => readJson<{ kept?: unknown[] }>(join(runDir, `${id}.verified.json`), {}).kept?.length === 0);
  return evalLeft(cases, [...readdirSync(runDir), ...none.flatMap((id) => [`${id}.json`, `${id}.judge.json`])]);
}

/**
 * Which reviewed files no lens opened, from the lens files given or every one beside the drafts. Null when there is no
 * review to check: no file list from `sous prepare`, no checkout or no lens file. A file the PR deletes can't be opened.
 */
function openedBy(org: string, repo: string, n: string, head: string, given: string[] = []): { reviewed: number; unopened: string[] } | null {
  const name = `${repo.split('/')[1]}-${n}-${head.slice(0, 12)}`;
  const drafts = join(orgDir(org), 'drafts');
  const tree = join(sousHome(), 'cache', repo, '.worktrees', `${n}-${head.slice(0, 12)}`);
  const reviewed = readJson<string[] | null>(join(drafts, `${name}.reviewed.json`), null);
  if (!reviewed || !existsSync(tree)) return null;
  const files = given.length ? given : readdirSync(drafts).filter((f) => f.startsWith(`${name}.lens-`) && f.endsWith('.json')).map((f) => join(drafts, f));
  if (!files.length) return null;
  return { reviewed: reviewed.length, unopened: unopened(reviewed.filter((f) => !isNoise(f) && existsSync(join(tree, f))), files.map((f) => readJson<LensFile>(f, {})), tree) };
}

/** Minutes since a run began. */
function minutesInto(started: string): number {
  if (Number.isNaN(Date.parse(started))) throw new Error('--started takes the run\'s start as an ISO time');
  return (Date.now() - Date.parse(started)) / 60_000;
}

const commands: Record<string, (args: string[]) => Promise<number>> = {
  async init() {
    mkdirSync(meDir(), { recursive: true });
    const path = join(sousHome(), 'config.json');
    if (!existsSync(path)) saveConfig({ orgs: [], paused: false, maxReviewsPerRun: 6, attribution: 'From the AI reviewer', evalBudgetPerDay: 15 });
    await gitInit(meDir());
    print({ home: sousHome() });
    return 0;
  },

  async org(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { account: { type: 'string' }, draft: { type: 'boolean' } } });
    const [sub, org] = positionals;
    if (sub !== 'add' || !org) throw new Error('usage: sous org add <org> [--account <gh login>] [--draft]');
    const account = values.account ?? (await run('gh', ['api', 'user', '--jq', '.login'])).stdout.trim();
    const gh = await ghFor(account);
    const dir = orgDir(org);
    for (const sub of ['rules', 'candidates', 'system', 'examples', 'replay', 'drafts']) mkdirSync(join(dir, sub), { recursive: true });
    const existing = existsSync(join(dir, 'profile.json')) ? loadProfile(org) : null;
    saveProfile({
      org,
      ghAccount: account,
      postingMode: values.draft ? 'draft' : (existing?.postingMode ?? 'post'),
      knowledgeGraph: existing?.knowledgeGraph ?? null,
      ruleSources: existing?.ruleSources ?? [],
      postSuggestions: existing?.postSuggestions ?? false,
      linkHosts: existing?.linkHosts ?? [],
      skills: existing?.skills ?? [],
      ...(existing?.app ? { app: existing.app } : {}),
    });
    ensureCanaries();
    await refreshDenylist(org, account);
    await baseline(org, account);
    const config = loadConfig();
    if (!watchedOrg(config.orgs, org)) saveConfig({ ...config, orgs: [...config.orgs, org] });
    await gitInit(dir);
    await commitMemory(dir, `org add ${org}`);
    print(loadProfile(org));
    return 0;
  },

  /**
   * The org's shared GitHub App, whose bot posts the reviews and checks. `create` registers it (an org owner, once);
   * `join` stores your own key for it in the macOS Keychain and checks that the App is installed. A person runs both.
   */
  async app(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { id: { type: 'string' }, key: { type: 'string' } } });
    const [sub, name] = positionals;
    const usage = 'usage: sous app create <org> | sous app join <org> --id <app id> [--key <file.pem>]';
    if (!name || !['create', 'join'].includes(sub ?? '')) throw new Error(usage);
    const org = watchedOrg(loadConfig().orgs, name);
    if (!org) throw new Error(`${name} is not a watched org; run \`sous org add ${name}\``);
    const profile = loadProfile(org);
    if (sub === 'create') {
      if (profile.app) throw new Error(`${org} already uses the App ${profile.app.slug}`);
      const owner = await get<{ type: string }>(await ghFor(profile.ghAccount), `users/${org}`);
      const made = await createApp(org, owner.type === 'User', (url) => {
        console.error(`Open ${url} and press Create on GitHub. Waiting...`);
        execFile('open', [url], () => {});
      });
      await storeKey(org, made.key);
      print({ org, app: made.slug, id: made.id, next: [`install it: https://github.com/apps/${made.slug}/installations/new`, `then run: ./bin/sous app join ${org} --id ${made.id}`] });
      return 0;
    }
    const id = Number(values.id ?? profile.app?.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error(usage);
    if (values.key) await storeKey(org, keyFromPem(readFileSync(values.key, 'utf8')));
    const app = await findApp(org, id);
    saveProfile({ ...profile, app });
    print({ org, app, bot: `${app.slug}[bot]`, ...(values.key ? { next: `delete ${values.key}: the key is in your Keychain now` } : {}) });
    return 0;
  },

  async due(args) {
    const { values } = parseArgs({ args, options: { org: { type: 'string' }, lock: { type: 'string' }, started: { type: 'string' }, done: { type: 'string', multiple: true } } });
    const config = loadConfig();
    // GitHub org names ignore case; the lock, state and events use config's spelling.
    const only = values.org ? watchedOrg(config.orgs, values.org) : undefined;
    if (values.org && !only) throw new Error(`${values.org} is not a watched org; run \`sous org add ${values.org}\``);
    const started = new Date();
    // A run works through the whole queue, so an hourly schedule still clears a busy hour. Past the budget it takes no
    // more: what it has started must end, and its lock be free, before the next run.
    const minutes = values.started ? minutesInto(values.started) : 0;
    if (minutes >= RUN_BUDGET_MINUTES) {
      print({ take: [], stop: `${Math.round(minutes)} minutes into the run; the next run takes the rest` });
      return 0;
    }
    const out = [];
    for (const org of only ? [only] : config.orgs) {
      // --lock <session>: skip an org another run is still working on.
      if (values.lock) {
        const lock = takeLock(org, values.lock, started);
        if (!lock.ok) {
          out.push({ org, locked: `another run (session ${lock.heldBy}) has held this org since ${lock.since}`, due: [], skipped: [] });
          continue;
        }
      }
      const profile = loadProfile(org);
      // Preflight: an org whose gh account can't sign in is blocked for this run, never guessed at.
      let gh: Awaited<ReturnType<typeof ghFor>>;
      let me: string;
      try {
        gh = await ghFor(profile.ghAccount);
        me = await whoami(gh);
      } catch (e) {
        const message = (e as Error).message;
        // A rate limit clears by itself; a sign-in needs a person.
        const limited = /rate limit|HTTP 429/i.test(message);
        const why = `gh account ${profile.ghAccount} is ${limited ? 'rate limited by GitHub, try next run' : 'not signed in'}: ${message.slice(0, 200)}`;
        logEvent(org, 'blocked', { why, cause: limited ? 'rate-limit' : 'sign-in' });
        out.push({ org, blocked: why, paused: isPaused(config, org), postingMode: profile.postingMode, due: [], skipped: [] });
        continue;
      }
      if (values.lock) await sweepChecks(profile);
      const { due, skipped, rebased } = await findDue(gh, profile, loadState(org), me);
      for (const s of skipped) logEvent(org, 'skipped', s);
      // A rebase that changes nothing: record the new head, no review needed.
      if (rebased.length) {
        const state = loadState(org);
        for (const r of rebased) {
          const pr = state.prs[r.pr];
          if (pr) state.prs[r.pr] = { ...pr, head: r.head, ...(r.mergeBase ? { mergeBase: r.mergeBase } : {}) };
          logEvent(org, 'rebase-skip', r);
        }
        saveState(org, state);
      }
      out.push({ org, paused: isPaused(config, org), postingMode: profile.postingMode, due, skipped });
    }
    // `--done`: PRs this run already took, whatever came of them, so a skipped or failed one is not taken again.
    const done = new Set((values.done ?? []).map((k) => k.toLowerCase()));
    print({ parallel: config.maxReviewsPerRun, take: takeOrder(out, done), orgs: out.map(({ due, ...o }) => ({ ...o, due: due.length })) });
    return 0;
  },

  /** Records a hand review (`/review <link>`), so `sous post` may post on a PR that never asked. Main session only. */
  async ask(args) {
    const [org, rawRepo, n] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous ask <org> <owner/repo> <number>');
    const watched = watchedOrg(loadConfig().orgs, org);
    if (!watched || !repo.toLowerCase().startsWith(`${watched.toLowerCase()}/`)) throw new Error(`${repo} is not in a watched org`);
    askByHand(watched, prKey(repo, Number(n)));
    print({ asked: prKey(repo, Number(n)) });
    return 0;
  },

  /** Releases the run lock `sous due --lock` took, when this session holds it. */
  /**
   * Claims one PR for this session's review; exits 3 when another session is reviewing it. With `--started`, a run's
   * claim is refused past the run's time (exit 5) or while it already has `maxReviewsPerRun` going (exit 6), so both
   * limits hold whatever the prompt says.
   */
  async 'pr-lock'(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { started: { type: 'string' } } });
    const [org, rawRepo, n, session] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !session) throw new Error('usage: sous pr-lock <org> <owner/repo> <number> <session id> [--started <run start ISO time>]');
    const key = prKey(repo, Number(n));
    if (values.started) {
      const minutes = minutesInto(values.started);
      if (minutes >= RUN_BUDGET_MINUTES) {
        print({ pr: key, ok: false, stop: `${Math.round(minutes)} minutes into the run; the next run takes the rest` });
        return 5;
      }
      const max = loadConfig().maxReviewsPerRun;
      if (prLocksHeld(org, session, key) >= max) {
        print({ pr: key, ok: false, full: `${max} reviews are going; claim this one when one of them is done` });
        return 6;
      }
    }
    const lock = takePrLock(org, key, session);
    print({ pr: key, ...lock });
    return lock.ok ? 0 : 3;
  },

  /** Frees a PR this session claimed. */
  async 'pr-unlock'(args) {
    const [org, rawRepo, n, session] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !session) throw new Error('usage: sous pr-unlock <org> <owner/repo> <number> <session id>');
    const key = prKey(repo, Number(n));
    const released = releasePrLock(org, key, session);
    // A review that voted has ended its check already; one that stopped early has not.
    if (released) await cancelCheck(loadProfile(org), repo, Number(n));
    print({ pr: key, released });
    return 0;
  },

  /** Points the guard at the one org this session reviews; `--clear` lifts it. */
  async focus(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { clear: { type: 'boolean' } } });
    if (values.clear) {
      const [session] = positionals;
      if (!session) throw new Error('usage: sous focus --clear <session id>');
      rmSync(focusPath(session), { force: true });
      print({ session, focus: null });
      return 0;
    }
    const [org, session] = positionals;
    if (!org || !session) throw new Error('usage: sous focus <org> <session id> | sous focus --clear <session id>');
    const watched = watchedOrg(loadConfig().orgs, org);
    if (!watched) throw new Error(`${org} is not an org Sous watches`);
    writeJson(focusPath(session), { org: watched, at: new Date().toISOString() });
    print({ session, focus: watched });
    return 0;
  },

  async unlock(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { learn: { type: 'boolean' } } });
    const [org, session] = positionals;
    if (!org || !session) throw new Error('usage: sous unlock <org> <session> [--learn]');
    print({ org, released: releaseLock(org, session, values.learn ? 'learn' : 'run') });
    return 0;
  },

  /**
   * Claims an org's learning round, which runs after its run lock is free; exits 3 when another session is still
   * learning. With `--every <hours>` (scheduled runs) it also exits 3 when the last such round began less than that
   * long ago, and prints `since`: the time that round began, which this one covers from.
   */
  async 'learn-lock'(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { every: { type: 'string' } } });
    const [org, session] = positionals;
    const every = Number(values.every ?? 0);
    if (!org || !session || !(every >= 0)) throw new Error('usage: sous learn-lock <org> <session> [--every <hours>]');
    const last = values.every === undefined ? null : learnDue(org, every);
    if (last && !last.due) {
      print({ org, ok: false, notDue: `the last round began at ${last.since}; the next covers this run too` });
      return 3;
    }
    const lock = takeLock(org, session, new Date(), 'learn');
    if (lock.ok && last) recordLearnRound(org);
    print({ org, ...lock, ...(last ? { since: last.since } : {}) });
    return lock.ok ? 0 : 3;
  },

  /** Read-only checkout of the PR head. Nothing in it is ever run. */
  async checkout(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { since: { type: 'string' }, replay: { type: 'boolean' }, before: { type: 'string' } } });
    const [org, rawRepo, n, head, baseArg] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !head || !baseArg) throw new Error('usage: sous checkout <org> <owner/repo> <number> <head> <base> [--since <reviewed head>] [--replay [--before <iso>]]');
    const profile = loadProfile(org);
    const { stdout: token } = await run('gh', ['auth', 'token', '--user', profile.ghAccount]);
    const env = { ...process.env, GH_TOKEN: token.trim() };
    // `due` read the PR at run start: it may have merged since, or been retargeted when its parent branch went.
    // A replay case is a PR as it was, usually merged since: use its own head and base, never the live PR.
    const live = values.replay ? null : await get<{ state: string; merged_at: string | null; base: { ref: string }; head: { sha: string } }>(await ghFor(profile.ghAccount), `repos/${repo}/pulls/${n}`);
    if (live && live.state !== 'open') {
      print({ stop: live.merged_at ? 'merged' : 'closed', at: live.merged_at });
      return 3;
    }
    // A push between `due` and here: stop before the lenses, the first paid stage, as a head check would later.
    if (live && !sameHead(live.head.sha, head)) {
      logEvent(org, 'moved', { pr: prKey(repo, Number(n)), head, now: live.head.sha, stage: 'checkout' });
      print({ moved: true, now: live.head.sha });
      return 4;
    }
    const retargetedFrom = live && live.base.ref !== baseArg ? baseArg : undefined;
    let base = live?.base.ref ?? baseArg;
    const clone = join(sousHome(), 'cache', repo);
    if (!existsSync(clone)) {
      mkdirSync(join(clone, '..'), { recursive: true });
      await run('gh', ['repo', 'clone', repo, clone, '--', '--filter=blob:none', '--no-checkout', '-q'], { env });
    }
    // Fetches, and the blobs a partial clone downloads on demand, ask git's credential helper. The global
    // one is often the macOS keychain, which opens a password window per fetch; this clone uses gh's token.
    await run('git', ['config', '--local', '--unset-all', 'credential.helper'], { cwd: clone }).catch(() => undefined);
    await run('git', ['config', '--local', '--add', 'credential.helper', ''], { cwd: clone });
    await run('git', ['config', '--local', '--add', 'credential.helper', '!gh auth git-credential'], { cwd: clone });
    // A PR's .lfsconfig can name any download server, and a required filter with no git-lfs installed fails the
    // checkout: LFS files stay the small pointer files git stores.
    for (const [k, v] of [['smudge', ''], ['process', ''], ['required', 'false']]) await run('git', ['config', '--local', `filter.lfs.${k}`, v!], { cwd: clone });
    await fetchLocked(() => run('git', fetchArgs(n, !values.replay), { cwd: clone, env }), clone);
    if (values.replay && !SHA.test(base) && !(await run('git', ['rev-parse', '-q', '--verify', `refs/remotes/origin/${base}`], { cwd: clone }).then(() => true, () => false))) {
      // A replay case's stacked base branch is deleted once it merges; its last head lives on as its own PR's ref.
      const [owner] = repo.split('/');
      const parent = (await get<{ number: number; head: { sha: string } }[]>(await ghFor(profile.ghAccount), `repos/${repo}/pulls?head=${encodeURIComponent(`${owner}:${base}`)}&state=all&per_page=1`))[0];
      if (!parent) throw new Error(`base ${base} is gone and no PR had it as its head; can't replay this case`);
      await run('git', ['fetch', '-q', 'origin', `pull/${parent.number}/head`], { cwd: clone, env });
      await run('git', ['update-ref', `refs/remotes/origin/${base}`, parent.head.sha], { cwd: clone });
    }
    if (values.replay) {
      // A force push since took the case's head off the PR, and a benchmark's base is a commit: GitHub still serves both by sha.
      for (const sha of [head, base].filter((s) => SHA.test(s))) await run('git', ['fetch', '-q', 'origin', sha], { cwd: clone, env }).catch(() => undefined);
      // The base as it was: today's holds the rules and decisions written since, some of them because of this PR.
      const then = SHA.test(base) ? base : values.before ? (await run('git', ['rev-list', '-1', '--first-parent', `--before=${values.before}`, `refs/remotes/origin/${base}`], { cwd: clone })).stdout.trim() : '';
      if (then) {
        base = `sous-replay/${then.slice(0, 12)}`;
        // Git reads `origin/<name>` from here too, and a `fetch --prune` by another run leaves it alone.
        await run('git', ['update-ref', `refs/origin/${base}`, then], { cwd: clone });
      }
    }
    const tree = join(clone, '.worktrees', `${n}-${head.slice(0, 12)}`);
    // A checkout made before AI-config folders were excluded is rebuilt.
    if (existsSync(tree) && AI_CONFIG.some((p) => existsSync(join(tree, p)))) await run('git', ['worktree', 'remove', '--force', tree], { cwd: clone });
    if (!existsSync(tree)) {
      // The PR head's .claude/, .mcp.json and similar never reach an agent's working folder.
      // Their changes are still reviewed from the diff, and their base copies are read with git show.
      await run('git', ['worktree', 'add', '-q', '--no-checkout', '--detach', tree, head], { cwd: clone, env });
      await run('git', ['sparse-checkout', 'set', '--no-cone', ...sparsePatterns()], { cwd: tree });
      await run('git', ['checkout', '-q', '--detach', head], { cwd: tree });
    }
    const { stdout: changedNames } = await run('git', ['diff', '--name-only', `origin/${base}...${head}`], { cwd: clone, env });
    const { stdout: baseFiles } = await run('git', ['ls-tree', '-r', '--name-only', `origin/${base}`], { cwd: clone });
    const conventions = conventionsFor(baseFiles.split('\n').filter(Boolean), changedNames.split('\n').filter(Boolean));
    const ruleSources = profile.ruleSources.filter((s) => s.startsWith(`${repo}:`)).map((s) => s.slice(repo.length + 1).replace(/\/$/, ''));
    await prefetchBase(run, clone, base, [...conventions, ...AI_CONFIG, ...ruleSources], env);
    const { stdout: diff } = await run('git', ['diff', '-U0', '--no-ext-diff', `origin/${base}...${head}`], { cwd: clone, maxBuffer: 256 * 1024 * 1024 });
    // The whole diff, exactly as git prints it, for lenses to read; the context file points to it.
    const gitDiff = async (from: string) => (await run('git', ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', `origin/${base}...${from}`], { cwd: clone, env, maxBuffer: 256 * 1024 * 1024 })).stdout;
    const full = await gitDiff(head);
    let scope: { changed: string[]; unchanged: string[]; carried?: string[] } | { full: true } | undefined;
    const stem = join(orgDir(org), 'drafts', `${repo.split('/')[1]}-${n}-${head.slice(0, 12)}`);
    mkdirSync(join(orgDir(org), 'drafts'), { recursive: true });
    const git = async (...a: string[]) => (await run('git', ['-c', 'core.quotePath=false', ...a], { cwd: clone, env, maxBuffer: 256 * 1024 * 1024 })).stdout;
    const names = (out: string) => out.split('\n').filter(Boolean);
    let mergeOnly = false;
    let resolutionDiffFile: string | undefined;
    if (values.since) {
      const since = values.since;
      // Incremental: only files whose own patch changed since the reviewed head; a base merge alone changes none.
      const before = await run('git', ['fetch', '-q', 'origin', since], { cwd: clone, env }).then(() => gitDiff(since)).catch(() => null);
      if (before === null) scope = { full: true };
      else {
        // Main editing the base side of a PR file changes its patch but not the PR's copy: such a file is not new work.
        const touched = await git('diff', '--name-only', '--no-renames', since, head).then((o) => new Set(names(o)), () => undefined);
        scope = changedPatches(before, full, touched);
        // The PR's own commits in the range. When every one is a merge, the author's work is the conflict
        // resolutions alone, which `--remerge-diff` shows; the merged branch's edits are not the PR's.
        const own = await git('rev-list', '--parents', `${since}..${head}`, `^origin/${base}`).then(names, () => []);
        if (own.length && own.every((l) => l.split(' ').length > 2)) {
          mergeOnly = true;
          const resolution = await Promise.all(own.map((l) => git('show', '--remerge-diff', '--format=', l.split(' ')[0]!)))
            .then((parts) => parts.join(''), () => null);
          if (resolution !== null) {
            resolutionDiffFile = `${stem}.since-${since.slice(0, 12)}.resolution.diff`;
            writeFileSync(resolutionDiffFile, resolution);
            const resolved = new Set(filesIn(resolution));
            const all = [...scope.changed, ...scope.unchanged];
            scope = { changed: all.filter((f) => resolved.has(f)), unchanged: all.filter((f) => !resolved.has(f)) };
          }
        }
        // Files an earlier run's 40-file cap left unread (`sous plan` records them) join this review while the PR still changes them.
        const unread = readJson<Record<string, { head: string; files: string[]; prev: string[] }>>(join(orgDir(org), 'unreviewed.json'), {});
        const entry = Object.entries(unread).find(([k]) => k.toLowerCase() === prKey(repo, Number(n)).toLowerCase())?.[1];
        const carried = (entry ? (entry.head === head ? entry.prev : entry.files) : []).filter((f) => (scope as { unchanged: string[] }).unchanged.includes(f));
        if (carried.length) scope = { changed: [...scope.changed, ...carried], unchanged: scope.unchanged.filter((f) => !carried.includes(f)), carried };
      }
    }
    const keep = scope && 'changed' in scope ? new Set(scope.changed) : null;
    // Lockfiles and generated output stay out of what lenses read; the context file lists them by name.
    const shown = full
      .split(/^(?=diff --git )/m)
      .filter((p) => {
        const name = /^diff --git a\/.+? b\/(.+)$/m.exec(p)?.[1] ?? '';
        return !isNoise(name) && (!keep || keep.has(name));
      })
      .join('');
    // A checkout of the same head with another scope (a reply-judge's full one) must never overwrite the review's.
    const sinceStem = keep ? `${stem}.since-${values.since!.slice(0, 12)}` : stem;
    const diffFile = `${sinceStem}.diff`;
    writeFileSync(diffFile, shown);
    const extra: Record<string, unknown> = {};
    if (keep && keep.size === 0) {
      // Nothing the PR owns changed since the last review. This file stands in for a verifier result with
      // nothing kept, so `sous mark --verified` can record the head without a review being run for it.
      const nothingNew = `${sinceStem}.nothing-new.json`;
      writeJson(nothingNew, { kept: [], dropped: [], nothingNew: { since: values.since, head } });
      extra.nothingNew = nothingNew;
    }
    if (keep && keep.size) {
      const changed = [...keep].filter((f) => !isNoise(f));
      const ancestor = await run('git', ['merge-base', '--is-ancestor', values.since!, head], { cwd: clone }).then(() => true, () => false);
      // The reviewed head with today's base merged in: against it, the head shows only what the author did since.
      // Against the reviewed head itself, a merge of the base shows the base's own edits to the PR's files too.
      const [baseThen, baseNow] = await Promise.all([values.since!, head].map((h) => git('merge-base', `origin/${base}`, h).then((o) => o.trim(), () => '')));
      const merged = ancestor && baseNow && baseThen !== baseNow;
      const synthetic = merged ? await git('merge-tree', '--write-tree', values.since!, baseNow!).then((o) => o.split('\n')[0]!.trim(), () => null) : null;
      const counts = async (...range: string[]) => new Map(parseNumstat(await git('diff', '--numstat', '--no-renames', ...range, '--', ...keep)).map((r) => [r.path, r]));
      const increment = await counts(synthetic ?? values.since!, head).catch(() => new Map());
      // A merge that conflicts has no such tree: for a file the base swelled, the PR's own diff is the smaller true picture.
      const own = merged && !synthetic ? await counts(`origin/${base}...${head}`).catch(() => new Map()) : new Map();
      const size = (r?: { added: number; deleted: number }) => (r ? r.added + r.deleted : 0);
      const useOwn = new Set(changed.filter((f) => own.has(f) && size(own.get(f)) < size(increment.get(f))));
      extra.sinceNumstat = [...keep].flatMap((f) => {
        const r = useOwn.has(f) ? own.get(f) : increment.get(f);
        return r ? [{ file: f, added: r.added, deleted: r.deleted }] : [];
      });
      if (merged) extra.baseMergedInRange = true;
      if (changed.length && ancestor) {
        const sinceDiffFile = `${sinceStem}.increment.diff`;
        const rest = changed.filter((f) => !useOwn.has(f));
        const parts = [rest.length ? await git('diff', '--no-ext-diff', synthetic ?? values.since!, head, '--', ...rest) : '', useOwn.size ? await git('diff', '--no-ext-diff', `origin/${base}...${head}`, '--', ...useOwn) : ''];
        writeFileSync(sinceDiffFile, parts.join(''));
        extra.sinceDiffFile = sinceDiffFile;
      } else if (changed.length) {
        extra.sinceDiffSkipped = `${values.since!.slice(0, 12)} is not an ancestor of ${head.slice(0, 12)} (force push or rebase), so diffFile holds the whole-PR patch of the changed files`;
      }
    }
    if (mergeOnly) Object.assign(extra, { mergeOnly: true, ...(resolutionDiffFile ? { resolutionDiffFile } : {}) });
    // The resolutions are the whole increment of a merge-only push, so they are its size too.
    if (resolutionDiffFile && keep?.size) extra.sinceNumstat = [...diffSizes(readFileSync(resolutionDiffFile, 'utf8'))].map(([file, r]) => ({ file, ...r }));
    // The PR's own files with their counts, from the range the diff file uses: never the head against today's base tip.
    const files = parseNumstat(await git('diff', '--numstat', '--no-ext-diff', `origin/${base}...${head}`));
    const checkoutFile = `${sinceStem}.checkout.json`;
    const out = { checkoutFile, tree, diffFile, ...(scope ? { scope } : {}), ...extra, files, baseRef: `origin/${base}`, ...(retargetedFrom ? { baseRetargetedFrom: retargetedFrom } : {}), readInstructionsWith: `git -C ${clone} show origin/${base}:<path>`, baseConventions: conventions, excludedFromCheckout: AI_CONFIG, hiddenCharacters: hiddenInDiff(diff) };
    // The whole output, for an agent to read as it is: a hand-off retyped by a model loses fields.
    writeJson(checkoutFile, out);
    print(out);
    return 0;
  },

  /** Changed paths whose CODEOWNERS owners nobody asked to review, read from the base branch. */
  async owners(args) {
    const [org, rawRepo, n, base] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !base) throw new Error('usage: sous owners <org> <owner/repo> <number> <base>');
    const gh = await ghFor(loadProfile(org).ghAccount);
    const clone = join(sousHome(), 'cache', repo);
    let text = '';
    let source = '';
    for (const p of CODEOWNERS_PATHS) {
      try {
        text = execFileSync('git', ['show', `origin/${base}:${p}`], { cwd: clone, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        source = p;
        break;
      } catch {
        // Not at this path; GitHub reads the next one.
      }
    }
    if (!source) {
      print({ codeowners: null, unowned: [] });
      return 0;
    }
    const files = (await getAll<{ filename: string }>(gh, `repos/${repo}/pulls/${n}/files?per_page=100`)).map((f) => f.filename);
    const req = await get<{ users: { login: string }[]; teams: { slug: string }[] }>(gh, `repos/${repo}/pulls/${n}/requested_reviewers`);
    const reviewers = (await getAll<{ user: { login: string } | null; state?: string }>(gh, `repos/${repo}/pulls/${n}/reviews?per_page=100`)).flatMap((r) => (r.user && r.state !== 'PENDING' ? [r.user.login] : []));
    const me = await whoami(gh);
    // GitHub drops a team from the request once one of its members reviews. Sous can read only its own account's teams.
    const myTeams = reviewers.some((u) => u.toLowerCase() === me.toLowerCase())
      ? (await getAll<{ slug: string; organization: { login: string } }>(gh, 'user/teams?per_page=100')).filter((t) => t.organization.login.toLowerCase() === repo.split('/')[0]!.toLowerCase()).map((t) => t.slug)
      : [];
    print({ codeowners: source, unowned: unownedChanges(parseCodeowners(text), files, { users: [...req.users.map((u) => u.login), ...reviewers], teams: [...req.teams.map((t) => t.slug), ...myTeams] }) });
    return 0;
  },

  /** The installed convention skills (org profile `skills`) whose paths the PR touches, with their files. */
  async skills(args) {
    const [org, rawRepo, n] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous skills <org> <owner/repo> <number>');
    const profile = loadProfile(org);
    const gh = await ghFor(profile.ghAccount);
    const files = (await getAll<{ filename: string }>(gh, `repos/${repo}/pulls/${n}/files?per_page=100`)).map((f) => f.filename);
    print(profile.skills.filter((s) => scopeMatches(s.paths, files)).map((s) => ({ name: s.name, file: findSkill(s.name) })));
    return 0;
  },

  /**
   * The PR's own words (title, body, reviews, comments) with hidden text removed, for the
   * lenses' `.pr-text.md`. Replay passes --before and --exclude so the answers stay out.
   */
  async prtext(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { before: { type: 'string' }, exclude: { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' } } });
    const [org, rawRepo, n] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous prtext <org> <owner/repo> <number> [--before <iso>] [--exclude <login>] [--out <file in the org drafts folder>]');
    const drafts = join(orgDir(org), 'drafts');
    if (values.out !== undefined && !resolve(values.out).startsWith(`${resolve(drafts)}${sep}`)) throw new Error(`--out must be a file in ${drafts}`);
    const gh = await ghFor(loadProfile(org).ghAccount);
    type C = { id?: number; in_reply_to_id?: number; state?: string; updated_at?: string; reactions?: { total_count: number }; user: { login: string } | null; body: string | null; created_at?: string; submitted_at?: string; path?: string; line?: number | null };
    const live = await get<{ title: string; body: string | null; labels: { name: string }[] }>(gh, `repos/${repo}/pulls/${n}`);
    const pull = values.before ? { ...live, ...(await wordsAt(gh, repo, n, live, values.before)) } : live;
    const keep = (c: C) => visibleAt(c, values.before, values.exclude);
    const reviews = await getAll<C>(gh, `repos/${repo}/pulls/${n}/reviews?per_page=100`);
    const sources: [string, C[]][] = [
      ['Conversation', await getAll<C>(gh, `repos/${repo}/issues/${n}/comments?per_page=100`)],
      ['Review bodies', reviews.filter((r) => r.body)],
      ['Inline comments', await getAll<C>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`)],
    ];
    let removed = 0;
    const clean = (t: string | null): string => {
      const r = stripHidden(plainBadges(t ?? ''));
      removed += r.removed;
      return r.text.trim();
    };
    // A bot's collapsed machine text (prompts for agents, its own analysis, file lists) is no point about the PR.
    let boilerplate = 0;
    const lean = (c: C): string | null => {
      if (!c.user?.login.endsWith('[bot]') && !hasMarker(c.body)) return c.body;
      const r = dropBotBoilerplate(c.body ?? '');
      boilerplate += r.removed;
      return r.text;
    };
    if (values.json) {
      // Every comment and review with ids, for the signal collector: one sous call instead of bare gh api reads.
      const pick = (c: C) => ({ id: c.id, user: c.user?.login ?? 'ghost', inReplyTo: c.in_reply_to_id, state: c.state, at: c.created_at ?? c.submitted_at, updatedAt: c.updated_at, path: c.path, line: c.line, reactions: c.reactions?.total_count ?? 0, sous: hasMarker(c.body), body: clean(c.body) });
      print({ conversation: sources[0]![1].filter(keep).map(pick), reviews: reviews.filter(keep).map(pick), inline: sources[2]![1].filter(keep).map(pick), hiddenRemoved: removed });
      return 0;
    }
    const parts = [`# ${clean(pull.title)}`, `Labels: ${pull.labels.map((l) => l.name).join(', ') || 'none'}`, clean(pull.body) || '(no description)'];
    for (const [heading, items] of sources) {
      const shown = items.filter(keep);
      if (shown.length) parts.push(`## ${heading}`, ...shown.map((c) => `- ${c.id ? `[${c.id}${c.in_reply_to_id ? ` reply to ${c.in_reply_to_id}` : ''}] ` : ''}${c.user?.login ?? 'ghost'}${c.path ? ` on ${c.path}:${c.line ?? '?'}` : ''}${hasMarker(c.body) ? ' (Sous)' : ''}: ${clean(lean(c)).replace(/\n/g, '\n  ')}`));
    }
    if (boilerplate) parts.push(`Bot boilerplate removed: ${boilerplate} collapsed block(s).`);
    parts.push(`Hidden content removed: ${removed} item(s).`);
    const text = parts.join('\n\n');
    if (values.out !== undefined) {
      // The lenses' pr-text file, written here so no agent retypes hundreds of lines of it.
      mkdirSync(drafts, { recursive: true });
      writeFileSync(resolve(values.out), `${text}\n`);
      print({ file: resolve(values.out), lines: text.split('\n').length, hiddenRemoved: removed });
    } else console.log(text);
    return 0;
  },

  /**
   * The only way a review leaves the machine. Adopts an earlier post on the same head, checks every
   * finding's quotes against the real files, drops points Sous already made, allows one repair limited
   * to line, side, path and quote, then posts and gives back a review request the post consumed.
   */
  async post(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { repair: { type: 'string' } } });
    const [file] = positionals;
    if (!file) throw new Error('usage: sous post <draft.json> [--repair <corrections.json>]');
    const draft = JSON.parse(readFileSync(file, 'utf8')) as Draft & { repaired?: boolean };
    // A review whose verifier kept a major gets the adversarial round before it posts. Checked only when the
    // verifier's file sits beside the draft, as it does for every real review: a hand-made draft or an eval's has none.
    const stem = join(dirname(file), `${draft.repo.split('/')[1]}-${draft.number}-${draft.head.slice(0, 12)}`);
    const major = (readJson<{ kept?: { severity?: string }[] }>(`${stem}.verified.json`, {}).kept ?? []).some((k) => k.severity === 'major' || k.severity === 'critical');
    const risk = readJson<{ risk?: number }>(`${stem}.plan.json`, {}).risk ?? 0;
    if (existsSync(`${stem}.verified.json`) && !existsSync(`${stem}.lens-breaker2.json`) && (major || risk >= 40)) {
      const problems = [`${major ? 'the verifier kept a major' : `the plan's risk is ${risk}`} and the adversarial round (review.md step 5a) has not run for this head: run it, then post`];
      logEvent(draft.org, 'lint-refused', { pr: prKey(draft.repo, draft.number), problems });
      throw new LintError(problems);
    }
    // Someone who did not write the comments reads them first: once posted, an unclear one has already cost the author.
    const check = readJson<{ rewrite?: { id?: string }[] } | null>(`${stem}.check.json`, null);
    if (existsSync(`${stem}.verified.json`) && draft.findings.length && !Array.isArray(check?.rewrite)) {
      const problems = [`no draft check at ${stem}.check.json (review.md step 7): run the review-judge on the draft, then post`];
      logEvent(draft.org, 'lint-refused', { pr: prKey(draft.repo, draft.number), problems });
      throw new LintError(problems);
    }
    const config = loadConfig();
    const profile = loadProfile(draft.org);
    const pending = isPaused(config, draft.org) || profile.postingMode === 'draft';
    const gh = await ghFor(profile.ghAccount);
    const me = await whoami(gh);
    // Only its author sees a pending review, so drafts stay under your account.
    const bot = pending ? null : await botFor(profile, draft.repo);
    const poster = bot?.login ?? me;
    const attribution = attributionOf(config, profile, bot);
    const state = loadState(draft.org);
    const key = keyIn(state, prKey(draft.repo, draft.number));
    const prev = state.prs[key] ?? emptyPr(draft.head);
    const leaves = reviewLeaves(draft.org, draft.repo, draft.number, draft.head, prev);

    const reviews = await getAll<{ id: number; user: { login: string } | null; commit_id: string; state?: string }>(gh, `repos/${draft.repo}/pulls/${draft.number}/reviews?per_page=100`);
    const blocking = reviews.find((r) => r.user?.login === poster && r.state === 'PENDING');
    if (blocking && !pending) throw new Error(`${bot ? "the bot's" : 'your'} pending review ${blocking.id} on ${key} blocks posting (GitHub allows one per person); submit or delete it, then run sous post again`);
    const pull = await get<{ base: { ref: string }; head: { sha: string }; state: string; user: { login: string } }>(gh, `repos/${draft.repo}/pulls/${draft.number}`);
    // A post whose response was lost already exists, on this head or on the one a push since then gave the PR: adopt it instead of posting twice.
    for (const r of reviews) {
      if (r.user?.login !== poster || (r.commit_id !== draft.head && r.commit_id !== pull.head.sha) || prev.reviewIds.includes(r.id)) continue;
      // A lost post makes top-level comments only; a Sous reply carries the same marker but is never one.
      const comments = (await get<{ id: number; body: string; in_reply_to_id?: number }[]>(gh, `repos/${draft.repo}/pulls/${draft.number}/reviews/${r.id}/comments?per_page=100`)).filter((c) => !c.in_reply_to_id && !prev.replyIds.includes(c.id));
      // A teammate's Sous posts from the same bot on the same head: only the attribution says whose review it is.
      if (!comments.some((c) => c.body.includes(marker(draft.head)) && (!bot || c.body.includes(`_${attribution}_`)))) continue;
      state.prs[key] = { ...prev, head: draft.head, reviewedAt: new Date().toISOString(), reviewIds: [...prev.reviewIds, r.id], commentIds: [...prev.commentIds, ...comments.map((c) => c.id)], ...leaves };
      saveState(draft.org, state);
      logEvent(draft.org, 'adopted', { pr: key, head: draft.head, reviewId: r.id, comments: comments.length });
      await finishCheck(profile, draft.repo, draft.number, draft.head, state.prs[key]!.reviewIds, { comments: comments.length, severe: r.state === 'CHANGES_REQUESTED', reviewId: r.id });
      print({ pr: key, adopted: r.id });
      return 0;
    }

    const live = await getAll<{ filename: string; patch?: string }>(gh, `repos/${draft.repo}/pulls/${draft.number}/files?per_page=100`);
    const ownPr = pull.user.login === me;
    // The recipient is fixed by code, never by the draft: a watched org, an open PR, and one Sous already reviewed, Sivantha asked for by hand, or that asks for Sivantha's review by name or through a team.
    if (!watchedOrg(config.orgs, draft.org) || !draft.repo.toLowerCase().startsWith(`${draft.org.toLowerCase()}/`)) throw new Error(`${draft.repo} is not in a watched org; not posting`);
    if (pull.state !== 'open') throw new Error(`${key} is ${pull.state}; not posting`);
    const asked = async () => {
      const teams = await getAll<{ slug: string; organization: { login: string } }>(gh, 'user/teams?per_page=100');
      if (askedYou(await get<{ users: { login: string }[]; teams: { slug: string }[] }>(gh, `repos/${draft.repo}/pulls/${draft.number}/requested_reviewers`), me, draft.org, teams)) return true;
      // GitHub drops a request once it is answered (a hand review of yours): the timeline still has it.
      return askedEver(await getAll<Parameters<typeof askedEver>[0][number]>(gh, `repos/${draft.repo}/issues/${draft.number}/timeline?per_page=100`), me, draft.org, teams);
    };
    if (!ownPr && !state.prs[key] && !askedByHand(draft.org, key) && !(await asked())) throw new Error(`${key} never asked for your review, by name or through your teams, and isn't yours; not posting`);
    const clone = join(sousHome(), 'cache', draft.repo);
    if (!existsSync(clone)) throw new Error(`no clone at ${clone}; run sous checkout first`);
    const git = (...a: string[]): string | null => {
      try {
        return execFileSync('git', a, { cwd: clone, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        return null;
      }
    };
    // A push during the review never throws it away. The comments go on the head that was read, or on the PR's new
    // head when a force push dropped that one, and points about files the push changed wait for the next review.
    const move = pull.head.sha === draft.head ? null : await moveOf(profile, draft.repo, pull.base.ref, draft.head, pull.head.sha);
    const at = move?.rewritten ? pull.head.sha : draft.head;
    const reviewedBase = git('merge-base', `origin/${pull.base.ref}`, draft.head)?.trim();
    const base = at === draft.head ? reviewedBase : git('merge-base', `origin/${pull.base.ref}`, at)?.trim();
    // GitHub's file list is the new head's; comments on the reviewed head anchor to that head's own diff.
    const files = move && !move.rewritten ? diffFiles(git('-c', 'core.quotePath=false', 'diff', '--no-ext-diff', `origin/${pull.base.ref}...${at}`) ?? '') : live;
    const tree = (git('-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', at) ?? '').split('\n').filter(Boolean);
    const read = (side: 'RIGHT' | 'LEFT', path: string): string[] | null => {
      const sha = side === 'LEFT' ? base : at;
      let text = sha ? git('show', `${sha}:${path}`) : null;
      // Rule files are listed and read at the base tip (checkout's baseConventions); one added after the branch was cut is only there.
      if (text === null && side === 'LEFT') text = git('show', `origin/${pull.base.ref}:${path}`);
      return text === null ? null : text.split('\n');
    };

    let findings = draft.findings;
    const repairing = values.repair !== undefined;
    if (repairing) {
      if (draft.repaired) throw new Error('this draft was repaired once already; Sous allows one repair');
      findings = applyCorrections(findings, JSON.parse(readFileSync(values.repair!, 'utf8')) as Correction[]);
      writeJson(file, { ...draft, findings, repaired: true });
    }
    const checked = verifyEvidence(findings, { files, tree, read });
    const touched = new Set(move?.touched ?? []);
    const nowHas = (q: { path: string; line: number; quote: string }) => {
      const text = git('show', `${pull.head.sha}:${q.path}`)?.split('\n');
      return !!text && locate(text, q.line, q.quote) !== null;
    };
    // On a file the push changed, or resting on a line it changed elsewhere: the push may have fixed it.
    const later = new Set(checked.findings.flatMap((f, i) => (touched.has(completePath(f.path, tree) ?? f.path) || (f.evidence ?? []).some((q) => q.side !== 'LEFT' && touched.has(q.path) && !nowHas(q)) ? [i] : [])));
    if (move) logEvent(draft.org, 'moved', { pr: key, head: draft.head, now: pull.head.sha, stage: 'post', ...(move.rewritten ? { rewritten: true } : {}), leftForNext: [...later].map((i) => findings[i]!.id ?? `#${i}`) });
    const problemsNow = checked.problems.filter((p) => !later.has(p.index));
    const failing = new Set(problemsNow.map((p) => p.index));
    if (failing.size && !repairing) {
      const problems = problemsNow.map((p) => `#${p.index} ${p.problem}`);
      logEvent(draft.org, 'lint-refused', { pr: key, problems });
      throw new LintError([...problems, 'fix with one `sous post <draft> --repair <corrections.json>`: [{index, target: anchor|evidence|counterEvidence, item?, field: line|side|path|quote, value}]']);
    }
    // Points Sous already made on this PR are not made again.
    const existing = (await getAll<{ id: number; path: string; line: number | null; body: string }>(gh, `repos/${draft.repo}/pulls/${draft.number}/comments?per_page=100`)).filter((c) => hasMarker(c.body));
    const keep = checked.findings.filter((f, i) => !failing.has(i) && !later.has(i) && !existing.some((e) => isDuplicate(f, e)));
    const dropped = checked.findings.length - later.size - keep.length;
    if (dropped) logEvent(draft.org, 'dropped', { pr: key, failing: [...failing], duplicates: dropped - failing.size });
    // A blocker a teammate's Sous already posted is not said twice, but it still counts in this vote.
    const blockers = checked.findings.filter((f, i) => !failing.has(i) && !later.has(i) && (f.severity === 'critical' || f.severity === 'major'));
    const severe = blockers.length > 0;
    const teammateBlock = !!bot && blockers.some((f) => existing.some((e) => !prev.commentIds.includes(e.id) && isDuplicate(f, e)));
    const hasBody = !!draft.bodyPoints?.some((p) => p.trim());
    if (keep.length === 0 && failing.size === 0 && !hasBody) {
      // Every point is one Sous already made on this PR, or waits for the next review: the head is reviewed, nothing new to say.
      state.prs[key] = { ...prev, head: draft.head, reviewedAt: new Date().toISOString(), ...(reviewedBase ? { mergeBase: reviewedBase } : {}), patchId: move ? undefined : patchId(live), ...leaves };
      saveState(draft.org, state);
      logEvent(draft.org, 'reviewed', { pr: key, head: draft.head, event: 'NONE', findings: [], allDuplicates: dropped });
      await finishCheck(profile, draft.repo, draft.number, draft.head, prev.reviewIds, { comments: 0, severe, teammateBlock });
      print({ pr: key, event: 'NONE', dropped, ...(move ? { leftForNext: later.size } : {}) });
      return 0;
    }
    if (keep.length === 0 && !hasBody) throw new Error('nothing left to post after checks; record the head with sous mark --verified');

    let payload;
    try {
      const questionsFile = join(orgDir(draft.org), 'questions.md');
      const questions = existsSync(questionsFile) ? openQuestions(readFileSync(questionsFile, 'utf8')) : [];
      payload = buildReview({ ...draft, findings: keep, moved: !!move }, { pending, attribution, files, suggestions: profile.postSuggestions, ownPr: ownPr && !bot, questions, commit: at });
    } catch (e) {
      if (e instanceof LintError) logEvent(draft.org, 'lint-refused', { pr: key, problems: e.problems });
      throw e;
    }
    guardOutbound(draft.org, profile, key, [payload.body, ...payload.comments.map((c) => c.body)].filter(Boolean));
    const requested = async () => (await get<{ users: { login: string }[] }>(gh, `repos/${draft.repo}/pulls/${draft.number}/requested_reviewers`)).users.map((u) => u.login);
    const wasRequested = (await requested()).includes(me);
    let posted;
    try {
      posted = await postReview(bot?.gh ?? gh, { ...draft, findings: keep }, payload);
    } catch (e) {
      // A refused post is a problem the retro must show, or the next run spends a whole review to hit it again.
      logEvent(draft.org, 'post-failed', { pr: key, head: draft.head, error: (e as Error).message.slice(0, 300) });
      throw e;
    }
    const { reviewId, commentIds } = posted;
    // Submitting a review removes the request from your queue; give it back so the PR still waits on you.
    if (wasRequested && !(await requested()).includes(me)) {
      await send(gh, 'POST', `repos/${draft.repo}/pulls/${draft.number}/requested_reviewers`, { reviewers: [me] }).catch((e: Error) => logEvent(draft.org, 'request-not-restored', { pr: key, error: e.message.slice(0, 200) }));
    }
    state.prs[key] = { ...prev, head: draft.head, reviewedAt: new Date().toISOString(), reviewIds: [...prev.reviewIds, reviewId], commentIds: [...prev.commentIds, ...commentIds], ...(reviewedBase ? { mergeBase: reviewedBase } : {}), patchId: move ? undefined : patchId(live), ...leaves };
    saveState(draft.org, state);
    logEvent(draft.org, 'reviewed', { pr: key, head: draft.head, event: payload.event ?? 'PENDING', reviewId, ...(check ? { rewritten: check.rewrite!.length } : {}), findings: keep.map((f) => ({ severity: f.severity, path: f.path, line: f.line, id: f.id, memory: f.memory ?? [] })) });
    await finishCheck(profile, draft.repo, draft.number, draft.head, state.prs[key]!.reviewIds, { comments: commentIds.length, severe, teammateBlock, reviewId });
    print({ pr: key, reviewId, event: payload.event ?? 'PENDING', comments: commentIds.length, dropped, ...(move ? { leftForNext: later.size } : {}) });
    return 0;
  },

  /**
   * Whether the PR still sits at the head this review read. A push never stops a review: this says what it
   * changed (`touched`), and `sous post` leaves only those files to the next run. Exit 4 only when the PR
   * merged or closed.
   */
  async headcheck(args) {
    const [org, rawRepo, n, head, stage = 'review'] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    // 12 characters is the head in every draft file name; a longer one typed from memory only adds a way to be wrong.
    if (!org || !repo || !n || !head || head.length < 12) throw new Error('usage: sous headcheck <org> <owner/repo> <number> <head, 12 characters or more> [stage]');
    const profile = loadProfile(org);
    const pull = await get<{ head: { sha: string }; base: { ref: string }; state: string }>(await ghFor(profile.ghAccount), `repos/${repo}/pulls/${n}`);
    const key = keyIn(loadState(org), prKey(repo, Number(n)));
    if (pull.state !== 'open') {
      logEvent(org, 'moved', { pr: key, head, state: pull.state, stage });
      print({ stop: pull.state });
      return 4;
    }
    if (sameHead(pull.head.sha, head)) {
      await stageCheck(profile, repo, Number(n), stage);
      print({ moved: false, ...(pull.head.sha.startsWith(head) ? {} : { note: 'head typed wrong after character 12; use the 12-character head' }) });
      return 0;
    }
    const now = pull.head.sha;
    // A merge of the base alone moves the head but not the PR's diff: the same line for line (hunk headers
    // included, so every line number holds). A clone that can't tell says only that the PR moved; `sous post` checks again.
    const move = await moveOf(profile, repo, pull.base.ref, head, now).catch(() => null);
    const what = move?.sameDiff ? { baseOnly: true } : move ? { rewritten: move.rewritten, touched: move.touched } : {};
    logEvent(org, 'moved', { pr: key, head, now, stage, ...what });
    await stageCheck(profile, repo, Number(n), stage);
    print({ moved: true, ...what, now });
    return 0;
  },

  /** Records a head as reviewed with nothing to post. Requires the verifier's result, so a crash is never a clean review. */
  async mark(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { verified: { type: 'string' } } });
    const [org, rawRepo, n, head] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !head || !/^[0-9a-f]{40}$/.test(head) || !values.verified) throw new Error('usage: sous mark <org> <owner/repo> <number> <40-char head> --verified <verifier.json>');
    const v = JSON.parse(readFileSync(values.verified, 'utf8')) as { kept?: { ownerDecision?: boolean }[]; dropped?: unknown[]; nothingNew?: { since?: string } };
    if (!Array.isArray(v.kept) || !Array.isArray(v.dropped)) throw new Error('the verifier output has no kept and dropped lists; not marking the head as reviewed');
    if (v.kept.some((k) => !k.ownerDecision)) throw new Error('the verifier kept findings; post them instead of marking');
    const state = loadState(org);
    const key = keyIn(state, prKey(repo, Number(n)));
    const gh = await ghFor(loadProfile(org).ghAccount);
    const pull = await get<{ head: { sha: string }; base: { ref: string } }>(gh, `repos/${repo}/pulls/${n}`);
    // A push during the review: the head that was read is still reviewed, and the next run reads what came after it.
    const moved = pull.head.sha !== head;
    if (moved) logEvent(org, 'moved', { pr: key, head, now: pull.head.sha, stage: 'mark' });
    // A clean review is as much a review as a posted one: record the patch and merge base as post does,
    // so a later push that leaves the PR's own patch alone is skipped and one that changes it is incremental.
    const files = moved ? null : await getAll<{ filename: string; patch?: string }>(gh, `repos/${repo}/pulls/${n}/files?per_page=100`);
    const base = await get<{ merge_base_commit: { sha: string } }>(gh, `repos/${repo}/compare/${encodeURIComponent(pull.base.ref)}...${head}`)
      .then((c) => c.merge_base_commit.sha)
      .catch(() => undefined);
    const prev = state.prs[key] ?? emptyPr(head);
    // Nothing the PR owns changed since the head it was compared with, so no plan was made: what was owed from there is settled.
    const leaves = v.nothingNew ? afterReview(prev, { since: v.nothingNew.since, oneReader: false, panel: false }) : reviewLeaves(org, repo, n, head, prev);
    state.prs[key] = { ...prev, head, reviewedAt: new Date().toISOString(), ...(base ? { mergeBase: base } : {}), patchId: files ? patchId(files) : undefined, ...leaves };
    saveState(org, state);
    logEvent(org, 'reviewed', { pr: key, head, event: 'NONE', findings: [], droppedByVerifier: v.dropped.length });
    await finishCheck(loadProfile(org), repo, Number(n), head, state.prs[key]!.reviewIds, { comments: 0, severe: false });
    print({ pr: key, head, event: 'NONE', ...(moved ? { now: pull.head.sha } : {}) });
    return 0;
  },

  /**
   * Stands in for the verifier when no lens raised anything: there is nothing to verify, so no model runs. Writes the
   * verified file `sous mark` needs, and refuses while any planned lens has no readable file, raised a candidate or
   * asked for the full set, when the risk needs an adversarial round, or when an earlier Sous finding is still open.
   */
  async 'no-findings'(args) {
    const [org, rawRepo, n, head] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !head || head.length < 12) throw new Error('usage: sous no-findings <org> <owner/repo> <number> <head>');
    const stem = join(orgDir(org), 'drafts', `${repo.split('/')[1]}-${n}-${head.slice(0, 12)}`);
    const planned = readJson<{ lenses?: string[]; fullLenses?: string[]; risk?: number }>(`${stem}.plan.json`, {});
    if (!planned.lenses?.length) throw new Error(`no plan at ${stem}.plan.json; run sous prepare first`);
    if ((planned.risk ?? 0) >= 40) throw new Error(`risk ${planned.risk} needs the adversarial round and the verifier`);
    const read = (lens: string) => readJson<{ candidates?: unknown[]; escalate?: string } | null>(`${stem}.lens-${lens}.json`, null);
    // Escalated: the light lens asked for the full set, so all of those files count as well.
    const ran = read('light')?.escalate ? ['light', ...(planned.fullLenses ?? [])] : planned.lenses;
    const why = ran.flatMap((lens) => {
      const file = read(lens);
      if (!file || !Array.isArray(file.candidates)) return [`${lens} wrote no readable file`];
      return file.candidates.length ? [`${lens} raised ${file.candidates.length}`] : [];
    });
    // One lens reads a small change whole, so its list of opened files proves nothing more.
    const unread = ran.length > 1 && !existsSync(`${stem}.lens-unopened.json`) ? (openedBy(org, repo, n, head)?.unopened ?? []) : [];
    if (unread.length) why.push(`no lens opened ${unread.length} changed file(s): run \`sous coverage\` and the unopened lens`);
    const extra = read('unopened')?.candidates?.length;
    if (extra) why.push(`unopened raised ${extra}`);
    const state = loadState(org);
    const earlier = state.prs[keyIn(state, prKey(repo, Number(n)))]?.commentIds ?? [];
    if (earlier.length) {
      const open = (await reviewThreads(await ghFor(loadProfile(org).ghAccount), repo, Number(n))).filter((t) => !t.isResolved && t.firstCommentId !== undefined && earlier.includes(t.firstCommentId));
      if (open.length) why.push(`${open.length} earlier Sous finding(s) still open: the verifier says where each stands`);
    }
    if (why.length) throw new Error(`run the verifier: ${why.join('; ')}`);
    const verified = `${stem}.verified.json`;
    writeJson(verified, { kept: [], dropped: [], noCandidates: ran });
    print({ verified, lenses: ran });
    return 0;
  },

  /**
   * The changed files no lens says it opened, for one more lens to read. `filesRead` leaves them out, so a review never
   * says it read them. Reads every lens file of the review; an eval names its own.
   */
  async coverage(args) {
    const [org, rawRepo, n, head, ...lensFiles] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !head || head.length < 12) throw new Error('usage: sous coverage <org> <owner/repo> <number> <head> [lens.json...]');
    const found = openedBy(org, repo, n, head, lensFiles);
    if (!found) throw new Error('nothing to check: no file list from sous prepare, no checkout or no lens file for this head');
    print({ filesRead: found.reviewed - found.unopened.length, unopened: found.unopened });
    return 0;
  },

  /**
   * Fails unless every lens candidate id has exactly one verifier decision and every kept finding
   * still has counter-evidence (`sous post` refuses one without, and a repair can't add it back).
   */
  async candidates(args) {
    if (args.length === 0) throw new Error('usage: sous candidates <lens.json...>');
    const lines: string[] = [];
    for (const f of args) {
      const lens = JSON.parse(readFileSync(f, 'utf8')) as { lens?: string; escalate?: string; candidates?: { id?: string; severity?: string; path?: string; line?: number; claim?: string; body?: string }[] };
      const name = lens.lens ?? f;
      if (lens.escalate) lines.push(`${name} ESCALATE: ${lens.escalate}`);
      if (!lens.candidates?.length) lines.push(`${name}: none`);
      for (const c of lens.candidates ?? []) lines.push(`${name} ${c.id ?? '?'} ${c.severity ?? '?'} ${c.path ?? '?'}:${c.line ?? '?'} ${(c.claim ?? c.body ?? '').split(/(?<=\.)\s/)[0]}`);
    }
    console.log(lines.join('\n'));
    return 0;
  },

  async decisions(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { diff: { type: 'string' } } });
    const [verifiedFile, ...given] = positionals;
    if (!verifiedFile) throw new Error('usage: sous decisions <verified.json> [lens.json...] [--diff <checkout diff file>]');
    // With no lens file named, every `<stem>.lens-*.json` beside the verified file: the lead never globs or `cd`s for them.
    const prefix = `${basename(verifiedFile).replace(/\.verified\.json$/, '')}.lens-`;
    const lensFiles = given.length
      ? given
      : readdirSync(dirname(resolve(verifiedFile)))
          .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
          .sort()
          .map((f) => join(dirname(resolve(verifiedFile)), f));
    if (lensFiles.length === 0) throw new Error(`no lens files next to ${verifiedFile}`);
    const invalidJson: string[] = [];
    // A lens that never wrote its file is not a parse error: it goes back to Write, not to fix its JSON.
    const missingFile: string[] = [];
    const lensNames: string[] = [];
    const ids = lensFiles
      .flatMap((f) => {
        if (!existsSync(f)) {
          missingFile.push(f);
          return [];
        }
        try {
          const lens = JSON.parse(readFileSync(f, 'utf8')) as { lens?: string; candidates?: { id?: string }[] };
          if (lens.lens) lensNames.push(lens.lens);
          return lens.candidates ?? [];
        } catch {
          invalidJson.push(f);
          return [];
        }
      })
      .map((c, i) => c.id ?? `missing-id-${i}`);
    const verified = JSON.parse(readFileSync(verifiedFile, 'utf8')) as { kept?: { id?: string; merged?: string[]; counterEvidence?: unknown[]; path?: string; line?: number; side?: 'RIGHT' | 'LEFT'; verified?: string; prTextQuote?: string; prTextAbsent?: string }[]; dropped?: { id?: string }[] };
    // The verifier never reads the PR text, so code checks what a finding says it holds or lacks: the title and
    // description only, never a comment below them.
    const flat = (s: string) => plainBadges(s).replace(/\s+/g, ' ').trim().toLowerCase();
    const beside = verifiedFile.replace(/\.verified\.json$/, '.pr-text.md');
    // An eval's verified file sits in <org>/replay/runs/<run>/, but `sous prepare` wrote the PR text to <org>/drafts/.
    const prTextFile = existsSync(beside) ? beside : join(dirname(resolve(verifiedFile)), '../../../drafts', basename(beside));
    const prWords = existsSync(prTextFile) ? flat(readFileSync(prTextFile, 'utf8').split(/^## (?:Conversation|Review bodies|Inline comments)$/m)[0]!) : '';
    const prTextMissing = (verified.kept ?? []).filter((k) => (k.prTextQuote && !prWords.includes(flat(k.prTextQuote))) || (k.prTextAbsent && (!prWords || prWords.includes(flat(k.prTextAbsent))))).map((k) => k.id ?? '?');
    // An anchor outside the diff is refused by `sous post` only after the writer ran: catch it here, where the verifier's one resend can fix it.
    const diff = values.diff ? diffFileLines(readFileSync(values.diff, 'utf8')) : null;
    const outsideDiff = diff ? (verified.kept ?? []).filter((k) => k.path && k.line && !diff.get(k.path)?.[k.side ?? 'RIGHT'].has(k.line)).map((k) => `${k.id ?? '?'} ${k.path}:${k.line}`) : [];
    // A warning only: what the verifier read to confirm a path but left out of the quotes.
    const unshown = (verified.kept ?? []).flatMap((k) => unshownCites(k as Parameters<typeof unshownCites>[0]).map((c) => `${k.id ?? '?'} ${c}`));
    const noCounterEvidence = (verified.kept ?? []).filter((k) => !k.counterEvidence?.length).map((k) => k.id ?? '?');
    // `sous post` quotes only repo files: a context file, PR text or memory path is refused there.
    const outsideRepo = (verified.kept ?? []).flatMap((k) => [...((k as { evidence?: { path?: string }[] }).evidence ?? []), ...((k.counterEvidence ?? []) as { path?: string }[])].filter((q) => q.path && (q.path.startsWith('/') || q.path.startsWith('~') || q.path.includes('.sous/'))).map((q) => `${k.id ?? '?'} ${q.path}`));
    // Listed in `missing` too, so the one resend the review already makes covers them.
    const missing = [...new Set([...missingDecisions(ids, verified), ...noCounterEvidence, ...prTextMissing, ...[...outsideRepo, ...outsideDiff].map((o) => o.split(' ')[0]!)])];
    // Two files with one lens name (round two saved as `breaker`) means one overwrote or shadows the other.
    const duplicateLens = [...new Set(lensNames.filter((l, i) => lensNames.indexOf(l) !== i))];
    print({ candidates: ids.length, missing, decidedTwice: decidedTwice(ids, verified), noCounterEvidence, outsideRepo, prTextMissing, ...(diff ? { outsideDiff } : {}), ...(unshown.length ? { unshown } : {}), invalidJson, missingFile, duplicateLens });
    return missing.length || invalidJson.length || missingFile.length || duplicateLens.length ? 1 : 0;
  },

  /** Replies in a thread Sous started. Never in a thread you or anyone else started. */
  async reply(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { amend: { type: 'boolean' }, reopen: { type: 'boolean' } } });
    const [org, rawRepo, n, id, file] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !id || !file) throw new Error('usage: sous reply <org> <owner/repo> <number> <sous-comment-id> <text-file> [--amend] [--reopen]');
    const config = loadConfig();
    const profile = loadProfile(org);
    const state = loadState(org);
    const key = keyIn(state, prKey(repo, Number(n)));
    const pr = state.prs[key];
    assertOwnThread(pr, Number(id));
    const text = readFileSync(file, 'utf8').trim();
    const problems = lintText(text);
    if (problems.length) {
      logEvent(org, 'lint-refused', { pr: key, reply: Number(id), problems });
      throw new LintError(problems);
    }
    if (isPaused(config, org)) throw new Error(`${org} is paused; not replying`);
    guardOutbound(org, profile, key, [text]);
    const gh = await ghFor(profile.ghAccount);
    // Sign with the head the reply speaks about, not the one Sous last reviewed.
    const pull = await get<{ head: { sha: string } }>(gh, `repos/${repo}/pulls/${n}`);
    const bot = postsAsBot(profile) ? await botFor(profile, repo) : null;
    const body = signed(text, attributionOf(config, profile, bot), pull.head.sha);
    const comments = await getAll<PrComment & { created_at: string }>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`);
    const thread = comments.filter((c) => c.id === Number(id) || c.in_reply_to_id === Number(id));
    const last = thread.length ? thread.reduce((a, c) => (c.id > a.id ? c : a)) : null;
    const lastIsReply = last !== null && last.id !== Number(id) && sousHasLastWord(comments, pr, Number(id));
    if (values.amend) {
      // One reply per turn: rewrite the last one instead of adding a chain of corrections.
      if (!last || !lastIsReply || !pr.replyIds.includes(last.id)) throw new Error(`Sous has no last reply in thread ${id} to amend`);
      // Only its author may edit a comment, and replies from before the org had an App are yours.
      await send(bot && last.user?.login === bot.login ? bot.gh : gh, 'PATCH', `repos/${repo}/pulls/comments/${last.id}`, { body });
      logEvent(org, 'replied', { pr: key, thread: Number(id), reply: last.id, amended: true });
      print({ amended: last.id });
      return 0;
    }
    if (lastIsReply) throw new Error(`Sous has the last word in thread ${id}; edit that reply with --amend or resolve without replying`);
    // GitHub folds a resolved thread, so a point that is still open is reopened with the reply that says why.
    const reopen = async () => {
      if (!values.reopen) return false;
      const t = await threadIdFor(gh, repo, Number(n), Number(id));
      if (!t?.isResolved) return false;
      await gh(['api', 'graphql', '-f', 'query=mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{isResolved}}}', '-F', `id=${t.id}`]);
      logEvent(org, 'reopened', { pr: key, thread: Number(id) });
      return true;
    };
    const started = new Date(Date.now() - 1000).toISOString();
    let recovered = false;
    const posted = await (bot?.gh ?? gh)(['api', '-X', 'POST', `repos/${repo}/pulls/${n}/comments/${id}/replies`, '--input', '-'], JSON.stringify({ body }))
      .then((out) => JSON.parse(out) as { id: number; pull_request_review_id?: number })
      .catch(async (e) => {
        // A 5xx can come after GitHub stored the comment: adopt it rather than lose it or post twice.
        const mine = (await getAll<PrComment & { created_at: string; pull_request_review_id?: number }>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`)).find((c) => c.in_reply_to_id === Number(id) && c.created_at >= started && c.body.trim() === body.trim());
        if (!mine) throw e;
        recovered = true;
        return { id: mine.id, pull_request_review_id: mine.pull_request_review_id };
      });
    pr.replyIds.push(posted.id);
    // GitHub wraps each reply in its own review; record it so it never reads as Sivantha's own review.
    if (posted.pull_request_review_id) pr.reviewIds.push(posted.pull_request_review_id);
    saveState(org, state);
    logEvent(org, 'replied', { pr: key, thread: Number(id), reply: posted.id, ...(recovered ? { recovered: true } : {}) });
    print({ replied: posted.id, ...((await reopen()) ? { reopened: Number(id) } : {}) });
    return 0;
  },

  /**
   * Greps every other cached repo of the PR's owner for names, with the token, so a blob a partial clone
   * lacks is fetched instead of failing in the sandbox. A repo that fails says so: never read as no match.
   */
  async grep(args) {
    const [org, rawRepo, ...names] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || names.length === 0) throw new Error('usage: sous grep <org> <owner/repo under review> <name>...');
    const { stdout: token } = await run('gh', ['auth', 'token', '--user', loadProfile(org).ghAccount]);
    const env = { ...process.env, GH_TOKEN: token.trim() };
    const [owner, own] = repo.split('/');
    const root = join(sousHome(), 'cache', owner!);
    const out: { repo: string; matches?: string[]; error?: string; source?: 'search' }[] = [];
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      const clone = join(root, name);
      if (name.toLowerCase() === own!.toLowerCase() || !existsSync(join(clone, '.git'))) continue;
      try {
        await run('git', ['fetch', '-q', '--prune', 'origin'], { cwd: clone, env });
        const r = await run('git', ['grep', '-n', '-I', ...names.flatMap((x) => ['-e', x]), 'origin/HEAD'], { cwd: clone, env, maxBuffer: 16 * 1024 * 1024 }).catch((e: { code?: number; stdout?: string }) => {
          // git grep exits 1 when nothing matches; anything else is a failure.
          if (e.code === 1) return { stdout: '' };
          throw e;
        });
        out.push({ repo: `${owner}/${name}`, matches: r.stdout.split('\n').filter(Boolean).map((l) => l.replace(/^origin\/HEAD:/, '')) });
      } catch (e) {
        out.push({ repo: `${owner}/${name}`, error: (e as Error).message.split('\n')[0]!.slice(0, 200) });
      }
    }
    // The org's other repos, cloned or not: GitHub code search, once per name, run here because an agent's own search is refused.
    const found = new Map<string, Set<string>>();
    let waited = false;
    for (const name of names) {
      try {
        const search = () => run('gh', ['search', 'code', name, '--owner', owner!, '--json', 'repository,path', '--limit', '50'], { env, maxBuffer: 16 * 1024 * 1024 });
        // GitHub allows 10 code searches a minute: wait the minute out once, then ask again.
        const r = await search().catch(async (e: Error & { stderr?: string }) => {
          if (waited || !/rate limit/i.test(`${e.stderr ?? ''}${e.message}`)) throw e;
          waited = true;
          await sleep(Number(process.env.SOUS_SEARCH_WAIT_SECONDS ?? 61));
          return search();
        });
        for (const hit of JSON.parse(r.stdout) as { repository: { nameWithOwner: string }; path: string }[]) {
          if (hit.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()) continue;
          found.set(hit.repository.nameWithOwner, (found.get(hit.repository.nameWithOwner) ?? new Set()).add(hit.path));
        }
      } catch (e) {
        // A failed search is not established, never "no match".
        out.push({ repo: `${owner}/*`, source: 'search', error: `${name}: ${((e as { stderr?: string }).stderr || (e as Error).message).trim().split('\n')[0]!.slice(0, 200)}` });
      }
    }
    for (const [name, paths] of found) out.push({ repo: name, matches: [...paths].sort(), source: 'search' });
    print(out);
    return 0;
  },

  /** Each review thread's first comment id and whether it is resolved or outdated. Read-only. */
  async threads(args) {
    const [org, rawRepo, n] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous threads <org> <owner/repo> <number>');
    print(await reviewThreads(await ghFor(loadProfile(org).ghAccount), repo, Number(n)));
    return 0;
  },

  /** Resolves a thread Sous started, once its point is fixed or withdrawn. */
  async resolve(args) {
    const [org, rawRepo, n, id] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !id) throw new Error('usage: sous resolve <org> <owner/repo> <number> <sous-comment-id>');
    const profile = loadProfile(org);
    const state = loadState(org);
    const key = keyIn(state, prKey(repo, Number(n)));
    assertOwnThread(state.prs[key], Number(id));
    const gh = await ghFor(profile.ghAccount);
    const thread = await threadIdFor(gh, repo, Number(n), Number(id));
    if (!thread) throw new Error(`no review thread starts with comment ${id}`);
    if (!thread.isResolved) {
      await gh(['api', 'graphql', '-f', 'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}', '-F', `id=${thread.id}`]);
      logEvent(org, 'resolved', { pr: key, thread: Number(id) });
    }
    print({ resolved: Number(id) });
    return 0;
  },

  /** Marks replies and reactions as judged, so the next run does not judge them again. */
  async seen(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { replies: { type: 'string' } } });
    const [org, rawRepo, n] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous seen <org> <owner/repo> <number> [--replies id,id]');
    const profile = loadProfile(org);
    const state = loadState(org);
    const key = keyIn(state, prKey(repo, Number(n)));
    const pr = state.prs[key];
    if (!pr) throw new Error(`${key} is not in state`);
    // `--replies 1 2 3` leaves 2 and 3 as positionals; take them too, comma- or space-separated.
    const ids = [values.replies ?? '', ...positionals.slice(3)].join(',').split(/[,\s]+/).filter(Boolean).map(Number);
    if (ids.some((i) => !Number.isInteger(i))) throw new Error('seen: reply ids must be numbers');
    pr.handled = [...new Set([...pr.handled, ...ids])];
    // Reactions: record today's counts on every Sous comment.
    const gh = await ghFor(profile.ghAccount);
    for (const c of await getAll<PrComment>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`)) {
      if (pr.commentIds.includes(c.id)) pr.reactions[String(c.id)] = c.reactions?.total_count ?? 0;
    }
    saveState(org, state);
    logEvent(org, 'seen', { pr: key, replies: ids });
    print({ handled: pr.handled.length });
    return 0;
  },

  /** A PR's head and base shas and its state, and none of its text: the one PR read a role that never sees the PR's words may make. */
  async head(args) {
    const [org, rawRepo, n] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous head <org> <owner/repo> <number>');
    const pull = await get<{ state: string; head: { sha: string }; base: { ref: string; sha: string } }>(await ghFor(loadProfile(org).ghAccount), `repos/${repo}/pulls/${n}`);
    print({ head: pull.head.sha, base: pull.base.ref, baseSha: pull.base.sha, state: pull.state });
    return 0;
  },

  /** Sous's record for one PR, with the live state of its reviews and threads. */
  async status(args) {
    const [org, rawRepo, n] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous status <org> <owner/repo> <number>');
    const profile = loadProfile(org);
    const state = loadState(org);
    const pr = state.prs[keyIn(state, prKey(repo, Number(n)))];
    if (!pr) throw new Error('not in state');
    const gh = await ghFor(profile.ghAccount);
    const pull = await get<{ head: { sha: string } }>(gh, `repos/${repo}/pulls/${n}`);
    const reviews = await getAll<{ id: number; state: string; commit_id: string }>(gh, `repos/${repo}/pulls/${n}/reviews?per_page=100`);
    const comments = await getAll<PrComment & { original_commit_id: string }>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`);
    const resolved = new Set((await reviewThreads(gh, repo, Number(n))).filter((t) => t.isResolved).map((t) => t.firstCommentId));
    print({
      head: pull.head.sha,
      reviewedHead: pr.head,
      reviews: reviews.filter((r) => pr.reviewIds.includes(r.id)).map((r) => ({ id: r.id, state: r.state, commit: r.commit_id })),
      blocking: reviews.filter((r) => pr.reviewIds.includes(r.id) && r.state === 'CHANGES_REQUESTED').map((r) => r.id),
      findings: comments
        .filter((c) => pr.commentIds.includes(c.id) && !c.in_reply_to_id && !pr.replyIds.includes(c.id))
        .map((c) => ({ id: c.id, path: c.path, line: c.line, outdated: c.line === null, resolved: resolved.has(c.id), sousHasLastWord: sousHasLastWord(comments, pr, c.id), body: unheaded(c.body).split('\n\n')[0], sous: hasMarker(c.body) })),
    });
    return 0;
  },

  async dismiss(args) {
    const [org, rawRepo, n, id, ...message] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !id || message.length === 0) throw new Error('usage: sous dismiss <org> <owner/repo> <number> <review-id> <message>');
    const profile = loadProfile(org);
    const gh = await ghFor(profile.ghAccount);
    const state = loadState(org);
    const key = keyIn(state, prKey(repo, Number(n)));
    guardOutbound(org, profile, key, [message.join(' ')]);
    const own = state.prs[key]?.reviewIds ?? [];
    const bot = await botFor(profile, repo);
    // A block from before the org had an App is yours, not the bot's.
    const author = bot ? (await get<{ user: { login: string } | null }>(gh, `repos/${repo}/pulls/${n}/reviews/${id}`)).user?.login : undefined;
    const as = bot && author === bot.login ? bot : { gh, login: await whoami(gh) };
    await dismissOwn(as.gh, repo, Number(n), Number(id), as.login, own, message.join(' '));
    logEvent(org, 'dismissed', { pr: key, reviewId: Number(id) });
    await refreshCheck(profile, repo, Number(n), own);
    print({ dismissed: Number(id) });
    return 0;
  },

  /** Fails when text bound for git (an engine diff, or me/) names anything from local org memory. */
  async 'leak-check'(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { me: { type: 'boolean' }, diff: { type: 'string' } } });
    const denylist = buildDenylist();
    const sources: [string, string][] = positionals.map((f) => [f, readFileSync(f, 'utf8')]);
    if (values.diff) {
      const { stdout } = await run('git', ['diff', values.diff, '--', '.']);
      sources.push(['git diff', stdout.split('\n').filter((l) => l.startsWith('+')).join('\n')]);
    }
    if (values.me) {
      const { stdout } = await run('git', ['ls-files'], { cwd: meDir() });
      for (const f of stdout.split('\n').filter(Boolean)) sources.push([join(meDir(), f), readFileSync(join(meDir(), f), 'utf8')]);
    }
    const leaks = sources.flatMap(([name, text]) => findLeaks(text, denylist).map((l) => ({ file: name, ...l })));
    for (const l of leaks) console.error(`${l.file}:${l.line}: "${l.term}" in: ${l.text}`);
    console.error(leaks.length ? `${leaks.length} leak(s)` : 'no leaks');
    return leaks.length ? 1 : 0;
  },

  /** Builds replay cases from your past reviews in an org: one per PR, at the commit with most of your points. */
  async replay(args) {
    const [sub, org] = args;
    if (sub !== 'build' || !org) throw new Error('usage: sous replay build <org>');
    const profile = loadProfile(org);
    const gh = await ghFor(profile.ghAccount);
    const me = await whoami(gh);
    const found = new Map<string, { number: number; repository_url: string }>();
    for (const q of [`commenter:${me}`, `reviewed-by:${me}`]) {
      for (const i of await getAll<{ number: number; repository_url: string }>(gh, `search/issues?per_page=100&q=${encodeURIComponent(`is:pr org:${org} -author:${me} ${q}`)}`)) {
        found.set(`${i.repository_url}#${i.number}`, i);
      }
    }
    const dir = join(orgDir(org), 'replay', 'cases');
    mkdirSync(dir, { recursive: true });
    let written = 0;
    for (const item of found.values()) {
      const repo = item.repository_url.split('/repos/')[1]!;
      const n = item.number;
      const pull = await get<{ base: { ref: string } }>(gh, `repos/${repo}/pulls/${n}`);
      const commits = (await getAll<{ sha: string; commit: { committer: { date: string } } }>(gh, `repos/${repo}/pulls/${n}/commits?per_page=100`)).map((c) => ({ sha: c.sha, date: c.commit.committer.date }));
      const byCommit = new Map<string, { gold: Gold[]; first: string }>();
      const add = (sha: string | null, g: Gold, at: string) => {
        if (!sha) return;
        const e = byCommit.get(sha) ?? { gold: [], first: at };
        e.gold.push(g);
        if (at < e.first) e.first = at;
        byCommit.set(sha, e);
      };
      const inline = await getAll<PrComment & { original_line: number | null; original_commit_id: string; created_at: string }>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`);
      for (const c of inline) {
        if (c.user?.login !== me || c.in_reply_to_id || hasMarker(c.body) || !c.original_line) continue;
        add(c.original_commit_id, { path: c.path, line: c.original_line, text: c.body.slice(0, 500), source: 'inline' }, c.created_at);
      }
      const issue = await getAll<{ user: { login: string } | null; body: string; created_at: string }>(gh, `repos/${repo}/issues/${n}/comments?per_page=100`);
      for (const c of issue) {
        if (c.user?.login !== me || hasMarker(c.body)) continue;
        for (const g of parseAiReview(c.body)) add(commitAt(commits, c.created_at), { ...g, source: 'ai-review' }, c.created_at);
      }
      const best = [...byCommit.entries()].sort((a, b) => b[1].gold.length - a[1].gold.length)[0];
      if (!best) continue;
      const [head, { gold, first }] = best;
      const id = `${repo.split('/')[1]}-${n}-${head.slice(0, 12)}`;
      const c: Case = { id, org, repo, number: n, head, base: pull.base.ref, me, before: first, gold };
      writeJson(join(dir, `${id}.json`), c);
      written++;
    }
    await commitMemory(orgDir(org), `replay: ${written} cases from your past reviews`);
    print({ cases: written, dir });
    return 0;
  },

  /**
   * What other reviewers caught that Sous missed: points raised on a commit Sous reviewed, that its lenses had not
   * been shown, that it did not post, and that the author fixed. Each is printed once, for the learning round, and
   * saved as a replay case, so the next eval measures it. Reads the PRs Sous reviewed in the last `--days` (7).
   */
  async misses(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { days: { type: 'string' } } });
    const [org] = positionals;
    const days = Number(values.days ?? 7);
    if (!org || !(days > 0)) throw new Error('usage: sous misses <org> [--days 7]');
    const profile = loadProfile(org);
    const gh = await ghFor(profile.ghAccount);
    const me = await whoami(gh);
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const heads = new Map<string, Map<string, string>>();
    for (const e of readEvents(org)) {
      if (e.type !== 'reviewed' || e.at < since || typeof e.pr !== 'string' || typeof e.head !== 'string') continue;
      heads.set(e.pr, (heads.get(e.pr) ?? new Map<string, string>()).set(e.head, e.at));
    }
    const seenFile = join(orgDir(org), 'misses.json');
    const seen = new Set(readJson<number[]>(seenFile, []));
    const dir = join(orgDir(org), 'replay', 'cases');
    const unread: string[] = [];
    const found = await mapLimit([...heads], 6, async ([key, at]) => {
      const [repo, n] = key.split('#') as [string, string];
      try {
        const comments = await getAll<Raised>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`);
        if (!comments.some((c) => at.has(c.original_commit_id) && !c.in_reply_to_id && !seen.has(c.id) && !hasMarker(c.body))) return [];
        const pull = await get<{ user: { login: string } | null; head: { sha: string }; base: { ref: string } }>(gh, `repos/${repo}/pulls/${n}`);
        const reviews = new Map<string, Reviewed>();
        for (const [head, when] of at) {
          const context = draftFile(org, repo, n, head, 'context.md');
          const folder = context ? dirname(context) : undefined;
          const stem = `${repo.split('/')[1]}-${n}-${head.slice(0, 12)}.lens-`;
          const candidates = folder ? readdirSync(folder).filter((f) => f.startsWith(stem) && f.endsWith('.json')).flatMap((f) => readJson<{ candidates?: { path: string; line: number; claim?: string }[] }>(join(folder, f), {}).candidates ?? []) : [];
          reviews.set(head, {
            at: when,
            context: context ? readFileSync(context, 'utf8') : null,
            candidates: candidates.map((c) => ({ path: c.path, line: c.line, body: c.claim ?? '' })),
            // Sous's comments on any head of the PR: a point it made earlier was not missed.
            posted: comments.filter((c) => hasMarker(c.body) && !c.in_reply_to_id && c.original_line).map((c) => ({ path: c.path, line: c.original_line!, body: unheaded(c.body) })),
          });
        }
        const misses = missed(comments, reviews, pull.user?.login ?? '', (c) => hasMarker(c.body) || seen.has(c.id) || (c.user?.login === me && me !== pull.user?.login));
        const blob = (path: string, ref: string) => get<{ sha?: string }>(gh, `repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`).then((r) => r.sha ?? null, () => null);
        // The same blob means the author's "fixed" changed something else, or nothing.
        const real = (await Promise.all(misses.map(async (m) => ({ m, changed: (await blob(m.path, m.at)) !== (await blob(m.path, pull.head.sha)) })))).filter((r) => r.changed).map((r) => r.m);
        return real.map((m) => ({ ...m, repo, number: Number(n), base: pull.base.ref, raised: comments.find((c) => c.id === m.commentId)!.created_at }));
      } catch (e) {
        unread.push(`${key}: ${(e as Error).message.split('\n')[0]!.slice(0, 120)}`);
        return [];
      }
    });
    const all = found.flat();
    const cases = new Map<string, typeof all>();
    for (const m of all) {
      const id = `${m.repo.split('/')[1]}-${m.number}-${m.at.slice(0, 12)}-missed`;
      cases.set(id, [...(cases.get(id) ?? []), m]);
    }
    mkdirSync(dir, { recursive: true });
    for (const [id, ms] of cases) {
      const { repo, number, at: head, base } = ms[0]!;
      const file = join(dir, `${id}.json`);
      writeJson(file, withMisses(readJson<Case | null>(file, null), { id, org, repo, number, head, base, me }, ms, ms.map((m) => m.raised).sort()[0]!));
    }
    print({ misses: all.map((m) => ({ pr: prKey(m.repo, m.number), head: m.at, path: m.path, line: m.line, by: m.by, commentId: m.commentId, lostAt: m.lostAt, point: gist(m.text, 300), reply: gist(m.reply, 200) })), cases: [...cases.keys()], ...(unread.length ? { unread } : {}) });
    if (all.length) {
      writeJson(seenFile, [...seen, ...all.map((m) => m.commentId)]);
      await commitMemory(orgDir(org), `replay: ${all.length} points other reviewers caught`);
    }
    return 0;
  },

  /** Scores an eval run (one draft per case) against the cases, and gates it against the accepted baseline. */
  /**
   * Scores eval runs against their cases. Loops over the cases the run was given (its run.json), so
   * a case that crashed or wrote no draft scores zero instead of dropping out. Several run folders of
   * the same cases are averaged before the gate. Reports, per case, how many gold points any lens came
   * near against how many survived, so lost recall can be traced to the lenses or the verifier.
   */
  async score(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { label: { type: 'string' }, accept: { type: 'boolean' }, gate: { type: 'boolean' } } });
    const [org, ...runDirs] = positionals;
    if (!org || runDirs.length === 0) throw new Error('usage: sous score <org> <run-dir> [more run-dirs of the same cases] [--label <text>] [--gate] [--accept]');
    const casesDir = join(orgDir(org), 'replay', 'cases');
    const runs = runDirs.map((runDir) => {
      const meta = readJson<{ cases?: string[] } & Record<string, unknown>>(join(runDir, 'run.json'), {});
      // Older runs have no manifest: fall back to the drafts present.
      const ids = meta.cases ?? readdirSync(runDir).filter((f) => /^[\w-]+\.json$/.test(f) && !/\.(judge|verified)\.json$|^run\.json$/.test(f) && !f.includes('.lens-')).map((f) => f.replace(/\.json$/, ''));
      const left = new Set(runLeft(runDir, ids).filter((l) => l.needs.includes('draft')).map((l) => l.id));
      const scores = ids.flatMap((id) => {
        const c = readJson<Case | null>(join(casesDir, `${id}.json`), null);
        if (!c) return [];
        const draft = readJson<{ findings?: Draft['findings'] }>(join(runDir, `${id}.json`), {});
        const judge = readJson<{ pairs?: [number, number][] }>(join(runDir, `${id}.judge.json`), {});
        const candidates = readdirSync(runDir).filter((f) => f.startsWith(`${id}.lens-`)).flatMap((f) => (readJson<{ candidates?: { path: string; line: number; claim?: string }[] }>(join(runDir, f), {}).candidates ?? []).map((x) => ({ path: x.path, line: x.line, body: x.claim ?? '' })));
        return [{ ...scoreCase(id, c.gold, draft.findings ?? [], 10, judge.pairs ?? []), missingDraft: left.has(id), nearByLenses: lensRecall(c.gold, candidates) }];
      });
      return { runDir, provenance: meta, totals: totals(scores), scores };
    });
    if (runs.every((r) => r.scores.length === 0)) throw new Error(`no cases scored in ${runDirs.join(', ')}`);
    const now = meanTotals(runs.map((r) => r.totals));
    const log = join(orgDir(org), 'replay', 'scores.jsonl');
    const history = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Totals & { accepted?: boolean; provenance?: { cases?: string[]; replay?: number } }) : [];
    const baseline = baselineFor(history, runs[0]!.scores.map((s) => s.id));
    const fails = gateFails(now, baseline);
    const unfinished = runs.flatMap((r) => r.scores.filter((s) => s.missingDraft).map((s) => `${basename(r.runDir)}: ${s.id}`));
    // A baseline from a run that stopped half-way is too low, so every later change would pass against it.
    const refused = [...(unfinished.length ? ['unfinished cases; run `sous evalleft`'] : []), ...(runs.some((r) => (r.provenance as { replay?: number }).replay !== REPLAY_VERSION) ? ['made by an older replay, which let answers in; start a new run'] : [])];
    const accepted = Boolean(values.accept) && fails.length === 0 && refused.length === 0;
    appendLine(log, { at: new Date().toISOString(), label: values.label ?? '', ...now, runs: runs.length, accepted, provenance: runs[0]?.provenance ?? {} });
    print({ ...now, runs: runs.map((r) => ({ runDir: r.runDir, ...r.totals })), baseline, ...(baseline ? {} : { baselineNote: 'no accepted score of these same cases from this kind of replay: nothing to compare with yet' }), fails, accepted, ...(values.accept && refused.length ? { notAccepted: refused } : {}), unfinished, perCase: runs.flatMap((r) => r.scores) });
    return (values.gate && fails.length) || (values.accept && !accepted) ? 1 : 0;
  },

  /**
   * Unfinished eval runs and what each case still needs, so a run that was cut off is finished, not paid for again.
   * `stale` marks one whose prompts, or whose kind of replay, are no longer today's: its missing cases can't be added.
   */
  async evalleft(args) {
    const [org] = args;
    if (!org) throw new Error('usage: sous evalleft <org>');
    const dir = join(orgDir(org), 'replay', 'runs');
    const now = promptsHash(join(import.meta.dirname, '..'));
    print((existsSync(dir) ? readdirSync(dir).sort() : []).flatMap((d) => {
      const meta = readJson<{ label?: string; cases?: string[]; prompts?: string; replay?: number }>(join(dir, d, 'run.json'), {});
      const left = meta.cases ? runLeft(join(dir, d), meta.cases) : [];
      return left.length ? [{ runDir: join(dir, d), label: meta.label, cost: `up to: ${evalCost(left.length)} Ask the user before finishing it.`, stale: meta.prompts !== now || meta.replay !== REPLAY_VERSION, left }] : [];
    }));
    return 0;
  },

  /**
   * Starts an eval: one run folder per repeat, each with run.json (the cases, the engine commit, a
   * hash of the prompts and agents, the memory commit). Refuses when the day's eval budget is spent,
   * and without --yes, so nobody pays for one before hearing what it costs.
   */
  async evalrun(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { cases: { type: 'string' }, repeat: { type: 'string' }, yes: { type: 'boolean' } } });
    const [org, label] = positionals;
    if (!org || !label || !values.cases) throw new Error('usage: sous evalrun <org> <label> --cases a,b,c [--repeat 3] [--yes]');
    const cases = values.cases.split(',').filter(Boolean);
    const repeat = Number(values.repeat ?? 3);
    const config = loadConfig();
    const today = new Date().toISOString().slice(0, 10);
    const log = join(orgDir(org), 'events.jsonl');
    const usedToday = (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []).map((l) => JSON.parse(l) as { at: string; type: string; caseRuns?: number }).filter((e) => e.type === 'eval-started' && e.at.startsWith(today)).reduce((n, e) => n + (e.caseRuns ?? 0), 0);
    const want = cases.length * repeat;
    if (usedToday + want > config.evalBudgetPerDay) throw new Error(`eval budget: ${usedToday} of ${config.evalBudgetPerDay} case-runs used today; this needs ${want}. Raise evalBudgetPerDay in config.json or wait until tomorrow.`);
    if (!values.yes) throw new Error(`${evalCost(want)} Ask the user first, naming that number, and offer fewer cases or --repeat 1 for a rough check. Add --yes only after they agree. With no user to ask (a scheduled run), don't start it: hold the change and add a question.`);
    const here = join(import.meta.dirname, '..');
    const engine = (await run('git', ['rev-parse', 'HEAD'], { cwd: here })).stdout.trim();
    const memory = (await run('git', ['rev-parse', 'HEAD'], { cwd: orgDir(org) }).catch(() => ({ stdout: 'none' }))).stdout.trim();
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    const dirs = Array.from({ length: repeat }, (_, i) => join(orgDir(org), 'replay', 'runs', `${stamp}-${label.replace(/[^\w-]/g, '-')}-r${i + 1}`));
    for (const [i, dir] of dirs.entries()) {
      mkdirSync(dir, { recursive: true });
      writeJson(join(dir, 'run.json'), { org, label, cases, repeat: i + 1, of: repeat, engine, prompts: promptsHash(here), replay: REPLAY_VERSION, memory, started: new Date().toISOString() });
    }
    logEvent(org, 'eval-started', { label, caseRuns: want, dirs });
    print({ dirs, caseRuns: want, budgetLeftToday: config.evalBudgetPerDay - usedToday - want });
    return 0;
  },

  /**
   * Turns a benchmark file you supply (public PRs with their golden comments) into replay cases in a
   * separate `bench` org, so Sous's general bug-finding can be checked beside its fit to you.
   * Input: [{ repo, number, head, base, comments: [{ path, line, body }] }], or AACR-Bench's dataset.json.
   */
  async bench(args) {
    const [sub, file] = args;
    if (sub !== 'import' || !file) throw new Error('usage: sous bench import <benchmark.json>');
    const items = benchItems(readFileSync(file, 'utf8'));
    // `sous prepare` reads the org's profile for a GitHub login: any watched org's will do for public PRs.
    if (!existsSync(join(orgDir('bench'), 'profile.json'))) {
      const from = loadConfig().orgs[0];
      if (!from) throw new Error('no org to take a GitHub login from; run `sous org add <org>` first');
      saveProfile({ org: 'bench', ghAccount: loadProfile(from).ghAccount, postingMode: 'draft', knowledgeGraph: null, ruleSources: [], postSuggestions: false, linkHosts: [], skills: [] });
    }
    const dir = join(orgDir('bench'), 'replay', 'cases');
    mkdirSync(dir, { recursive: true });
    for (const it of items) {
      const id = `${it.repo.split('/')[1]}-${it.number}-${it.head.slice(0, 12)}`;
      const c: Case = { id, org: 'bench', repo: it.repo, number: it.number, head: it.head, base: it.base, me: '', before: BENCH_BEFORE, gold: it.comments.map((g) => ({ path: g.path, line: g.line, text: g.body.slice(0, 500), source: 'inline' })) };
      writeJson(join(dir, `${id}.json`), c);
    }
    print({ cases: items.length, dir });
    return 0;
  },

  /**
   * `sous memory <org> <repo> <n>`: the memory bullets for a PR, by scope and by the names the diff touches, ranked.
   * `sous memory hits <org>`: when each bullet last drove a posted finding, for pruning.
   */
  async memory(args) {
    if (args[0] === 'commit') {
      // Commits memory unsigned, from outside the sandbox: a signed commit needs a key agents can't read.
      const [, org, message] = args;
      if (!org || !message) throw new Error('usage: sous memory commit <org|me> "<message>"');
      await commitMemory(org === 'me' ? meDir() : orgDir(org), message);
      print({ committed: org });
      return 0;
    }
    if (args[0] === 'hits') {
      const org = args[1];
      if (!org) throw new Error('usage: sous memory hits <org>');
      const hits = new Map<string, { count: number; last: string }>();
      const log = join(orgDir(org), 'events.jsonl');
      for (const line of existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) {
        const e = JSON.parse(line) as { type: string; at: string; findings?: { memory?: string[] }[] };
        if (e.type !== 'reviewed') continue;
        for (const ref of (e.findings ?? []).flatMap((f) => f.memory ?? [])) hits.set(ref, { count: (hits.get(ref)?.count ?? 0) + 1, last: e.at });
      }
      print(Object.fromEntries([...hits.entries()].sort((a, b) => b[1].last.localeCompare(a[1].last))));
      return 0;
    }
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { paths: { type: 'string' }, replay: { type: 'boolean' } } });
    const [org, rawRepo, n] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous memory <org> <owner/repo> <number> [--paths <JSON file with the paths to match>] [--replay] | sous memory hits <org>');
    // A capped review reads some of the PR's files: rules for the others would only be read for nothing.
    const only = values.paths ? new Set(readJson<string[]>(values.paths, [])) : null;
    const profile = loadProfile(org);
    const gh = await ghFor(profile.ghAccount);
    const files = (await getAll<{ filename: string; patch?: string }>(gh, `repos/${repo}/pulls/${n}/files?per_page=100`)).filter((f) => !isNoise(f.filename) && (!only || only.has(f.filename)));
    // On a replay, a rule learned from this very PR is the answer.
    const bullets = memoryBullets(org).filter((b) => !values.replay || !namesPr(b.raw, repo, n));
    const hits = searchMemory(bullets, files.map((f) => f.filename), diffTerms(files), 40, repo);
    print(hits.map((h) => ({ at: `${h.bullet.file}:${h.bullet.line}`, score: h.score, trust: h.bullet.trust, matchedBy: h.matchedBy, text: h.bullet.raw })));
    return 0;
  },

  /**
   * Checks every cited fact against the repo: `stale` when its file changed after the pinned commit,
   * `gone` when the file no longer exists. `--pin` records today's commit on unpinned cites;
   * `--retire` removes bullets whose every cited file is gone. Changes are committed to memory.
   */
  async facts(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { pin: { type: 'boolean' }, retire: { type: 'boolean' } } });
    const [org] = positionals;
    if (!org) throw new Error('usage: sous facts <org> [--pin] [--retire]');
    const profile = loadProfile(org);
    const gh = await ghFor(profile.ghAccount);
    const defaultRepo = profile.ruleSources[0]?.split(':')[0];
    const latestCache = new Map<string, string | null | 'deleted' | 'branch'>();
    const latest = async (c: Cite): Promise<string | null | 'deleted' | 'branch'> => {
      const repo = c.repo ?? defaultRepo;
      if (!repo) return null;
      const key = `${repo}:${c.path}`;
      if (!latestCache.has(key)) {
        const commits = await get<{ sha: string }[]>(gh, `repos/${repo}/commits?path=${encodeURIComponent(c.path)}&per_page=1`).catch(() => []);
        const exists = await get(gh, `repos/${repo}/contents/${c.path}`).then(() => true, () => false);
        latestCache.set(key, exists ? (commits[0]?.sha ?? null) : 'deleted');
      }
      const onMain = latestCache.get(key)!;
      if (!c.sha || onMain === null || (onMain !== 'deleted' && onMain.startsWith(c.sha))) return onMain;
      // A fact pinned to a PR branch's commit holds at that commit until the PR merges.
      const reached = `${repo}@${c.sha}`;
      if (!latestCache.has(reached)) latestCache.set(reached, await get<{ status?: string }>(gh, `repos/${repo}/compare/${c.sha}...HEAD`).then((r) => r.status ?? null, () => null));
      if (onMain !== 'deleted' && latestCache.get(reached) !== 'diverged') return onMain;
      const pinned = `${key}@${c.sha}`;
      if (!latestCache.has(pinned)) latestCache.set(pinned, await get(gh, `repos/${repo}/contents/${c.path}?ref=${c.sha}`).then(() => 'branch' as const, () => 'deleted' as const));
      return latestCache.get(pinned)!;
    };
    const report: { at: string; state: string; cite: string }[] = [];
    let changed = 0;
    for (const dir of ['rules', 'system', 'candidates']) {
      const d = join(orgDir(org), dir);
      if (!existsSync(d)) continue;
      for (const f of readdirSync(d).filter((x) => x.endsWith('.md'))) {
        const path = join(d, f);
        const lines = readFileSync(path, 'utf8').split('\n');
        for (const b of parseBullets(`${dir}/${f}`, lines.join('\n')).filter((b) => b.cites.length)) {
          const states = await Promise.all(b.cites.map(async (c) => ({ c, s: factState(c, await latest(c)), sha: await latest(c) })));
          for (const { c, s } of states) if (s !== 'current') report.push({ at: `${b.file}:${b.line}`, state: s, cite: `${c.repo ?? defaultRepo}:${c.path}${c.sha ? `@${c.sha}` : ''}` });
          if (values.retire && states.every((x) => x.s === 'gone')) {
            lines[b.line - 1] = '\u0000';
            changed++;
          } else if (values.pin && states.some((x) => x.s === 'unpinned')) {
            lines[b.line - 1] = pinBullet(b.raw, states.map(({ c, s, sha }) => (s === 'unpinned' && typeof sha === 'string' ? { ...c, sha } : c)));
            changed++;
          }
        }
        // An unchanged file is left alone, so an agent's next Edit doesn't fail on "modified since read".
        const next = lines.filter((l) => l !== '\u0000').join('\n');
        if (next !== readFileSync(path, 'utf8')) writeFileSync(path, next);
      }
    }
    if (changed) await commitMemory(orgDir(org), `facts: ${values.retire ? 'retire facts whose files are gone' : ''}${values.pin ? ' pin unpinned cites' : ''}`.trim());
    print({ changed, notCurrent: report });
    return 0;
  },

  /**
   * Token use per subagent for one Claude Code session, read from its transcripts. Defaults to the
   * newest session run from this folder. With --org, logs it as a usage event.
   */
  async tokens(args) {
    const { values } = parseArgs({ args, options: { session: { type: 'string' }, org: { type: 'string' }, label: { type: 'string' }, cwd: { type: 'string' }, since: { type: 'string' } } });
    const projects = projectsDir(values.cwd ?? process.cwd());
    if (!existsSync(projects)) throw new Error(`no Claude Code transcripts at ${projects}`);
    const session =
      values.session ??
      readdirSync(projects)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({ id: f.replace(/\.jsonl$/, ''), t: statSync(join(projects, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)[0]?.id;
    if (!session) throw new Error('no sessions found');
    const mainLog = readFileSync(join(projects, `${session}.jsonl`), 'utf8');
    // A session that already logged usage is costed from that point on, so a second review isn't the session's whole total.
    const since = values.since ?? (values.org ? readEvents(values.org).filter((e) => e.type === 'usage' && e.session === session).at(-1)?.at : undefined);
    const floor = since ? Date.parse(since) : undefined;
    const byAgent: Record<string, Record<string, Usage>> = { main: usageByModel(mainLog, floor) };
    const subDir = join(projects, session, 'subagents');
    const subLogs = subagentLogs(subDir).map((f) => ({ f, log: readFileSync(f, 'utf8') }));
    // Time with every transcript idle is the machine asleep: it is left out of every span and reported apart.
    const gaps = sleepGaps([mainLog, ...subLogs.map((s) => s.log)], floor);
    const slept = gapSeconds(gaps);
    // Wall time: the main session's span is the run's; a type's is the sum of its subagents' spans.
    const seconds: Record<string, number> = { main: spanSeconds(mainLog, floor, gaps) };
    for (const { f, log } of subLogs) {
      const meta = readJson<{ agentType?: string }>(f.replace(/\.jsonl$/, '.meta.json'), {});
      const type = meta.agentType ?? 'unknown';
      byAgent[type] = mergeUsage(byAgent[type] ?? {}, usageByModel(log, floor));
      seconds[type] = (seconds[type] ?? 0) + spanSeconds(log, floor, gaps);
    }
    const totals = Object.values(byAgent).reduce((t, u) => mergeUsage(t, u), {} as Record<string, Usage>);
    if (values.org) logEvent(values.org, 'usage', { session, label: values.label ?? '', byAgent, totals, seconds, ...(slept ? { slept } : {}), ...(since ? { since } : {}) });
    print({ session, byAgent, totals, seconds, ...(slept ? { slept } : {}) });
    return 0;
  },

  /**
   * A cache key for one stage of an eval case: the same head, base, prompts and memory give the same
   * key, so a rerun reuses the stage's output instead of paying for it again.
   */
  async stagekey(args) {
    const [org, stage, head, lens] = args;
    if (!org || !stage || !head) throw new Error('usage: sous stagekey <org> <lens|verifier> <head> [lens]');
    const here = join(import.meta.dirname, '..');
    const hashFile = (p: string) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'none');
    const memoryHead = (await run('git', ['rev-parse', 'HEAD'], { cwd: orgDir(org) }).catch(() => ({ stdout: 'none' }))).stdout.trim();
    const parts = [stage, lens ?? '', head, hashFile(join(here, '.claude', 'agents', `${stage}.md`)), lens ? hashFile(join(here, 'prompts', 'lenses', `${lens}.md`)) : '', hashFile(join(meDir(), 'habits.md')), memoryHead];
    const key = createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 24);
    const path = join(sousHome(), 'cache', 'stages', `${key}.json`);
    print({ key, path, cached: existsSync(path) });
    return 0;
  },

  /** What Sous has done in an org, from its event log: reviews, findings, refusals, drops and token use. */
  async stats(args) {
    const [org, sinceArg] = args;
    if (!org) throw new Error('usage: sous stats <org> [since ISO date]');
    const since = sinceArg ?? new Date(Date.now() - 30 * 86_400_000).toISOString();
    const events = readEvents(org).filter((e) => e.at >= since) as { at: string; type: string; event?: string; findings?: { severity: string }[]; totals?: Record<string, Usage> }[];
    const count = (f: (e: (typeof events)[number]) => boolean) => events.filter(f).length;
    const severities: Record<string, number> = {};
    for (const e of events.filter((e) => e.type === 'reviewed')) for (const f of e.findings ?? []) severities[f.severity] = (severities[f.severity] ?? 0) + 1;
    const tokens = events.filter((e) => e.type === 'usage').reduce((t, e) => mergeUsage(t, e.totals ?? {}), {} as Record<string, Usage>);
    // One read per PR Sous reviewed in the window, for when it opened and merged.
    const gh = await ghFor(loadProfile(org).ghAccount);
    const prTimes: Record<string, { createdAt: string; mergedAt: string | null }> = {};
    for (const pr of new Set(events.filter((e) => e.type === 'reviewed').map((e) => (e as { pr?: string }).pr).filter((p): p is string => !!p))) {
      const [repo, n] = pr.split('#');
      const p = await get<{ created_at: string; merged_at: string | null }>(gh, `repos/${repo}/pulls/${n}`).catch(() => null);
      if (p) prTimes[pr] = { createdAt: p.created_at, mergedAt: p.merged_at };
    }
    print({
      since,
      reviews: { posted: count((e) => e.type === 'reviewed' && e.event !== 'NONE'), nothingToPost: count((e) => e.type === 'reviewed' && e.event === 'NONE'), requestChanges: count((e) => e.event === 'REQUEST_CHANGES') },
      findings: severities,
      refusedByLint: count((e) => e.type === 'lint-refused'),
      droppedAtPost: count((e) => e.type === 'dropped'),
      rebaseSkips: count((e) => e.type === 'rebase-skip'),
      replies: count((e) => e.type === 'replied'),
      resolved: count((e) => e.type === 'resolved'),
      dismissed: count((e) => e.type === 'dismissed'),
      quality: qualityAverages(events as LoggedEvent[]),
      cycle: cycleTimes(events as LoggedEvent[], prTimes),
      tokens,
    });
    return 0;
  },

  /** The last run for the learning round: its problems, its cost and time, and the recent median. */
  async retro(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { session: { type: 'string' }, pr: { type: 'string', multiple: true } } });
    const [org, since] = positionals;
    if (!org || !since || Number.isNaN(Date.parse(since))) throw new Error('usage: sous retro <org> <run start ISO time> [--session <id>] [--pr owner/repo#n ...]');
    print(retro(readEvents(org), since, 10, { session: values.session, prs: values.pr }));
    return 0;
  },

  /** The run's last message: each PR it touched, linked, with the comments, replies and resolved threads it posted. */
  async summary(args) {
    const [org, since] = args;
    if (!org || !since || Number.isNaN(Date.parse(since))) throw new Error('usage: sous summary <org> <run start ISO time>');
    console.log(runSummary(readEvents(org), since));
    return 0;
  },

  /** Logs the review-judge's scores for this run's reviews, after checking every score is there and in range. */
  async quality(args) {
    const [org, file] = args;
    if (!org || !file) throw new Error('usage: sous quality <org> <scores.json>');
    const all = checkScores(JSON.parse(readFileSync(file, 'utf8')));
    const reviews = unscored(readEvents(org), all);
    for (const r of reviews) logEvent(org, 'scored', { pr: r.pr, scores: r.scores, low: r.low });
    print({ scored: reviews.length, alreadyScored: all.length - reviews.length, low: reviews.filter((r) => r.low.length).map((r) => r.pr) });
    return 0;
  },

  /** How deep to review: lenses, the missed pass and risk drivers, from the changed paths alone. */
  async plan(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { since: { type: 'string' }, session: { type: 'string' }, 'one-reader': { type: 'boolean' } } });
    const [org, rawRepo, n] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous plan <org> <owner/repo> <number> [--since <reviewed head> [--one-reader]] [--session <session id>]');
    // Another live session is reviewing this PR: its drafts are work in progress, never stale.
    const holder = values.session ? prLockHolder(org, prKey(repo, Number(n))) : null;
    const othersDrafts = holder !== null && holder !== values.session;
    const profile = loadProfile(org);
    // An earlier review of this PR that never posted leaves drafts at the paths this one writes; move them aside.
    const drafts = join(orgDir(org), 'drafts');
    // `<repo>-<n>-<head12>.` exactly, so repo `web` PR 1 never takes repo `web-1`'s files; checkout's diff stays.
    const own = new RegExp(`^${repo.split('/')[1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-${n}-[0-9a-f]{12}\\.`);
    const old = existsSync(drafts) ? readdirSync(drafts, { withFileTypes: true }).filter((e) => e.isFile() && own.test(e.name) && !/\.(diff|checkout\.json)$/.test(e.name)) : [];
    if (old.length && !othersDrafts) {
      const dest = join(drafts, `stale-${new Date().toISOString().slice(0, 10)}`);
      mkdirSync(dest, { recursive: true });
      for (const e of old) renameSync(join(drafts, e.name), join(dest, e.name));
    }
    const gh = await ghFor(profile.ghAccount);
    const pull = await get<{ body: string | null; base: { ref: string }; head: { sha?: string; repo: { default_branch: string } | null } }>(gh, `repos/${repo}/pulls/${n}`);
    const clone = join(sousHome(), 'cache', repo);
    const atBase = (path: string): string => {
      try {
        return execFileSync('git', ['show', `origin/${pull.base.ref}:${path}`], { cwd: clone, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        return '';
      }
    };
    // What the repo itself declares generated, read at the base (never the head, which could hide its own changes).
    const declared = existsSync(clone) ? generatedGlobs(atBase('.gitattributes'), atBase('.coderabbit.yaml')) : [];
    const generated = (p: string) => declared.some((g) => matchesGlob(p, g));
    const listed = (await getAll<{ filename: string; status?: string; additions: number; deletions: number; patch?: string }>(gh, `repos/${repo}/pulls/${n}/files?per_page=100`)).filter((f) => !isNoise(f.filename) && !generated(f.filename));
    // GitHub sends no patch for a file too large to diff (or binary): no line of it takes an inline comment.
    const noPatch = listed.filter((f) => f.patch === undefined && f.additions + f.deletions > 0).map((f) => f.filename);
    // After a parent PR is squash-merged, the stacked branch still carries the parent's commits, so the API lists
    // files whose content the base tip already has. The two-dot diff (head against the base tip) leaves them out.
    let alreadyOnBase: string[] = [];
    if (existsSync(clone) && pull.head.sha) {
      try {
        const differs = new Set(execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', `origin/${pull.base.ref}`, pull.head.sha], { cwd: clone, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean));
        alreadyOnBase = listed.filter((f) => !differs.has(f.filename)).map((f) => f.filename);
      } catch {
        // The clone lacks the head or the base: keep GitHub's list.
      }
    }
    const whole = listed.filter((f) => !alreadyOnBase.includes(f.filename)).map(({ patch: _patch, ...f }) => f);
    let files = whole;
    if (values.since) {
      // An incremental review is sized by what its checkout found new. GitHub's compare list is the fallback: it
      // holds the base's files after a merge, stops at 300, and covers the whole PR after a rebase.
      const own = new Map(files.map((f) => [f.filename, f]));
      const head = pull.head.sha ?? '';
      const checkout = readJson<{ scope?: { changed?: string[] }; sinceNumstat?: { file: string; added: number; deleted: number }[] }>(join(drafts, `${repo.split('/')[1]}-${n}-${head.slice(0, 12)}.since-${values.since.slice(0, 12)}.checkout.json`), {});
      if (checkout.scope?.changed) {
        const size = new Map((checkout.sinceNumstat ?? []).map((r) => [r.file, r]));
        files = checkout.scope.changed.flatMap((f) => (own.has(f) ? [{ ...own.get(f)!, ...(size.has(f) ? { additions: size.get(f)!.added, deletions: size.get(f)!.deleted } : {}) }] : []));
      } else {
        const range = (await get<{ files?: { filename: string; additions: number; deletions: number }[] }>(gh, `repos/${repo}/compare/${values.since}...${head}`)).files ?? [];
        if (range.length < 300) files = range.filter((f) => own.has(f.filename));
      }
    }
    const key = prKey(repo, Number(n));
    // Files an earlier run's cap left unread join an incremental review, after its own files.
    const carried = values.since ? carriedFor(org, key, pull.head.sha ?? '').filter((c) => whole.some((f) => f.filename === c)) : [];
    for (const c of carried) if (!files.some((f) => f.filename === c)) files = [...files, whole.find((f) => f.filename === c)!];
    const stacked = pull.base.ref !== (pull.head.repo?.default_branch ?? 'main');
    const p = plan(files, { stacked, orgRules: profile.ruleSources.length > 0, body: stripHidden(pull.body ?? '').text, carried, incremental: !!values.since, oneReader: !!values.since && values['one-reader'] });
    if (pull.head.sha) recordCapped(org, key, pull.head.sha, p.capped, carried);
    if (p.tooLarge) logEvent(org, 'skipped', { pr: key, why: `too large: ${files.reduce((s, f) => s + f.additions + f.deletions, 0)} changed lines; name the commit range to review or retarget the base` });
    const out = { ...p, ...(values.since ? { since: values.since } : {}), ...(carried.length ? { carried } : {}), ...(noPatch.length ? { noPatch } : {}), ...(alreadyOnBase.length ? { alreadyOnBase } : {}) };
    // `post` reads the risk here: a review at 40 or more needs its adversarial round.
    if (pull.head.sha && existsSync(drafts) && !othersDrafts) writeJson(join(drafts, `${repo.split('/')[1]}-${n}-${pull.head.sha.slice(0, 12)}.plan.json`), out);
    print({ ...out, ...(old.length ? { staleDraftsMoved: old.length } : {}) });
    return 0;
  },

  /**
   * Freezes code the PR body and its linked issues point to, pinned to a commit, as evidence.
   * Never copies a private repo's code into a review of a public repo.
   */
  async links(args) {
    const [org, rawRepo, n] = args;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n) throw new Error('usage: sous links <org> <owner/repo> <number>');
    const profile = loadProfile(org);
    const gh = await ghFor(profile.ghAccount);
    const pull = await get<{ body: string | null }>(gh, `repos/${repo}/pulls/${n}`);
    const prRepo = await get<{ private: boolean }>(gh, `repos/${repo}`);
    let text = pull.body ?? '';
    for (const m of text.matchAll(/(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\s+#(\d+)/gi)) {
      text += `\n${(await get<{ body: string | null }>(gh, `repos/${repo}/issues/${m[1]}`).catch(() => ({ body: '' }))).body ?? ''}`;
    }
    const dir = join(orgDir(org), 'drafts', `${repo.split('/')[1]}-${n}-links`);
    mkdirSync(dir, { recursive: true });
    const saved: { link: string; sha: string; file: string }[] = [];
    const skipped: { link: string; why: string }[] = [];
    for (const l of codeLinks(text).slice(0, 10)) {
      const link = `${l.owner}/${l.repo}@${l.ref}:${l.path}`;
      const target = await get<{ private: boolean }>(gh, `repos/${l.owner}/${l.repo}`).catch(() => null);
      if (!target) {
        skipped.push({ link, why: 'repo not readable' });
        continue;
      }
      if (target.private && !prRepo.private) {
        skipped.push({ link, why: 'private code is never copied into a public repo review' });
        continue;
      }
      // A ref with slashes (a branch like agent/x) is tried at each split point.
      const parts = `${l.ref}/${l.path}`.split('/');
      let done = false;
      for (let i = 1; i < parts.length && !done; i++) {
        const ref = parts.slice(0, i).join('/');
        const path = parts.slice(i).join('/');
        const commit = await get<{ sha: string }>(gh, `repos/${l.owner}/${l.repo}/commits/${encodeURIComponent(ref)}`).catch(() => null);
        if (!commit) continue;
        const content = await get<{ content?: string; encoding?: string }>(gh, `repos/${l.owner}/${l.repo}/contents/${path}?ref=${commit.sha}`).catch(() => null);
        if (!content?.content) continue;
        const lines = Buffer.from(content.content, 'base64').toString('utf8').split('\n');
        const [from, to] = l.lines ?? [1, lines.length];
        const file = join(dir, `${l.owner}__${l.repo}__${path.replaceAll('/', '__')}@${commit.sha.slice(0, 12)}`);
        writeFileSync(file, lines.slice(Math.max(0, from - 21), to + 20).map((t, k) => `${Math.max(1, from - 20) + k}\t${t}`).join('\n'));
        saved.push({ link, sha: commit.sha, file });
        done = true;
      }
      if (!done) skipped.push({ link, why: 'ref or path not found' });
    }
    print({ saved, skipped });
    return 0;
  },

  /**
   * Everything a review needs before its first subagent, in one call: the checkout, the plan, the linked code, the
   * PR's words and the context file the lenses read. Exits as `checkout` does: 3 when the PR merged or closed, 4
   * when it was pushed since (run it again at the printed `now`).
   */
  async prepare(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { since: { type: 'string' }, 'one-reader': { type: 'boolean' }, session: { type: 'string' }, replay: { type: 'boolean' }, before: { type: 'string' }, exclude: { type: 'string' } } });
    const [org, rawRepo, n, head, baseArg] = positionals;
    const repo = rawRepo && org ? repoArg(org, rawRepo) : rawRepo;
    if (!org || !repo || !n || !head || !baseArg || (values.replay && !values.before)) throw new Error('usage: sous prepare <org> <owner/repo> <number> <head> <base> [--since <reviewed head> [--one-reader]] [--session <id>] [--replay --before <iso> --exclude <login>]');
    // Each part is this CLI's own command, so it means the same here as when an agent runs it alone.
    const self = async (...a: string[]) =>
      run(process.execPath, [join(import.meta.dirname, 'cli.ts'), ...a], { maxBuffer: 256 * 1024 * 1024 }).then(
        (r) => ({ code: 0, out: r.stdout }),
        (e: { code?: number; stdout?: string; stderr?: string; message: string }) => {
          if (typeof e.code === 'number' && e.stdout?.trim()) return { code: e.code, out: e.stdout };
          throw new Error(`${a[0]}: ${(e.stderr || e.message).trim()}`);
        },
      );
    const sinceArgs = values.since ? ['--since', values.since] : [];
    const checked = await self('checkout', org, repo, n, head, baseArg, ...sinceArgs, ...(values.replay ? ['--replay', '--before', values.before!] : []));
    const checkout = JSON.parse(checked.out) as ContextInput['checkout'] & { nothingNew?: string; checkoutFile: string; baseConventions: string[] };
    if (checked.code !== 0 || checkout.nothingNew) {
      console.log(checked.out.trim());
      return checked.code;
    }
    const profile = loadProfile(org);
    const gh = await ghFor(profile.ghAccount);
    type Pull = { number: number; title: string; body: string | null; user: { login: string } | null; head: { ref: string; sha: string; repo: { default_branch: string } | null }; base: { ref: string } };
    const live = await get<Pull>(gh, `repos/${repo}/pulls/${n}`);
    const pull = values.replay ? { ...live, ...(await wordsAt(gh, repo, n, live, values.before!)) } : live;
    const base = checkout.baseRef.replace(/^origin\//, '');
    // A replay case is the PR as it was: it is planned from its own checkout, never from the live PR.
    const planned = values.replay
      ? plan(checkout.files.filter((f) => !isNoise(f.path)).map((f) => ({ filename: f.path, additions: f.added, deletions: f.deleted })), { stacked: !SHA.test(baseArg) && baseArg !== (pull.head.repo?.default_branch ?? 'main'), orgRules: profile.ruleSources.length > 0, body: stripHidden(pull.body ?? '').text })
      : (JSON.parse((await self('plan', org, repo, n, ...sinceArgs, ...(values['one-reader'] ? ['--one-reader'] : []), ...(values.session ? ['--session', values.session] : []))).out) as ContextInput['plan'] & ReturnType<typeof plan>);
    if (!values.replay && !planned.tooLarge) await startCheck(profile, repo, Number(n), head);
    if (planned.tooLarge) {
      print({ tooLarge: true, files: checkout.files.length, base });
      return 0;
    }
    const stem = join(orgDir(org), 'drafts', `${repo.split('/')[1]}-${n}-${head.slice(0, 12)}`);
    const clone = join(sousHome(), 'cache', repo);
    const { stdout: token } = await run('gh', ['auth', 'token', '--user', profile.ghAccount]);
    const env = { ...process.env, GH_TOKEN: token.trim() };
    const git = async (cwd: string, ...a: string[]) => (await run('git', ['-c', 'core.quotePath=false', ...a], { cwd, env, maxBuffer: 256 * 1024 * 1024 })).stdout;
    const prText = `${stem}.pr-text.md`;
    const words = [...(values.before ? ['--before', values.before] : []), ...(values.exclude ? ['--exclude', values.exclude] : [])];
    const shown = (x: Comment & { created_at?: string; submitted_at?: string; updated_at?: string }) => visibleAt(x, values.before, values.exclude);
    const parse = async <T>(p: Promise<{ out: string }>, none: T): Promise<T> => p.then((r) => JSON.parse(r.out) as T, () => none);
    const diff = readFileSync(checkout.diffFile, 'utf8');
    const paths = checkout.files.map((f) => f.path);
    const capped = new Set(planned.capped);
    const reviewed = planned.order.filter((f) => !capped.has(f));
    const reviewedFile = `${stem}.reviewed.json`;
    writeJson(reviewedFile, reviewed);

    const [, linked, owned, skills, threads, memory, comments, reviews, conversation, checks, open] = await Promise.all([
      self('prtext', org, repo, n, '--out', prText, ...words),
      // It reads today's description: on a replay, only when that is still the one the review saw.
      parse<{ saved: { link: string; file: string }[]; skipped: { link: string; why: string }[] }>(values.replay && pull.body !== (live.body ?? '') ? Promise.reject(new Error('edited since')) : self('links', org, repo, n), { saved: [], skipped: [] }),
      parse<{ unowned: unknown[] }>(self('owners', org, repo, n, base), { unowned: [] }),
      parse<{ name: string; file: string | null }[]>(self('skills', org, repo, n), []),
      // Which threads are resolved today says which points were right.
      values.replay ? [] : parse<ContextInput['threads']>(self('threads', org, repo, n), []),
      parse<{ at: string; trust: string; text: string }[]>(self('memory', org, repo, n, '--paths', reviewedFile, ...(values.replay ? ['--replay'] : [])), []),
      getAll<Comment>(gh, `repos/${repo}/pulls/${n}/comments?per_page=100`),
      getAll<Comment>(gh, `repos/${repo}/pulls/${n}/reviews?per_page=100`),
      getAll<Comment>(gh, `repos/${repo}/issues/${n}/comments?per_page=100`),
      values.replay ? null : get<{ check_runs: CheckRun[] }>(gh, `repos/${repo}/commits/${head}/check-runs?per_page=100`).then((r) => r.check_runs),
      values.replay ? [] : getAll<Pull>(gh, `repos/${repo}/pulls?state=open&per_page=100`),
    ]);

    const [ciLogs, screenshots] = await Promise.all([saveFailedLogs(gh, repo, checks ?? [], prText), saveScreenshots(gh, repo, Number(n), pull.body, prText)]);

    // Sibling PRs: same base, files in the deepest folder all of this PR's files share. At the repo's root everything is a sibling, so none is listed.
    const dirs = paths.map((p) => p.split('/').slice(0, -1));
    const shared = (dirs[0] ?? []).filter((_, i) => dirs.every((d) => d.slice(0, i + 1).join('/') === dirs[0]!.slice(0, i + 1).join('/'))).join('/');
    const others = open.filter((p) => p.number !== Number(n));
    const near = shared ? others.filter((p) => p.base.ref === base).slice(0, 15) : [];
    const siblings = (await mapLimit(near, 6, async (p) => ({ number: p.number, head: p.head.sha, files: (await getAll<{ filename: string }>(gh, `repos/${repo}/pulls/${p.number}/files?per_page=100`).catch(() => [])).map((f) => f.filename).filter((f) => f.startsWith(`${shared}/`) && !paths.includes(f)) }))).filter((p) => p.files.length).slice(0, 10);
    const parent = others.find((p) => p.head.ref === base);
    const above: Pull[] = [];
    for (let refs = [pull.head.ref]; refs.length; ) {
      const next = others.filter((p) => refs.includes(p.base.ref) && !above.includes(p));
      above.push(...next);
      refs = next.map((p) => p.head.ref);
    }
    const tops = above.filter((p) => !above.some((q) => q.base.ref === p.head.ref));

    // Rule files as the base has them, copied out so every lens opens the same ones without git.
    const rulesDir = `${stem}.rules`;
    mkdirSync(rulesDir, { recursive: true });
    const rules: ContextInput['rules'] = [];
    const copy = (path: string, text: string, why: string, headings: string[]) => {
      const file = join(rulesDir, path.replaceAll('/', '__'));
      writeFileSync(file, text);
      rules.push({ path, copy: file, headings, why });
    };
    const outline = (text: string) => text.split('\n').flatMap((l, i) => (/^#{1,3} /.test(l) ? [`${i + 1}: ${l.replace(/^#+ /, '')}`] : [])).slice(0, 40);
    for (const path of checkout.baseConventions) {
      const text = await git(clone, 'show', `origin/${base}:${path}`).catch(() => null);
      if (text) copy(path, text, path.includes('/') ? `covers ${path.slice(0, path.lastIndexOf('/'))}/` : 'the whole repo', outline(text));
    }
    const terms = [...diffTerms(diffFiles(diff).filter((f) => !capped.has(f.filename))), ...reviewed.flatMap((p) => p.split(/[/._-]/))];
    for (const source of profile.ruleSources) {
      const [from, path] = [source.slice(0, source.indexOf(':')), source.slice(source.indexOf(':') + 1).replace(/\/$/, '')];
      const cwd = join(sousHome(), 'cache', from);
      const ref = from.toLowerCase() === repo.toLowerCase() ? `origin/${base}` : 'origin/HEAD';
      if (!existsSync(cwd) || rules.some((r) => r.path === path && ref !== 'origin/HEAD')) continue;
      // Every line of the source in one read, by file: a folder of decisions has hundreds.
      const lines = await git(cwd, 'grep', '-I', '-n', '', ref, '--', path).catch(() => '');
      const files = new Map<string, string[]>();
      for (const l of lines.split('\n')) {
        const m = /^[^:]+:(.+?):\d+:(.*)$/.exec(l);
        if (m) files.set(m[1]!, [...(files.get(m[1]!) ?? []), m[2]!]);
      }
      const all = [...files].map(([p, l]) => ({ path: p, text: l.join('\n') }));
      if (all.length === 1) copy(all[0]!.path, all[0]!.text, 'a rule source', outline(all[0]!.text));
      else for (const hit of relevant(all, terms)) {
        const text = all.find((f) => f.path === hit.path)!.text;
        copy(hit.path, text, `matches ${hit.hits.join(', ')}`, [/^description: (.+)$/m.exec(text)?.[1] ?? outline(text)[0] ?? ''].filter(Boolean));
      }
    }

    const added: ContextInput['added'] = {};
    for (const part of diff.split(/^(?=diff --git )/m).filter((p) => /^new file mode /m.test(p))) {
      const path = /^diff --git a\/.+? b\/(.+)$/m.exec(part)![1]!;
      const file = join(checkout.tree, path);
      if (!existsSync(file) || !planned.order.includes(path)) continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      const name = path.endsWith('.md') ? /^## (.+)$/ : /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:const|let|function|class|type|interface|enum|def)\s+([A-Za-z_$][\w$]*)/;
      added[path] = { lines: lines.length, names: lines.flatMap((l) => name.exec(l)?.[1] ?? []) };
    }

    const names = changedNames(diff);
    const elsewhere = names.length ? await parse<{ repo: string; matches?: string[]; error?: string }[]>(self('grep', org, repo, ...names.slice(0, 5)), [{ repo: '*', error: 'the search failed' }]) : [];
    const failed = elsewhere.some((r) => r.error);
    const uses = await Promise.all(names.map(async (name, i) => {
      const inRepo = (await git(clone, 'grep', '-l', '-w', '-F', name, head).catch(() => '')).split('\n').filter(Boolean).map((l) => l.slice(l.indexOf(':') + 1)).filter((f) => !paths.includes(f)).slice(0, 8);
      const hits = elsewhere.filter((r) => r.matches?.length).map((r) => r.repo);
      return { name, inRepo, elsewhere: i >= 5 ? 'not established' : `${hits.length ? `a match for one of these names in ${[...new Set(hits)].join(', ')}` : 'no match'}${failed ? '; the search did not finish, so not established' : ''}` };
    }));

    // What earlier reviews checked and dropped is on no thread, so a lens would raise it again.
    const last = values.since ? sinceReview(org, repo, n, values.since) : { dropped: [], opened: [] };

    // Only the main session can call the org's knowledge base, so it asks and saves the answers. It knows today, so a replay never asks.
    const graph = profile.knowledgeGraph && !values.replay ? { mcp: profile.knowledgeGraph.mcp, file: `${stem}.graph.md`, repo: repo.split('/')[1]!, names, paths: reviewed.filter((f) => !isNoise(f)).slice(0, 5) } : null;
    const questionsFile = join(orgDir(org), 'questions.md');
    const contextFile = `${stem}.context.md`;
    writeFileSync(contextFile, renderContext({
      repo, number: Number(n), head, title: stripHidden(pull.title).text, base: values.replay ? baseArg : base, headRef: pull.head.ref, prText, checkout, ...(values.since ? { since: values.since } : {}), plan: planned, added,
      stacked: { ...(parent ? { parent: { number: parent.number, head: parent.head.sha } } : {}), children: others.filter((p) => p.base.ref === pull.head.ref).map((p) => ({ number: p.number, ref: p.head.ref, head: p.head.sha })), above: above.map((p) => p.number), tops: tops.map((p) => ({ number: p.number, head: p.head.sha })), siblings },
      comments: comments.filter(shown), threads, reviews: reviews.filter(shown), conversation: conversation.filter(shown), droppedBefore: last.dropped, openedBefore: last.opened, author: pull.user?.login ?? 'ghost', checks: checks?.map((x) => ({ name: x.name, conclusion: x.conclusion ?? x.status })) ?? null, ciLogs, screenshots, rules,
      // Best match first. No scoped rule is dropped, but past the first 40 (15 on a re-review) each is cut short; its `at` says where the rest is.
      memory: memory.map((m, i) => ({ at: m.at, trust: m.trust, text: trimBullet(m.text, values.since ? (i < 15 ? 500 : 200) : i < 40 ? 700 : 320) })),
      questions: (existsSync(questionsFile) ? openQuestions(readFileSync(questionsFile, 'utf8')) : []).filter((q) => !values.replay || !namesPr(`${q.heading}\n${q.body}`, repo, n)),
      checklists: checklists(reviewed, planned.lenses).map((x) => ({ file: join(import.meta.dirname, '..', 'prompts', 'checks', `${x.name}.md`), lens: x.lens })), ...(graph ? { graphFile: graph.file } : {}),
      unowned: owned.unowned, skills, links: [...linked.saved.map((l) => `${l.link}, saved at ${l.file}`), ...linked.skipped.map((l) => `${l.link}, not saved: ${l.why}`)], uses,
    }));
    print({
      contextFile, prText, tree: checkout.tree, diffFile: checkout.diffFile, ...(checkout.sinceDiffFile ? { sinceDiffFile: checkout.sinceDiffFile } : {}), draftStem: stem,
      risk: planned.risk, lenses: planned.lenses, ...(planned.light ? { light: true, fullLenses: planned.fullLenses } : {}), ...(planned.oneReader ? { oneReader: true } : {}), missedPass: planned.missedPass, secondPass: planned.secondPass, filesRead: planned.order.length - planned.capped.length, filesTotal: planned.order.length, capped: planned.capped.slice(0, 10), ...(graph ? { graph } : {}),
    });
    return 0;
  },

  /** Prints which of the given paths are noise (lockfiles, generated output), one per line. */
  async noise(args) {
    for (const p of args.filter(isNoise)) console.log(p);
    return 0;
  },

  async pause(args) {
    return setPaused(args[0], true);
  },
  async resume(args) {
    return setPaused(args[0], false);
  },
};

function setPaused(org: string | undefined, on: boolean): number {
  const c = loadConfig();
  let paused: Config['paused'];
  if (!org) paused = on;
  else {
    const list = Array.isArray(c.paused) ? c.paused : c.paused === true ? [...c.orgs] : [];
    paused = on ? [...new Set([...list, org])] : list.filter((o) => o !== org);
  }
  saveConfig({ ...c, paused });
  print({ paused });
  return 0;
}

const [cmd, ...rest] = process.argv.slice(2);
// Help reads this file's source and never runs a command, so every agent may call it.
if (cmd === 'help' || rest.includes('--help')) {
  const about = cmd === 'help' && !rest[0] ? null : helpFor(readFileSync(import.meta.filename, 'utf8'), cmd === 'help' ? rest[0]! : cmd!);
  console.log(about ?? `usage: sous <${Object.keys(commands).join('|')}>\n./bin/sous <command> --help describes one command`);
  process.exit(about || (cmd === 'help' && !rest[0]) ? 0 : 64);
}
// `headcheck ... --session <id>`: the head checks a review already makes between stages double as its heartbeat,
// so a review that outlasts the lock time keeps the org's run lock and its PR's lock.
const at = cmd === 'headcheck' ? rest.indexOf('--session') : -1;
if (at >= 0) {
  const [, session] = rest.splice(at, 2);
  const [org, repo, n] = rest;
  try {
    if (session && org && repo && n) touchLocks(org, prKey(repoArg(org, repo), Number(n)), session);
  } catch {
    // A bad org or repo name: the command itself reports it.
  }
}
const handler = cmd ? commands[cmd] : undefined;
if (!handler) {
  console.error(`usage: sous <${Object.keys(commands).join('|')}>`);
  process.exit(64);
}
handler(rest).then(
  // Output to a pipe is still on its way when a command ends: past 64 KB an immediate exit cuts it off.
  (code) => process.stdout.write('', () => process.exit(code)),
  (err: Error) => {
    console.error(err.message);
    process.exit(err instanceof LintError ? 2 : 1);
  },
);
