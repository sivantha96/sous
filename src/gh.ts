import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Runs `gh` with the given args and optional stdin; returns stdout. Tests pass a fake. */
export type Gh = (args: string[], stdin?: string) => Promise<string>;

/** A call with no reply after this long is killed: one stalled connection must never hang a whole command. */
export const GH_TIMEOUT_MS = 120_000;

/**
 * One `gh` call with a time limit. A call killed at the limit fails with `i/o timeout`, the wording
 * `withRetry` already retries for a read; a write is not retried, as before.
 */
export function ghRunner(env: NodeJS.ProcessEnv, timeoutMs = GH_TIMEOUT_MS, bin = 'gh'): Gh {
  return (args, stdin) =>
    new Promise((resolve, reject) => {
      const child = execFile(bin, args, { env, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL' }, (err, out, errOut) => {
        if (!err) return resolve(out);
        const what = err.killed ? `i/o timeout (no reply in ${timeoutMs / 1000} s)` : errOut || err.message;
        reject(new Error(`gh ${args.slice(0, 3).join(' ')}: ${what}`));
      });
      if (stdin !== undefined) child.stdin?.end(stdin);
    });
}

/** A gh runner bound to one account's token, so each org can use its own login. */
export async function ghFor(account: string): Promise<Gh> {
  const { stdout } = await run('gh', ['auth', 'token', '--user', account], { timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL' });
  return withRetry(ghRunner({ ...process.env, GH_TOKEN: stdout.trim() }));
}

const NETWORK = /i\/o timeout|connection reset|TLS handshake timeout|no such host|connection refused|can't assign requested address|operation timed out|error connecting to|HTTP 50[234]\b/i;

/**
 * Retries a read that failed on the network or with a GitHub 502, 503 or 504, twice, after a pause: a scheduled run can start before
 * the network is back. Writes (a stdin body, `-X`, a mutation) are never retried; `sous post` adopts a lost post.
 */
export function withRetry(gh: Gh, waits = [5000, 20000]): Gh {
  return async (args, stdin) => {
    for (let i = 0; ; i++) {
      try {
        return await gh(args, stdin);
      } catch (e) {
        const write = stdin !== undefined || args.includes('-X') || args.some((a) => a.startsWith('query=mutation'));
        if (i >= waits.length || write || !NETWORK.test((e as Error).message)) throw e;
        await new Promise((r) => setTimeout(r, waits[i]));
      }
    }
  };
}

/** GET a REST path, following every page (GitHub caps pages at 100 items). */
export async function getAll<T>(gh: Gh, path: string): Promise<T[]> {
  const out = await gh(['api', '--paginate', '--slurp', path]);
  const pages = JSON.parse(out) as unknown[];
  return pages.flatMap((p) => (Array.isArray(p) ? (p as T[]) : ((p as { items?: T[] }).items ?? [p as T])));
}

export async function get<T>(gh: Gh, path: string): Promise<T> {
  return JSON.parse(await gh(['api', path])) as T;
}

export async function send<T>(gh: Gh, method: 'POST' | 'PUT' | 'PATCH', path: string, body: unknown): Promise<T> {
  return JSON.parse(await gh(['api', '-X', method, path, '--input', '-'], JSON.stringify(body))) as T;
}

export async function whoami(gh: Gh): Promise<string> {
  return (await get<{ login: string }>(gh, 'user')).login;
}
