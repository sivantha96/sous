import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendLine, orgDir, readJson, writeJson } from './home.ts';

export interface PrState {
  /** Head commit Sous last reviewed. */
  head: string;
  reviewedAt: string;
  /** Ids of reviews Sous posted, so it only ever dismisses its own. */
  reviewIds: number[];
  /** Ids of inline comments Sous posted, so it can tell its comments from yours. */
  commentIds: number[];
  /** Ids of replies Sous posted in its own threads. */
  replyIds: number[];
  /** Teammate replies already judged, so each is handled once. */
  handled: number[];
  /** Reaction count last seen on each Sous comment, by comment id. */
  reactions: Record<string, number>;
  /** The merge base and patch id when Sous last reviewed: a push that keeps both can be reviewed as a delta, a rebase that keeps the patch id needs no review. */
  mergeBase?: string;
  patchId?: string;
  /** When the full panel last read this PR. Until PANEL_GAP_MINUTES later, one reader takes each push. */
  panelAt?: string;
  /** Pushes only one reader has read: the next panel reads everything after `since`, and Sous holds its approval until then. */
  owed?: { since: string };
}

/**
 * The least time between two full panels on one PR. Runs are hourly and a panel is recorded when it posts, some 20
 * minutes into its run, so 150 minutes gives a panel every third run.
 */
export const PANEL_GAP_MINUTES = 150;
export const panelDue = (pr: Pick<PrState, 'panelAt'>, now = Date.now()): boolean => !pr.panelAt || now - Date.parse(pr.panelAt) >= PANEL_GAP_MINUTES * 60_000;

/** What a finished review leaves owed. `since` is the head it read from, none for a review of the whole PR. */
export function afterReview(prev: Pick<PrState, 'panelAt' | 'owed'>, r: { since?: string; oneReader: boolean; panel: boolean }, now = new Date()): Pick<PrState, 'panelAt' | 'owed'> {
  if (r.oneReader && r.since) return { panelAt: prev.panelAt, owed: prev.owed ?? { since: r.since } };
  const covers = !r.since || !prev.owed || r.since === prev.owed.since;
  return { panelAt: r.panel ? now.toISOString() : prev.panelAt, owed: covers ? undefined : prev.owed };
}

export const emptyPr = (head: string): PrState => ({ head, reviewedAt: '', reviewIds: [], commentIds: [], replyIds: [], handled: [], reactions: {} });

export interface OrgState {
  prs: Record<string, PrState>;
}

export const prKey = (repo: string, n: number): string => `${repo}#${n}`;

/** `api` and `acme/api` both name the org's repo; agents pass either. An explicit other owner is kept, so `ask` and `post` still refuse it. */
export const repoArg = (org: string, repo: string): string => (repo.includes('/') ? repo : `${org}/${repo}`);

/** GitHub owner and repo names ignore case, so Sous's lookups by name do too. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The key a PR is already recorded under, in whatever case it was first written; else `key` itself. */
export const keyIn = (state: OrgState, key: string): string => (state.prs[key] ? key : (Object.keys(state.prs).find((k) => sameName(k, key)) ?? key));

/** The watched org's name as config spells it, or undefined when `org` isn't watched in any case. */
export const watchedOrg = (orgs: string[], org: string): string | undefined => orgs.find((o) => sameName(o, org));

const statePath = (org: string): string => join(orgDir(org), 'state.json');

function readState(org: string): OrgState {
  const s = readJson<{ prs?: Record<string, Partial<PrState>> }>(statePath(org), {});
  // Fill fields added after a PR was first recorded.
  const prs = Object.fromEntries(Object.entries(s.prs ?? {}).map(([k, v]) => [k, { ...emptyPr(v.head ?? ''), ...v } as PrState]));
  return { prs };
}

/** Each PR as it was when this copy of the state was loaded, so a save writes back only what this process changed. */
const loaded = new WeakMap<OrgState, Record<string, string>>();

export function loadState(org: string): OrgState {
  const s = readState(org);
  loaded.set(s, Object.fromEntries(Object.entries(s.prs).map(([k, v]) => [k, JSON.stringify(v)])));
  return s;
}

const union = (a: number[], b: number[]): number[] => [...new Set([...a, ...b])];

/** Two processes' versions of one PR: ids from both, fields and reaction counts from the one saving now. */
export function mergePr(onDisk: PrState | undefined, mine: PrState): PrState {
  if (!onDisk) return mine;
  return {
    ...onDisk,
    ...mine,
    reviewIds: union(onDisk.reviewIds, mine.reviewIds),
    commentIds: union(onDisk.commentIds, mine.commentIds),
    replyIds: union(onDisk.replyIds, mine.replyIds),
    handled: union(onDisk.handled, mine.handled),
    reactions: { ...onDisk.reactions, ...mine.reactions },
  };
}

/**
 * Runs and subagents save state in parallel, each from a copy it loaded minutes earlier. Saving
 * that whole copy wiped what others had saved since (a reply marked handled came back as new and
 * was answered again every hour). So a save takes a lock, re-reads the file, and writes back only
 * the PRs this copy changed, merged into what is on disk.
 */
export function saveState(org: string, s: OrgState): void {
  const before = loaded.get(s) ?? {};
  withStateLock(org, () => {
    const fresh = readState(org);
    for (const [k, v] of Object.entries(s.prs)) if (JSON.stringify(v) !== before[k]) fresh.prs[k] = mergePr(fresh.prs[k], v);
    writeJson(statePath(org), fresh);
    loaded.set(s, Object.fromEntries(Object.entries(s.prs).map(([k, v]) => [k, JSON.stringify(v)])));
  });
}

/** A lock folder next to the state file; one left by a crashed process for over 30 seconds is taken over. */
function withStateLock(org: string, fn: () => void): void {
  const lock = `${statePath(org)}.lock`;
  mkdirSync(orgDir(org), { recursive: true });
  const wait = new Int32Array(new SharedArrayBuffer(4));
  // About 10 seconds of 50 ms waits; a lock older than 30 seconds belongs to a process that died.
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 30_000 || i >= 200) rmSync(lock, { recursive: true, force: true });
      else Atomics.wait(wait, 0, 0, 50);
    }
  }
  try {
    fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export type EventType = 'reviewed' | 'deferred' | 'dismissed' | 'skipped' | 'lint-refused' | 'replied' | 'resolved' | 'reopened' | 'seen' | 'adopted' | 'dropped' | 'request-not-restored' | 'rebase-skip' | 'usage' | 'eval-started' | 'outbound-refused' | 'blocked' | 'scored' | 'moved' | 'post-failed' | 'reasked' | 'check-failed' | 'tally';

/** One append-only log every metric reads from. */
export function logEvent(org: string, type: EventType, data: Record<string, unknown>): void {
  appendLine(join(orgDir(org), 'events.jsonl'), { at: new Date().toISOString(), type, ...data });
}

export interface LoggedEvent {
  at: string;
  type: EventType;
  [key: string]: unknown;
}

export function readEvents(org: string): LoggedEvent[] {
  const log = join(orgDir(org), 'events.jsonl');
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as LoggedEvent) : [];
}

/**
 * One run per org at a time: each org runs on its own schedule, and a slow run must not overlap the
 * next one and review the same PRs twice. The lock names the Claude Code session holding it; a run
 * that dies leaves it behind, so it expires after LOCK_MINUTES.
 */
export const LOCK_MINUTES = 90;
/** `run` covers an org's reviews; `learn` its learning round, which outlasts them and must not hold up the next run. */
export type LockKind = 'run' | 'learn';

/**
 * Whether a scheduled run's learning round is due: at most one per `everyHours`, since each one costs as much however
 * few PRs it reads. `since` is where the last one began, so the next covers every review in between; null the first time.
 */
export function learnDue(org: string, everyHours: number, now = new Date()): { due: boolean; since: string | null } {
  const since = readJson<{ at?: string }>(learnedPath(org), {}).at ?? null;
  return { due: !since || now.getTime() - Date.parse(since) >= everyHours * 3_600_000, since };
}
export const recordLearnRound = (org: string, now = new Date()): void => writeJson(learnedPath(org), { at: now.toISOString() });
const learnedPath = (org: string): string => join(orgDir(org), 'learn-round.json');

const lockPath = (org: string, kind: LockKind = 'run'): string => join(orgDir(org), `${kind}.lock`);

export function takeLock(org: string, session: string, now = new Date(), kind: LockKind = 'run'): { ok: true } | { ok: false; heldBy: string; since: string } {
  const held = readJson<{ session?: string; at?: string } | null>(lockPath(org, kind), null);
  if (held?.session && held.session !== session && held.at && now.getTime() - Date.parse(held.at) < LOCK_MINUTES * 60_000) return { ok: false, heldBy: held.session, since: held.at };
  writeJson(lockPath(org, kind), { session, at: now.toISOString() });
  return { ok: true };
}

export function releaseLock(org: string, session: string, kind: LockKind = 'run'): boolean {
  const held = readJson<{ session?: string } | null>(lockPath(org, kind), null);
  if (held?.session !== session) return false;
  rmSync(lockPath(org, kind));
  return true;
}

// Lowercased, so two sessions naming one PR in different case share a lock on case-sensitive filesystems too.
const prLockPath = (org: string, key: string): string => join(orgDir(org), 'locks', `${key.toLowerCase().replace(/[^\w.-]+/g, '-')}.lock`);

/**
 * One Sous review of a PR at a time. Two sessions on one PR post the same points twice and race on
 * its threads. Taken with an exclusive create, so two sessions can't both win; a lock older than
 * LOCK_MINUTES belongs to a session that died and is taken over.
 */
export function takePrLock(org: string, key: string, session: string, now = new Date()): { ok: true } | { ok: false; heldBy: string; since: string } {
  const path = prLockPath(org, key);
  mkdirSync(join(orgDir(org), 'locks'), { recursive: true });
  const mine = JSON.stringify({ session, at: now.toISOString() });
  try {
    writeFileSync(path, mine, { flag: 'wx' });
    return { ok: true };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const held = readJson<{ session?: string; at?: string } | null>(path, null);
  if (held?.session && held.session !== session && held.at && now.getTime() - Date.parse(held.at) < LOCK_MINUTES * 60_000) return { ok: false, heldBy: held.session, since: held.at };
  writeJson(path, { session, at: now.toISOString() });
  return { ok: true };
}

export function releasePrLock(org: string, key: string, session: string): boolean {
  const path = prLockPath(org, key);
  const held = readJson<{ session?: string } | null>(path, null);
  if (held?.session !== session) return false;
  rmSync(path, { force: true });
  return true;
}

/** How many of an org's PR locks `session` holds, `except` one PR's: the reviews it has going. */
export function prLocksHeld(org: string, session: string, except: string, now = new Date()): number {
  const dir = join(orgDir(org), 'locks');
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).map((f) => join(dir, f)).filter((p) => p !== prLockPath(org, except) && prLockIn(p, now) === session).length;
}

const live = (held: { session?: string; at?: string } | null, now: Date): held is { session: string; at: string } => !!held?.session && !!held.at && now.getTime() - Date.parse(held.at) < LOCK_MINUTES * 60_000;

/** The session that holds a PR's lock now, or null when it is free or its holder's lock has expired. */
export function prLockHolder(org: string, key: string, now = new Date()): string | null {
  return prLockIn(prLockPath(org, key), now);
}

function prLockIn(path: string, now: Date): string | null {
  const held = readJson<{ session?: string; at?: string } | null>(path, null);
  return live(held, now) ? held.session : null;
}

/**
 * A working session says it is still alive: the org's run lock and the PR's lock get a new time when
 * `session` holds them. A long review never passes LOCK_MINUTES without a head check, so its locks
 * stay its own, while a session that died stops refreshing and is still taken over. Another
 * session's lock is never changed.
 */
export function touchLocks(org: string, key: string | null, session: string, now = new Date()): { run: boolean; pr: boolean } {
  const touch = (path: string): boolean => {
    const held = readJson<{ session?: string; at?: string } | null>(path, null);
    if (held?.session !== session) return false;
    writeJson(path, { ...held, at: now.toISOString() });
    return true;
  };
  return { run: touch(lockPath(org)), pr: key ? touch(prLockPath(org, key)) : false };
}

/**
 * PRs Sivantha asked Sous to review by hand (`/review <link>`). `sous post` only posts where Sous
 * was asked, and a hand review counts. Only the main session can add one: no subagent may run `sous ask`.
 */
const askedPath = (org: string): string => join(orgDir(org), 'asked.json');
export const askedByHand = (org: string, key: string): boolean => readJson<string[]>(askedPath(org), []).some((k) => sameName(k, key));
export function askByHand(org: string, key: string): void {
  const keys = readJson<string[]>(askedPath(org), []);
  if (!keys.some((k) => sameName(k, key))) writeJson(askedPath(org), [...keys, key]);
}

/** Asked for your review: by name, or through a team you are in, in the PR's own org. */
export function askedYou(req: { users: { login: string }[]; teams: { slug: string }[] }, me: string, org: string, myTeams: { slug: string; organization: { login: string } }[]): boolean {
  const lower = (s: string) => s.toLowerCase();
  if (req.users.some((u) => lower(u.login) === lower(me))) return true;
  const mine = new Set(myTeams.filter((t) => lower(t.organization.login) === lower(org)).map((t) => lower(t.slug)));
  return req.teams.some((t) => mine.has(lower(t.slug)));
}

interface RequestEvent {
  event: string;
  requested_reviewer?: { login: string } | null;
  requested_team?: { slug: string } | null;
}

/**
 * A request for you or one of your teams that was never withdrawn, read from the PR's timeline.
 * GitHub drops a request from `requested_reviewers` once it is answered, which logs no removal.
 */
export function askedEver(events: RequestEvent[], me: string, org: string, myTeams: { slug: string; organization: { login: string } }[]): boolean {
  const lower = (s: string) => s.toLowerCase();
  const mine = new Set(myTeams.filter((t) => lower(t.organization.login) === lower(org)).map((t) => lower(t.slug)));
  const who = (e: RequestEvent) => (e.requested_reviewer && lower(e.requested_reviewer.login) === lower(me) ? 'me' : e.requested_team && mine.has(lower(e.requested_team.slug)) ? `team:${lower(e.requested_team.slug)}` : null);
  const open = new Set<string>();
  for (const e of events) {
    const w = who(e);
    if (!w) continue;
    if (e.event === 'review_requested') open.add(w);
    else if (e.event === 'review_request_removed') open.delete(w);
  }
  return open.size > 0;
}
