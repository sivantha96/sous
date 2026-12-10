import { join } from 'node:path';
import { orgDir, readJson, writeJson } from './home.ts';
import { sameName } from './state.ts';

/**
 * Files a review left unread because they sat past the 40-file cap, per PR. `sous plan` records them;
 * the next incremental review of that PR reads them, so "not reviewed this run" never becomes "never reviewed".
 * `prev` is the list this head's own plan carried in, so planning the same head twice gives the same answer.
 */
interface Entry {
  head: string;
  files: string[];
  prev: string[];
}

const path = (org: string): string => join(orgDir(org), 'unreviewed.json');
const find = (all: Record<string, Entry>, key: string): string | undefined => Object.keys(all).find((k) => sameName(k, key));

/** The files to carry into a review of `head`: what the last plan of another head left unread. */
export function carriedFor(org: string, key: string, head: string): string[] {
  const all = readJson<Record<string, Entry>>(path(org), {});
  const e = all[find(all, key) ?? ''];
  if (!e) return [];
  return e.head === head ? e.prev : e.files;
}

/** Replaces the PR's list with this plan's: its set already held the carried files. */
export function recordCapped(org: string, key: string, head: string, capped: string[], carried: string[]): void {
  const all = readJson<Record<string, Entry>>(path(org), {});
  const at = find(all, key);
  if (!at && capped.length === 0) return;
  if (at) delete all[at];
  if (capped.length || carried.length) all[key] = { head, files: capped, prev: carried };
  writeJson(path(org), all);
}
