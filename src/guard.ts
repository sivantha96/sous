import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { focusPath, listOrgs, sousHome } from './home.ts';
import { parseCommandLine, validateStage } from './vendor/shell-policy.ts';

/**
 * The PreToolUse guard for every Sous session and subagent. Claude Code passes `agent_type`
 * (the subagent's name) for calls made inside a subagent, and none for the main session.
 */
export type Role = 'reader' | 'writer' | 'reply-judge' | 'reflector' | 'main';

const ROLES: Record<string, Role> = {
  gatherer: 'reader',
  lens: 'reader',
  verifier: 'reader',
  'match-judge': 'reader',
  'signal-collector': 'reader',
  'review-judge': 'reader',
  writer: 'writer',
  'reply-judge': 'reply-judge',
  reflector: 'reflector',
};

/** An unknown subagent is treated as a reader: the safe default. */
export const roleOf = (agentType: string | undefined): Role => (agentType ? (ROLES[agentType] ?? 'reader') : 'main');

/** `sous` subcommands each role may run. Everything else in sous writes to GitHub or memory. */
const SOUS: Record<Role, string[]> = {
  // `headcheck` and `head` only read a PR's head from GitHub (headcheck also logs a `moved` event, as `gate` does),
  // so a gatherer, or a subagent the guard doesn't know, can still stop on a moved head.
  reader: ['status', 'noise', 'checkout', 'gate', 'memory', 'facts', 'decisions', 'plan', 'links', 'stagekey', 'stats', 'prtext', 'owners', 'skills', 'threads', 'grep', 'candidates', 'headcheck', 'head'],
  writer: ['status', 'noise', 'post', 'mark', 'memory', 'decisions'],
  'reply-judge': ['status', 'checkout', 'reply', 'resolve', 'seen', 'memory', 'facts'],
  reflector: ['status', 'leak-check', 'score', 'facts', 'memory', 'stats', 'tokens', 'stagekey', 'evalrun'],
  main: [],
};

/** Never reachable by any role, the main session included: they move data off the machine. */
const NETWORK = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'ssh', 'scp', 'sftp', 'rsync', 'telnet', 'ftp', 'socat']);

/** Paths no agent may read: credentials and env files. Matched on the path and on where a symlink points. */
const SENSITIVE = /(^|\/)(\.ssh|\.aws|\.gnupg|\.docker|\.kube|\.netrc|\.npmrc|\.pypirc|\.config\/gh|\.config\/doppler|\.doppler|Library\/Keychains)(\/|$)|(^|\/)\.env(\.(?!example$)[\w.-]+)?$/;

/** Commands that print a credential. Refused for every role, the main session included. */
const CREDENTIAL_PRINTERS: ((argv: string[]) => boolean)[] = [
  (a) => a[0] === 'printenv' || (['env', 'export', 'set', 'declare'].includes(a[0]!) && a.length === 1),
  (a) => a[0] === 'gh' && a[1] === 'auth' && (a[2] === 'token' || a.some((x) => x === '-t' || x === '--show-token')),
  (a) => a[0] === 'security' && /^find-.*password$/.test(a[1] ?? ''),
  (a) => a[0] === 'doppler' && ['secrets', 'run', 'configs'].includes(a[1] ?? ''),
];
const CREDENTIAL_RE = /(^|[\s;&|(`$])(printenv|(env|export|set|declare)\s*($|[;&|])|gh\s+auth\s+token|security\s+find-\S*password|doppler\s+(secrets|run))\b|--show-token\b/;

/** The engine's own guard rails: no agent edits them, so no PR text can talk one into loosening them. */
const ENGINE_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const PROTECTED = /^(src\/(guard|outbound|published|post)\.ts|src\/vendor\/.*|bin\/sous-guard|\.claude\/settings(\.local)?\.json)$/;

const GIT_READ = new Set(['show', 'diff', 'log', 'ls-files', 'ls-tree', 'merge-base', 'rev-parse', 'cat-file', 'grep', 'blame', 'status', 'rev-list', 'patch-id', 'describe', 'shortlog', 'name-rev']);
/** Git's own options, before the subcommand, that set config or the program path. After it, `-c` and `-o` are harmless (`git grep -c` counts, `-o` prints only the match). */
const GIT_GLOBAL_UNSAFE = /^(-c|--config-env|--exec-path)(=|$)/;
/** Subcommand options that run programs or write files even under a read subcommand. */
const GIT_UNSAFE = /^(--output|--ext-diff|--textconv|--upload-pack|--receive-pack|--open-files-in-pager)(=|$)|^-O/;

const GH_READ: Record<string, string[] | true> = {
  api: true,
  pr: ['view', 'diff', 'list', 'checks', 'status'],
  issue: ['view', 'list'],
  repo: ['view'],
  run: ['view', 'list'],
  search: true,
  release: ['view', 'list'],
};

type Verdict = { ok: true } | { ok: false; reason: string };
const no = (reason: string): Verdict => ({ ok: false, reason });

/** Where a path really points: the nearest existing parent resolved, with the rest appended. */
function realOf(abs: string): string {
  let dir = abs;
  for (;;) {
    try {
      const real = realpathSync(dir);
      return resolve(real, relative(dir, abs));
    } catch {
      const up = dirname(dir);
      if (up === dir) return abs;
      dir = up;
    }
  }
}

function checkPathToken(token: string, cwd: string): Verdict {
  if (!/[/.~]/.test(token)) return { ok: true };
  const expanded = token.startsWith('~') ? `${homedir()}${token.slice(1)}` : token;
  const abs = resolve(cwd, expanded);
  if (SENSITIVE.test(abs)) return no(`reading credentials or env files is not allowed: ${token}`);
  const real = realOf(abs);
  if (SENSITIVE.test(real)) return no(`${token} links to credentials or env files`);
  // A committed symlink in a PR checkout must not lead outside that checkout.
  const cache = resolve(homedir(), '.sous', 'cache');
  if (abs.startsWith(`${cache}/`) && !real.startsWith(`${cache}/`)) return no(`${token} is a symlink that leaves the checkout`);
  return { ok: true };
}

function checkGit(argv: string[], role: Role): Verdict {
  let i = 1;
  while (argv[i] === '-C' || argv[i] === '--no-pager' || argv[i] === '-P') i += argv[i] === '-C' ? 2 : 1;
  const sub = argv[i];
  if (argv.slice(1, i + 1).some((a) => GIT_GLOBAL_UNSAFE.test(a)) || argv.slice(i + 1).some((a) => GIT_UNSAFE.test(a))) return no('git options that run programs or write files are not allowed');
  if (sub && GIT_READ.has(sub)) return { ok: true };
  // The reflector commits memory folders; engine fixes go to /learn, so it never pushes or branches.
  if (role === 'reflector' && sub && ['add', 'commit', 'revert'].includes(sub)) return { ok: true };
  return no(`git ${sub ?? ''} is not allowed for this agent`);
}

function checkGh(argv: string[], role: Role): Verdict {
  const [, group, sub] = argv;
  const allowed = group ? GH_READ[group] : undefined;
  if (argv.some((a) => a.includes('://') || /^--hostname(=|$)/.test(a))) return no('gh may only talk to github.com');
  if (group === 'api') {
    const writes = argv.some((a, i) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a) || ((a === '-X' || a === '--method') && argv[i + 1]?.toUpperCase() !== 'GET') || /^--method=(?!GET$)/i.test(a));
    if (writes) return no('gh api may only read (GET); Sous writes to GitHub only through sous commands');
    if (argv.some((a) => a === 'graphql')) return no('gh api graphql is not allowed for agents');
    return { ok: true };
  }
  if (allowed === true || (Array.isArray(allowed) && sub && allowed.includes(sub))) return { ok: true };
  return no(`gh ${group ?? ''} ${sub ?? ''} is not allowed for this agent`);
}

function checkSous(argv: string[], role: Role): Verdict {
  const sub = argv[1];
  // Help only reads cli.ts's source and never runs a command.
  if ((sub === 'help' && argv.length === 2) || (sub && argv.length === 3 && argv[2] === '--help')) return { ok: true };
  // `memory` reads for every role, but only the learning round commits it.
  if (sub === 'memory' && argv[2] === 'commit' && role !== 'reflector') return no('only the reflector commits memory');
  return sub && SOUS[role].includes(sub) ? { ok: true } : no(`sous ${sub ?? ''} is not allowed for this agent`);
}

/** Decides one Bash command for one role. */
export function checkCommand(command: string, role: Role, cwd: string): Verdict {
  const parsed = parseCommandLine(command);
  // The sandbox lets a call out only when every command in it is excluded, so a chained gh or sous
  // runs sandboxed and fails to sign in; refusing it says why instead.
  if (ABSOLUTE_SOUS_RE.test(command)) return no('call sous as ./bin/sous: only that form is excluded from the sandbox, so any other path runs without the GitHub token');
  const stages = parsed.ok ? parsed.parsed.stages : null;
  const holdsToken = (argv: string[]) => argv[0] === 'gh' || argv[0] === 'rtk' && argv[1] === 'gh' || argv[0] === './bin/sous' || argv[0]!.endsWith('/bin/sous');
  if (stages ? stages.length > 1 && stages.some(holdsToken) : CHAINED_TOKEN_RE.test(command.replace(/\d*>&\d/g, ''))) return no('run gh and ./bin/sous as a call of their own, with no pipe or chain: chained, they run in the sandbox without the token');
  if (!parsed.ok) {
    // The main session may use full shell syntax; it only loses network tools.
    if (role === 'main') {
      if (NETWORK_RE.test(command)) return no('network tools are not allowed');
      return CREDENTIAL_RE.test(command) ? no('commands that print credentials are not allowed') : { ok: true };
    }
    return no(parsed.reason);
  }
  for (const argv of parsed.parsed.stages) {
    const name = argv[0]!.split('/').pop()!;
    if (NETWORK.has(name)) return no(`${name} is not allowed: Sous agents never send data off the machine`);
    if (CREDENTIAL_PRINTERS.some((f) => f([name, ...argv.slice(1)]))) return no('commands that print credentials are not allowed; only sous itself holds the token');
    if (role === 'main') continue;
    for (const token of argv.slice(1)) {
      const v = checkPathToken(token, cwd);
      if (!v.ok) return v;
    }
    let v: Verdict;
    if (name === 'git') v = checkGit(argv, role);
    else if (name === 'gh') v = checkGh(argv, role);
    else if (name === 'sous' || argv[0] === './bin/sous' || argv[0]!.endsWith('/bin/sous')) v = checkSous(argv, role);
    else if (role === 'reflector' && name === 'mkdir') v = { ok: true };
    // A system path is checked by its name (agents write `/usr/bin/grep` so no hook rewrites it);
    // any other path, such as a script in a PR checkout, stays refused.
    else v = validateStage(SYSTEM_BIN.test(argv[0]!) ? [name, ...argv.slice(1)] : argv);
    if (!v.ok) return v;
  }
  return { ok: true };
}

const SYSTEM_BIN = /^\/(usr\/)?bin\/[^/]+$/;

// Only where a command starts: `ls bin/sous` names the file, it doesn't run it.
const ABSOLUTE_SOUS_RE = /(^|[;&|(])\s*(?!\.\/bin\/sous(\s|$))\S*bin\/sous(\s|$)/;

const CHAINED_TOKEN_RE = /(^|[\s;&|(])(gh|\.\/bin\/sous)\s[^]*[|;&]|[|;&][^]*(^|[\s;&|(])(gh|\.\/bin\/sous)\s/;

const NETWORK_RE = new RegExp(`(^|[\\s;&|(\`$])(${[...NETWORK].join('|')})(\\s|$)`);

/** Read, Grep and Glob: only the credential check applies. */
export function checkPath(path: string | undefined, role: Role, cwd: string): Verdict {
  if (!path || role === 'main') return { ok: true };
  return checkPathToken(path, cwd);
}

const inside = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * Write, Edit and NotebookEdit. Every role: no credentials or env files, nothing inside a `.git`
 * folder (hooks there run outside any check), and none of the engine's guard files; the main
 * session may edit those only when the person started it with SOUS_ENGINE_EDIT=1. Subagents
 * write only under ~/.sous and the temp folder. Not the reflector in this repo either: it is the
 * lead's own checkout, so a run's half-made engine change would be left on their branch.
 */
export function checkWrite(path: string | undefined, role: Role, cwd: string, env: NodeJS.ProcessEnv = process.env): Verdict {
  if (!path) return no('no path to write');
  const abs = realOf(resolve(cwd, path.startsWith('~') ? `${homedir()}${path.slice(1)}` : path));
  const v = checkPathToken(abs, cwd);
  if (!v.ok) return v;
  if (abs.split(sep).includes('.git')) return no('writing inside a .git folder is not allowed');
  if (inside(abs, ENGINE_ROOT) && PROTECTED.test(relative(ENGINE_ROOT, abs).split(sep).join('/')) && !(role === 'main' && env.SOUS_ENGINE_EDIT === '1')) {
    return no(`${relative(ENGINE_ROOT, abs)} is one of Sous's own guard rails; edit it in a session started with SOUS_ENGINE_EDIT=1`);
  }
  if (role === 'main') return { ok: true };
  if (inside(abs, realOf(join(sousHome(), 'sessions')))) return no('only the main session sets which org a session reviews');
  return [realOf(sousHome()), realOf(tmpdir())].some((d) => inside(abs, d)) ? { ok: true } : no('subagents write only under ~/.sous (temp files in ~/.sous/tmp)');
}

export interface HookInput {
  tool_name: string;
  tool_input: { command?: string; file_path?: string; notebook_path?: string; path?: string; pattern?: string; glob?: string };
  agent_type?: string;
  cwd?: string;
  session_id?: string;
}

/**
 * While a session reviews one org (`sous focus`), nothing in it, its subagents included, may read,
 * write or query another org: its memory, its clones, or its repos on GitHub. Subagents share the
 * session id. With no focus (setup, a session that isn't reviewing) this check is off.
 */
export function checkFocus(input: HookInput, home = sousHome()): Verdict {
  if (!input.session_id) return { ok: true };
  let focus: string | undefined;
  try {
    focus = (JSON.parse(readFileSync(focusPath(input.session_id), 'utf8')) as { org?: string }).org;
  } catch {
    return { ok: true };
  }
  if (!focus) return { ok: true };
  const others = listOrgs(home).filter((o) => o !== focus);
  const { command, file_path, notebook_path, path, pattern, glob } = input.tool_input;
  const text = [command, file_path, notebook_path, path, pattern, glob].filter(Boolean).join('\n').replace(/~\//g, `${homedir()}/`);
  for (const other of others) {
    const esc = other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Its memory and clones by path, and its repos on GitHub (`repos/<org>/`, `<org>/<repo>`, `github.com/<org>/`).
    const hits = [join(home, 'orgs', other), join(home, 'cache', other)].some((p) => text.includes(p)) || new RegExp(`(^|[\\s/'"=:])${esc}/`, 'i').test(text);
    if (hits) return no(`this session is reviewing ${focus}; another org's memory, code and repos are out of reach`);
  }
  return { ok: true };
}

/**
 * The verifier and writer judge findings against the code, never the PR's own words: a judge that
 * reads the author's text can be addressed by it. They are refused the gatherer's PR-text file.
 */
const BLIND = new Set(['verifier', 'writer', 'review-judge']);
const PR_TEXT = /\.pr-text\.md\b/;
/** gh api routes that return a PR's or issue's own words (title, body, comments, reviews); `/files` is code and stays allowed. */
const PR_TEXT_API = /\brepos\/[^/\s]+\/[^/\s]+\/(?:pulls|issues)\/(?:\d+(?:\/(?:comments|reviews|timeline))?|comments)(?=[?\s'"]|$)/;

/** The PR object itself: it carries the body, but also the head and base shas a blind role may need (a stacked sibling's head). */
const PR_OBJECT_API = /\brepos\/[^/\s]+\/[^/\s]+\/pulls\/\d+(?=[?\s'"]|$)/;

/** Added to a subagent's refused Bash call, so the next call is one that passes. */
export const SHELL_HINT = ' (read files with the Read tool and a `limit`, search with `/usr/bin/grep` and `/usr/bin/find`, run git as `/usr/bin/git -C <path> <subcommand>`; one plain command per call)';

export function decide(input: HookInput): Verdict {
  const focus = checkFocus(input);
  if (!focus.ok) return focus;
  const role = roleOf(input.agent_type);
  const cwd = input.cwd ?? process.cwd();
  // Only what is read or run: a file's content may name the PR-text file without reading it.
  const { command, file_path, path, pattern, glob } = input.tool_input;
  if (input.agent_type && BLIND.has(input.agent_type) && (PR_TEXT.test([command, file_path, path, pattern, glob].join(' ')) || PR_TEXT_API.test(command ?? '')))
    return no(`the verifier, writer and review-judge never read the PR text; judge from the code and the findings${PR_OBJECT_API.test(command ?? '') ? '; for a PR\'s head or base sha run ./bin/sous head <org> <repo> <n>' : ''}`);
  if (input.tool_name === 'Bash') {
    const v = checkCommand(command ?? '', role, cwd);
    return v.ok || role === 'main' ? v : no(v.reason + SHELL_HINT);
  }
  if (['Read', 'Grep', 'Glob'].includes(input.tool_name)) return checkPath(input.tool_input.file_path ?? input.tool_input.path, role, cwd);
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(input.tool_name)) return checkWrite(input.tool_input.file_path ?? input.tool_input.notebook_path, role, cwd);
  return { ok: true };
}
