import { findLeaks } from './leak.ts';
/**
 * Sous's memory is plain markdown bullets in ~/.sous. One bullet is one self-contained line, so a
 * search hit makes sense on its own:
 *
 *   - [scope: services/api/**, packages/**] the rule or fact (source: core#136 comment) (cite: owner/repo:path@sha12)
 *
 * A scope may start with the repo it belongs to (`owner/repo: services/**, docs/**` or `owner/repo: all`); then it
 * loads for that repo only. Scope, source and cite are optional. "Proof: `a`, `b`" is read as unpinned citations, for older bullets.
 *
 * Trust: a bullet under `candidates/`, or one marked `(trust: teammate)`, is a candidate: it came
 * from a reply or an inference nobody confirmed. It ranks below the lead's rules at equal score
 * and never overrides one; a lens may cite it but not post a major on it alone. The folder decides
 * first. A marker other than `candidate` or `teammate` (`lead`, `owner`) does not demote a bullet.
 */
export type Trust = 'lead' | 'candidate';
export interface Cite {
  repo?: string;
  path: string;
  sha?: string;
}

export interface Bullet {
  file: string;
  line: number;
  /** Globs, or `all`, without the repo the scope may start with. */
  scope: string[];
  /** `owner/repo` when the scope names one: the bullet is about that repo alone. */
  repo?: string;
  text: string;
  source?: string;
  cites: Cite[];
  trust: Trust;
  raw: string;
}

const CITE = /\(cite: ([^)]+)\)/;
const SOURCE = /\(source: ([^)]+)\)/;
const SCOPE = /^- \[(?:scope: )?([^\]]+)\]\s*/;
const TRUST = /\(trust: (\w+)\)/;

function parseCite(s: string): Cite | null {
  const m = /^(?:([\w.-]+\/[\w.-]+):)?([^@\s]+?)(?:@([0-9a-f]{7,40}))?$/.exec(s.trim().replace(/^`|`$/g, ''));
  if (!m || !/[/.]/.test(m[2]!)) return null;
  return { ...(m[1] ? { repo: m[1] } : {}), path: m[2]!, ...(m[3] ? { sha: m[3] } : {}) };
}

/** Drops `me/` bullets that name an org, repo or person: they belong to one org, and `me/` is shared by all. */
export const generalOnly = (bullets: Bullet[], names: string[]): Bullet[] => bullets.filter((b) => !b.file.startsWith('me/') || findLeaks(b.text, names).length === 0);

export function parseBullets(file: string, content: string): Bullet[] {
  return content.split('\n').flatMap((raw, i) => {
    if (!raw.startsWith('- ')) return [];
    const [, repo, globs] = /^(?:([\w.-]+\/[\w.-]+):\s*)?([\s\S]*)$/.exec(SCOPE.exec(raw)?.[1] ?? '')!;
    // A comma inside braces belongs to its glob: `{infra,docs}/**` is one scope.
    const scope = globs!.split(/,(?![^{]*\})/).map((s) => s.trim()).filter(Boolean).map((s) => (s === '**' ? 'all' : s));
    const cites = [
      ...(CITE.exec(raw)?.[1]?.split(',') ?? []),
      ...(/Proof: (.+)$/.exec(raw)?.[1]?.match(/`[^`]+`/g) ?? []),
    ].flatMap((c) => parseCite(c) ?? []);
    const text = raw.replace(SCOPE, '').replace(CITE, '').replace(SOURCE, '').replace(TRUST, '').replace(/^- /, '').trim();
    const source = SOURCE.exec(raw)?.[1];
    const marked = TRUST.exec(raw)?.[1];
    const trust: Trust = /(^|\/)candidates\//.test(file) || marked === 'candidate' || marked === 'teammate' ? 'candidate' : 'lead';
    return [{ file, line: i + 1, scope, ...(repo ? { repo } : {}), text, ...(source ? { source } : {}), cites, trust, raw }];
  });
}

/** Whether a text names this PR (`repo#12`, `owner/repo#12`, or a bare `#12`): a rule learned from a PR holds its answers. */
export const namesPr = (text: string, repo: string, n: number | string): boolean =>
  [...text.matchAll(/(?:(?:[\w.-]+\/)?([\w.-]+))?#(\d+)\b/g)].some((m) => m[2] === String(n) && (!m[1] || m[1].toLowerCase() === repo.split('/')[1]!.toLowerCase()));

/** `a{b,c}d` as `abd` and `acd`, which the matching below reads one by one. */
const expand = (glob: string): string[] => {
  const m = /^([^{]*)\{([^{}]*)\}(.*)$/.exec(glob);
  return m ? m[2]!.split(',').flatMap((x) => expand(`${m[1]}${x.trim()}${m[3]}`)) : [glob];
};

const globRe = (glob: string): RegExp =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '.')}$`);

export const scopeMatches = (scope: string[], paths: string[]): boolean =>
  scope.length === 0 || scope.flatMap(expand).some((s) => s === 'all' || paths.some((p) => globRe(s).test(p) || p.startsWith(s.replace(/\*.*$/, '')) && s.endsWith('**')));

/** Names a diff touches: file basenames, exported names, env vars, endpoints, package names. */
export function diffTerms(files: { filename: string; patch?: string }[]): string[] {
  const terms = new Set<string>();
  for (const f of files) {
    const base = f.filename.split('/').pop()!.replace(/\.(test|spec)?\.?[a-z]+$/, '');
    if (base.length >= 4) terms.add(base);
    for (const row of (f.patch ?? '').split('\n')) {
      if (!/^[+-]/.test(row) || /^(\+\+\+|---)/.test(row)) continue;
      for (const m of row.matchAll(/export (?:default )?(?:async )?(?:const|let|function|class|type|interface|enum) ([A-Za-z_]\w{3,})/g)) terms.add(m[1]!);
      for (const m of row.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]{2,})\b/g)) terms.add(m[1]!);
      for (const m of row.matchAll(/['"`](\/v\d+\/[\w/{}:-]+)['"`]/g)) terms.add(m[1]!);
      for (const m of row.matchAll(/['"](@[\w-]+\/[\w.-]+)['"]/g)) terms.add(m[1]!);
    }
  }
  return [...terms].slice(0, 80);
}

export interface Hit {
  bullet: Bullet;
  score: number;
  matchedBy: string[];
}

/**
 * Bullets for a PR: a scope that matches or a cited file the PR changes scores 2, each distinct term found scores 1. Highest first.
 * `limit` caps the list, but a bullet scoped to paths the PR touches (not `all`), or that cites one, is never cut:
 * otherwise the many `all` rules push a narrowly scoped owner decision off the end.
 */
export function searchMemory(bullets: Bullet[], paths: string[], terms: string[], limit = 40, repo?: string): Hit[] {
  const hits: Hit[] = [];
  for (const b of bullets) {
    // Another repo's rule says nothing here, whatever words it shares with the diff.
    if (b.repo && repo && b.repo.toLowerCase() !== repo.toLowerCase()) continue;
    const matchedBy: string[] = [];
    let score = 0;
    if (b.scope.length && scopeMatches(b.scope, paths)) {
      score += 2;
      matchedBy.push('scope');
    }
    // The rule rests on this file: when the file changes, the rule may be broken, or no longer true.
    if (matchedBy.length === 0 && b.cites.some((c) => paths.includes(c.path) && (!c.repo || !repo || c.repo.toLowerCase() === repo.toLowerCase()))) {
      score += 2;
      matchedBy.push('cites');
    }
    const lower = b.raw.toLowerCase();
    for (const t of terms) {
      if (lower.includes(t.toLowerCase())) {
        score++;
        matchedBy.push(t);
      }
    }
    if (score > 0) hits.push({ bullet: b, score, matchedBy });
  }
  const rank = (h: Hit): number => (h.bullet.trust === 'lead' ? 0 : 1);
  const sorted = hits.sort((a, b) => b.score - a.score || rank(a) - rank(b) || a.bullet.file.localeCompare(b.bullet.file) || a.bullet.line - b.bullet.line);
  const scoped = (h: Hit): boolean => h.matchedBy[0] === 'cites' || (h.matchedBy[0] === 'scope' && !h.bullet.scope.includes('all'));
  return sorted.filter((h, i) => i < limit || scoped(h));
}

export type FactState = 'current' | 'stale' | 'gone' | 'unpinned' | 'branch';

/**
 * Where a cited fact stands: `gone` when its file no longer exists, `stale` when the file changed
 * after the pinned commit, `unpinned` when no commit was recorded, `branch` when the file is missing
 * on the default branch but exists at the pinned commit (a PR branch fact: reported, never retired).
 */
export function factState(cite: Cite, latest: string | null | 'deleted' | 'branch'): FactState {
  if (latest === 'branch') return 'branch';
  if (latest === 'deleted') return 'gone';
  if (!cite.sha) return 'unpinned';
  return latest && !latest.startsWith(cite.sha) ? 'stale' : 'current';
}

/** Rewrites a bullet's cites with pinned commits, in the canonical form. */
export function pinBullet(raw: string, pins: Cite[]): string {
  const cite = `(cite: ${pins.map((c) => `${c.repo ? `${c.repo}:` : ''}${c.path}${c.sha ? `@${c.sha.slice(0, 12)}` : ''}`).join(', ')})`;
  return CITE.test(raw) ? raw.replace(CITE, cite) : `${raw.replace(/\s*Proof: .+$/, '')} ${cite}`;
}
