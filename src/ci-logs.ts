import { writeFileSync } from 'node:fs';
import type { Gh } from './gh.ts';
import { stripHidden } from './hidden.ts';
import { SECRET_PATTERNS } from './published.ts';

export interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app?: { slug?: string } | null;
}

const MAX_JOBS = 3;
const TAIL = 150;
const MAX_LINE = 500;

/** The end of a job's log, up to its last error: colours, timestamps, hidden text and credentials removed. */
export function trimLog(log: string): string {
  let text = log.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, '');
  // Before the cut, so a key that starts above it is still seen whole.
  for (const [re] of SECRET_PATTERNS) text = text.replace(re, '[redacted]');
  const lines = stripHidden(text).text.trimEnd().split(/\r?\n/);
  // Cleanup steps after the failure can be longer than the tail.
  const last = lines.findLastIndex((l) => l.startsWith('##[error]'));
  const end = last < 0 ? lines.length : last + 1;
  return lines.slice(Math.max(0, end - TAIL), end).map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)} ...` : l)).join('\n');
}

/**
 * Saves the logs of failed GitHub Actions jobs beside the PR text. A log holds what the PR's own code printed,
 * so its name ends as the PR text's does: the guard then keeps it from the verifier and writer too.
 * A log GitHub no longer has is left out: the check's name still says it failed.
 */
export async function saveFailedLogs(gh: Gh, repo: string, checks: CheckRun[], prText: string): Promise<{ name: string; file: string }[]> {
  const failed = checks.filter((c) => c.app?.slug === 'github-actions' && (c.conclusion === 'failure' || c.conclusion === 'timed_out')).slice(0, MAX_JOBS);
  const saved = await Promise.all(failed.map(async (c) => {
    // For GitHub Actions, a check run and its job share one id.
    const log = await gh(['api', `repos/${repo}/actions/jobs/${c.id}/logs`]).catch(() => '');
    if (!log.trim()) return [];
    const file = prText.replace(/\.pr-text\.md$/, `.ci-${c.id}.pr-text.md`);
    writeFileSync(file, `${trimLog(log)}\n`);
    return [{ name: c.name, file }];
  }));
  return saved.flat();
}
