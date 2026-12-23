import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { claudeHome } from './home.ts';

/**
 * Token use per subagent, read from Claude Code's own transcripts: Sous runs on a subscription, so
 * there's no API bill to read. Each subagent writes `subagents/agent-<id>.jsonl` (one usage block per
 * model reply) beside `agent-<id>.meta.json` (its type and description).
 */
/** Where Claude Code keeps the session transcripts of one folder. */
export function projectsDir(cwd: string, root = claudeHome()): string {
  return join(root, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  calls: number;
}

const empty = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 });

export function addUsage(u: Usage, block: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }): void {
  u.input += block.input_tokens ?? 0;
  u.output += block.output_tokens ?? 0;
  u.cacheRead += block.cache_read_input_tokens ?? 0;
  u.cacheWrite += block.cache_creation_input_tokens ?? 0;
  u.calls++;
}

/** Sums one transcript's replies by model. Duplicate reply ids (streamed parts) count once. */
/** `since` (epoch ms) counts only lines at or after it, so a second review in one session is costed alone. */
export function usageByModel(jsonl: string, since?: number): Record<string, Usage> {
  const out: Record<string, Usage> = {};
  const seen = new Set<string>();
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let d: { timestamp?: string; message?: { id?: string; model?: string; usage?: Parameters<typeof addUsage>[1] } };
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (since !== undefined && !(Date.parse(d.timestamp ?? '') >= since)) continue;
    const m = d.message;
    if (!m?.usage || !m.model) continue;
    if (m.id) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
    }
    addUsage((out[m.model] ??= empty()), m.usage);
  }
  return out;
}

export function mergeUsage(into: Record<string, Usage>, from: Record<string, Usage>): Record<string, Usage> {
  for (const [k, v] of Object.entries(from)) {
    const t = (into[k] ??= empty());
    t.input += v.input;
    t.output += v.output;
    t.cacheRead += v.cacheRead;
    t.cacheWrite += v.cacheWrite;
    t.calls += v.calls;
  }
  return into;
}

/** Subagent transcripts in a session's `subagents/` folder, including those a Workflow ran under `workflows/<run>/`. */
export function subagentLogs(subDir: string): string[] {
  if (!existsSync(subDir)) return [];
  const runs = existsSync(join(subDir, 'workflows')) ? readdirSync(join(subDir, 'workflows')).map((r) => join(subDir, 'workflows', r)) : [];
  return [subDir, ...runs].flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.jsonl')).map((f) => join(d, f)));
}

/** Every timestamp in a transcript, in file order, from `since` on. A subagent's first line is an attachment stamped with the parent session's start, so attachments don't count. */
function stamps(jsonl: string, since?: number): number[] {
  const out: number[] = [];
  for (const line of jsonl.split('\n')) {
    let t: number;
    try {
      const d = JSON.parse(line) as { type?: string; timestamp?: string };
      if (d.type === 'attachment') continue;
      t = Date.parse(d.timestamp ?? '');
    } catch {
      continue;
    }
    if (!Number.isNaN(t) && (since === undefined || t >= since)) out.push(t);
  }
  return out;
}

/**
 * Longer than any one step of a run: a Bash call is cut off at 10 minutes, and a model reply takes far
 * less. So when no transcript of the session, the main one or any subagent's, gains a line for this
 * long, nothing was running: the machine slept (a laptop with the lid shut), and that time is no cost.
 */
export const SLEEP_GAP_MS = 12 * 60_000;

/** The stretches in which every transcript given was idle for over `gapMs`, as [from, to] in epoch ms. */
export function sleepGaps(logs: string[], since?: number, gapMs = SLEEP_GAP_MS): [number, number][] {
  const all = logs.flatMap((l) => stamps(l, since)).sort((a, b) => a - b);
  const gaps: [number, number][] = [];
  for (let i = 1; i < all.length; i++) if (all[i]! - all[i - 1]! > gapMs) gaps.push([all[i - 1]!, all[i]!]);
  return gaps;
}

/** Seconds a list of gaps covers in all. */
export const gapSeconds = (gaps: [number, number][]): number => Math.round(gaps.reduce((s, [a, b]) => s + (b - a), 0) / 1000);

/**
 * Seconds from a transcript's first to last timestamped line: how long that agent ran. `slept` is
 * the session's sleep gaps; the part of each inside this transcript's span is left out.
 */
export function spanSeconds(jsonl: string, since?: number, slept: [number, number][] = []): number {
  const ts = stamps(jsonl, since);
  const first = Math.min(...ts);
  const last = Math.max(...ts);
  if (!(last > first)) return 0;
  const asleep = slept.reduce((s, [a, b]) => s + Math.max(0, Math.min(b, last) - Math.max(a, first)), 0);
  return Math.round((last - first - asleep) / 1000);
}
