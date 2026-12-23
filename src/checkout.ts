import { closeSync, existsSync, openSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { CONVENTION_FILES } from './noise.ts';

type Run = (file: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; maxBuffer?: number }) => Promise<{ stdout: string }>;

/** Every branch, not only the PR and its base: agents read stacked parents and siblings, which go stale otherwise. */
export const fetchArgs = (n: string | number, prune = true): string[] => ['fetch', '-q', ...(prune ? ['--prune'] : []), 'origin', `pull/${n}/head`, '+refs/heads/*:refs/remotes/origin/*'];

/**
 * Downloads the base copies agents read with `git show`: the clone is partial, and an agent's sandbox
 * can't reach gh's token, so a blob fetched on demand from there fails.
 */
export async function prefetchBase(run: Run, clone: string, base: string, paths: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const { stdout } = await run('git', ['ls-tree', '-r', `origin/${base}`, '--', ...paths], { cwd: clone });
  const rows = stdout.split('\n').flatMap((l) => (/^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(l) ? [{ oid: /^\d+ blob ([0-9a-f]+)/.exec(l)![1]!, file: l.slice(l.indexOf('\t') + 1) }] : []));
  // One round trip for all of them, as git's own lazy fetch asks; a server that refuses leaves the one-by-one reads below.
  const fetched = rows.length === 0 || (await run('git', ['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--filter=blob:none', 'origin', ...new Set(rows.map((r) => r.oid))], { cwd: clone, env }).then(() => true, () => false));
  if (!fetched) for (const { file: f } of rows) await run('git', ['cat-file', '-p', `origin/${base}:${f}`], { cwd: clone, env, maxBuffer: 64 * 1024 * 1024 });
}

/** Each file's own patch in a `git diff` output, without index lines and hunk headers, so a base merge that only moves lines leaves it equal. */
export function patchesByFile(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of diff.split(/^(?=diff --git )/m)) {
    const name = /^diff --git a\/.+? b\/(.+)$/m.exec(part)?.[1];
    if (!name) continue;
    // A binary file's patch is only `Binary files ... differ`: keep its index line, or every change reads as none.
    const binary = /^Binary files /m.test(part);
    out.set(name, part.split('\n').filter((l) => (binary || !l.startsWith('index ')) && !l.startsWith('@@')).join('\n'));
  }
  return out;
}

/**
 * Files whose own patch against the base differs between two heads: what an incremental review reads.
 * `touched` is the files whose content differs between the two heads: when main edits the base side of a
 * file the PR also touches, its patch changes though the PR's copy did not, and that file stays out. A file
 * new to the PR's diff stays in whatever `touched` holds.
 */
export function changedPatches(before: string, after: string, touched?: Set<string>): { changed: string[]; unchanged: string[] } {
  const a = patchesByFile(before);
  const b = patchesByFile(after);
  const changed = [...b.keys()].filter((f) => a.get(f) !== b.get(f) && (!touched || touched.has(f) || !a.has(f)));
  return { changed, unchanged: [...b.keys()].filter((f) => !changed.includes(f)) };
}

/** Root convention files, plus each nested one whose folder holds a changed path: a nested AGENTS.md rules only its own subtree. */
export function conventionsFor(baseFiles: string[], changed: string[]): string[] {
  return baseFiles.filter((f) => {
    const slash = f.lastIndexOf('/');
    if (!CONVENTION_FILES.includes(f.slice(slash + 1))) return false;
    const dir = slash < 0 ? '' : f.slice(0, slash + 1);
    return dir === '' || changed.some((p) => p.startsWith(dir));
  });
}

/**
 * Globs a repo itself declares generated, read at the base: `linguist-generated` in .gitattributes and
 * negated `path_filters` in .coderabbit.yaml. Never from the PR head, which could hide its own changes.
 * shortcut: a line-based read of the YAML list, not a YAML parser; upgrade if a repo nests filters elsewhere.
 */
export function generatedGlobs(gitattributes: string, coderabbit: string): string[] {
  const attrs = gitattributes.split('\n').filter((l) => /\slinguist-generated(=true)?(\s|$)/.test(l)).map((l) => l.trim().split(/\s+/)[0]!);
  const filters = [...coderabbit.matchAll(/^\s*-\s*["']?!([^"'\s]+)["']?\s*$/gm)].map((m) => m[1]!);
  return [...attrs, ...filters].map((g) => (g.startsWith('/') ? g.slice(1) : g.includes('/') ? g : `**/${g}`));
}

/** Whether two shas name one commit: a full sha against its 12-character form (the one in draft file names) matches. */
export const sameHead = (a: string, b: string): boolean => (a.length >= 12 && b.length >= 12 ? a.slice(0, 12) === b.slice(0, 12) : a.startsWith(b) || b.startsWith(a));

/** The file names in a `git diff` output, in order. */
export const filesIn = (diff: string): string[] => [...diff.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map((m) => m[1]!);

/** `git diff --numstat` rows as counts; a binary file's `-` counts as 0. */
export const parseNumstat = (out: string): { path: string; added: number; deleted: number }[] =>
  out.split('\n').filter(Boolean).map((l) => {
    const [a, d, ...path] = l.split('\t');
    return { path: path.join('\t'), added: Number(a) || 0, deleted: Number(d) || 0 };
  });

/** What a push did to a PR whose review was already under way. */
export interface HeadMove {
  /** The reviewed head is no longer part of the PR (a force push or rebase), so GitHub takes no comment on it. */
  rewritten: boolean;
  /** The PR's files whose content differs between the two heads: the next review reads them, this one says nothing about them. */
  touched: string[];
}

/** Compares the reviewed head with the one the PR has now. Files only the base changed are not the PR's, so they never count. */
export async function headMove(git: (...args: string[]) => Promise<string>, base: string, reviewed: string, now: string): Promise<HeadMove> {
  const names = (out: string) => out.split('\n').filter(Boolean);
  const own = async (sha: string) => names(await git('diff', '--name-only', '--no-renames', `origin/${base}...${sha}`));
  const [rewritten, before, after, differs] = await Promise.all([
    git('merge-base', '--is-ancestor', reviewed, now).then(() => false, () => true),
    own(reviewed),
    own(now),
    git('diff', '--name-only', '--no-renames', reviewed, now).then(names),
  ]);
  const pr = new Set([...before, ...after]);
  return { rewritten, touched: differs.filter((f) => pr.has(f)) };
}

/** A `git diff` output as GitHub's files API gives it: one patch per file, from its first hunk; none for a binary file. */
export function diffFiles(diff: string): { filename: string; patch?: string }[] {
  return diff.split(/^(?=diff --git )/m).flatMap((part) => {
    const filename = /^diff --git a\/.+? b\/(.+)$/m.exec(part)?.[1];
    const hunk = part.search(/^@@ /m);
    return filename ? [{ filename, ...(hunk >= 0 ? { patch: part.slice(hunk).replace(/\n$/, '') } : {}) }] : [];
  });
}

/** Added and deleted lines per file in a diff, a merge's `--remerge-diff` included. */
export function diffSizes(diff: string): Map<string, { added: number; deleted: number }> {
  return new Map(diffFiles(diff).map((f) => {
    const rows = (f.patch ?? '').split('\n');
    return [f.filename, { added: rows.filter((r) => r.startsWith('+')).length, deleted: rows.filter((r) => r.startsWith('-')).length }];
  }));
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs one fetch in a clone at a time. Two PRs of one repo checked out together both update every
 * `refs/remotes/origin/*`, and the loser fails with `cannot lock ref`. The lock is a file in the clone's
 * `.git`, waited on, and taken over when a process that died left it. A `cannot lock ref` that still
 * happens (a fetch by hand) is retried once.
 */
export async function fetchLocked(fetch: () => Promise<unknown>, clone: string, opts: { waitMs?: number; staleMs?: number; pollMs?: number; retryMs?: number } = {}): Promise<void> {
  const { waitMs = 120_000, staleMs = 600_000, pollMs = 200, retryMs = 2000 } = opts;
  const lock = join(clone, '.git', 'sous-fetch.lock');
  const started = Date.now();
  let held = false;
  // A clone with no .git folder (a bare one, a test double) has nowhere for the lock: fetch without it.
  while (existsSync(join(clone, '.git'))) {
    try {
      const fd = openSync(lock, 'wx');
      writeSync(fd, `${process.pid} ${new Date().toISOString()}`);
      closeSync(fd);
      held = true;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > staleMs || Date.now() - started > waitMs) rmSync(lock, { force: true });
      else await pause(pollMs);
    }
  }
  try {
    await fetch().catch(async (e: Error & { stderr?: string }) => {
      if (!/cannot lock ref/.test(`${e.stderr ?? ''}${e.message}`)) throw e;
      await pause(retryMs);
      await fetch();
    });
  } finally {
    if (held) rmSync(lock, { force: true });
  }
}
