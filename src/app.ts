import { execFile } from 'node:child_process';
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Profile } from './config.ts';
import { ghRunner, withRetry, type Gh } from './gh.ts';

/** One org's GitHub App. Everyone in the org uses the same App, each with a key of their own. */
export interface AppRef {
  id: number;
  slug: string;
  installationId: number;
}

/** The account that writes to GitHub as the App. */
export interface Bot {
  gh: Gh;
  login: string;
}

const PERMISSIONS = { pull_requests: 'write', checks: 'write' } as const;
const b64url = (v: string | Buffer): string => Buffer.from(v).toString('base64url');

/** A token that proves we hold the App's key. GitHub accepts at most 10 minutes; one call needs far less. */
export function appJwt(appId: number, keyBase64: string, now = Date.now()): string {
  const s = Math.floor(now / 1000);
  // Dated a minute back, as GitHub advises, for a clock that runs fast.
  const body = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: s - 60, exp: s + 120, iss: String(appId) }))}`;
  const key = createPrivateKey({ key: Buffer.from(keyBase64, 'base64'), format: 'der', type: 'pkcs1' });
  return `${body}.${b64url(sign('RSA-SHA256', Buffer.from(body), key))}`;
}

/** The PEM GitHub hands out, as one line of base64. Throws on anything that is not an RSA private key. */
export function keyFromPem(pem: string): string {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'rsa') throw new Error('a GitHub App key is an RSA private key');
  return key.export({ type: 'pkcs1', format: 'der' }).toString('base64');
}

// gh sends `token <value>`, not the `Bearer` a JWT needs, and a header given to gh would show in the process list.
async function api<T>(method: 'GET' | 'POST', path: string, jwt?: string, body?: unknown): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'sous', ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GitHub App call ${method} ${path.replace(/^\/app-manifests\/[^/]+/, '/app-manifests/<code>')}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const SERVICE = 'sous-github-app';

/** Runs macOS `security`; the guard refuses its password reads to every agent, so only Sous itself reads the key. */
function security(args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('security', args, { timeout: 30_000 }, (err, out) => {
      if (!err) return resolve(out);
      // Never the error's own message: it can repeat the command.
      reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'the App key is kept in the macOS Keychain, and this machine has no `security` command' : `macOS Keychain refused (security exit ${String(err.code)})`));
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

const readKey = async (org: string): Promise<string> => (await security(['find-generic-password', '-s', SERVICE, '-a', org.toLowerCase(), '-w'])).trim();

/** Through stdin, so the key never shows in the process list, then read back, so a refused write is never missed. */
export async function storeKey(org: string, keyBase64: string): Promise<void> {
  await security(['-i'], `add-generic-password -U -s ${SERVICE} -a ${org.toLowerCase()} -w ${keyBase64}\n`);
  if ((await readKey(org)) !== keyBase64) throw new Error('the App key did not reach the macOS Keychain');
}

/** Reads the App and its installation on `org` with the stored key: proof that both work. */
export async function findApp(org: string, id: number): Promise<AppRef> {
  const jwt = appJwt(id, await readKey(org));
  const app = await api<{ slug: string }>('GET', '/app', jwt);
  // An org's installation and a personal account's sit at different paths.
  for (const kind of ['orgs', 'users']) {
    try {
      const installation = await api<{ id: number }>('GET', `/${kind}/${org}/installation`, jwt);
      return { id, slug: app.slug, installationId: installation.id };
    } catch (e) {
      if (!/HTTP 404$/.test((e as Error).message)) throw e;
    }
  }
  throw new Error(`the App is not installed on ${org} yet: install it at https://github.com/apps/${app.slug}/installations/new, then run sous app join ${org} --id ${id}`);
}

/** The bot for one repo, or null when the org has no App and Sous writes as you. Its token reaches that repo only and lasts an hour. */
export async function botFor(profile: Profile, repo: string): Promise<Bot | null> {
  if (!profile.app) return null;
  const jwt = appJwt(profile.app.id, await readKey(profile.org));
  const { token } = await api<{ token: string }>('POST', `/app/installations/${profile.app.installationId}/access_tokens`, jwt, { repositories: [repo.split('/')[1]], permissions: PERMISSIONS });
  return { gh: withRetry(ghRunner({ ...process.env, GH_TOKEN: token })), login: `${profile.app.slug}[bot]` };
}

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The page that sends GitHub the App's settings. A person still names the App and presses Create there. */
export function manifestPage(org: string, isUser: boolean, redirect: string, state: string): string {
  const manifest = { name: `Sous ${org}`.slice(0, 34), url: `https://github.com/${org}`, redirect_url: redirect, public: false, default_permissions: PERMISSIONS };
  const action = `https://github.com/${isUser ? '' : `organizations/${org}/`}settings/apps/new?state=${state}`;
  return `<!doctype html><title>Sous</title><form method="post" action="${action}"><input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}"><button>Continue to GitHub</button></form><script>document.forms[0].submit()</script>`;
}

/** Waits on a local page for GitHub to send the person back, then trades the one-time code for the App's id and key. */
export async function createApp(org: string, isUser: boolean, onReady: (url: string) => void): Promise<{ id: number; slug: string; key: string }> {
  const state = randomBytes(16).toString('hex');
  const code = await new Promise<string>((resolve, reject) => {
    // Kept from the start: a closed server has no address, and the browser can still ask for a favicon.
    let base = '';
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', base);
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (url.pathname === '/') return void res.end(manifestPage(org, isUser, `${base}/created`, state));
      const got = url.searchParams.get('code');
      if (url.pathname !== '/created' || url.searchParams.get('state') !== state || !got) return void res.writeHead(400).end('Not the reply Sous is waiting for.');
      res.end('App created. Go back to the terminal.');
      done();
      resolve(got);
    });
    // GitHub's code is good for an hour, and so is this page.
    const timer = setTimeout(() => {
      done();
      reject(new Error('no App was created within an hour; run sous app create again'));
    }, 3_600_000);
    const done = () => {
      clearTimeout(timer);
      server.close();
    };
    server.on('error', (e) => {
      done();
      reject(e);
    });
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      onReady(`${base}/`);
    });
  });
  const app = await api<{ id: number; slug: string; pem: string }>('POST', `/app-manifests/${encodeURIComponent(code)}/conversions`);
  return { id: app.id, slug: app.slug, key: keyFromPem(app.pem) };
}
