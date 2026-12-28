import { LABEL } from './comment.ts';
import { INVISIBLE } from './hidden.ts';
import { findSecrets } from './published.ts';

/** `suggestion` is the lowest tier: kept in eval drafts, posted only when the org turns it on. */
export type Severity = 'critical' | 'major' | 'minor' | 'nit' | 'suggestion';

export type Side = 'RIGHT' | 'LEFT';

/** Exact text at a cited line: checked against the head (RIGHT) or the base (LEFT) before posting. */
export interface Quote {
  path: string;
  line: number;
  quote: string;
  side?: Side;
}

export interface Finding {
  severity: Severity;
  path: string;
  line: number;
  /** First line when the issue spans a block ending at `line`, on the same side and in the same hunk. */
  startLine?: number;
  /** The point in a few words: the bold line next to the severity badge. */
  title?: string;
  body: string;
  /** Only when the author needs a specific fix, or there is one solid solution. Otherwise name the issue and let them solve it. */
  fix?: string;
  /**
   * An exact edit the author can apply with one click: `old` is the anchor's current lines (`startLine` to `line`),
   * `new` is what replaces all of them. `sous post` refuses it unless `old` is exactly what the diff holds there.
   */
  replace?: { old: string; new: string };
  /** A choice only the reviewer can make. Kept in eval drafts so it counts; never posted. */
  owner?: boolean;
  /** LEFT anchors on a removed line (a deleted guard); RIGHT, the default, on an added or kept one. */
  side?: Side;
  /** Exact text of the anchor line, so a miscounted line can be moved. */
  quote?: string;
  /** The code that shows the problem. */
  evidence?: Quote[];
  /** The guard, caller or test checked while trying to refute the finding. Required. */
  counterEvidence?: Quote[];
  /** Memory bullets (file:line) that drove this finding: the hit log rule pruning reads. */
  memory?: string[];
  /** The lens candidate id(s) this finding came from, for the verifier's one-decision-per-id check. */
  id?: string;
}

// Words Sivantha never uses, and phrases that read like a bot.
const BANNED: [RegExp, string][] = [
  [/[—–]/, 'em-dash or en-dash'],
  [/\p{Extended_Pictographic}/u, 'emoji'],
  // Not inside a hyphenated name such as release-please.
  [/(?<![\w-])(please|sorry|kindly)(?![\w-])/i, 'please/sorry'],
  [/\bnit:/i, '"nit:" prefix'],
  [/\b(great job|nice work|lgtm|well done|good catch)\b/i, 'praise'],
  [/\b(as an ai|i think|it seems|it appears|you might want to|consider)\b/i, 'hedge or bot phrase'],
  [/\b(obviously|clearly|simply|just wrong|you forgot)\b/i, 'blame word'],
];

export function lintText(text: string): string[] {
  // A zero-width, bidi or BOM character renders as nothing: a quote of one must stay the escape the file has.
  // A fresh RegExp, because INVISIBLE is global and `.test` on a global regex keeps `lastIndex` between calls.
  const invisible = new RegExp(INVISIBLE.source, 'u').test(text) ? ['invisible character (zero-width, bidi or BOM): write it as an escape such as \\uFEFF'] : [];
  // Quoted code is not voice; an emoji is refused there too.
  const prose = text.replace(/`[^`\n]+`/g, '``');
  return [...BANNED.filter(([re, what]) => re.test(what === 'emoji' ? text : prose)).map(([, what]) => what), ...invisible, ...findSecrets(text).map((s) => `${s} in text: cite where it is, never the value`)];
}

const MAX_TITLE = 80;

export function lintFinding(f: Finding): string[] {
  const problems = lintText(`${f.title ?? ''}\n${f.body}\n${f.fix ?? ''}`);
  if (f.title !== undefined && (f.title.length > MAX_TITLE || /[\n<>*]/.test(f.title))) problems.push(`title must be one plain line of ${MAX_TITLE} characters at most, with no markup but backticks`);
  if (/^#{1,6}\s/m.test(f.body)) problems.push('heading in an inline comment');
  if (!(f.severity in LABEL)) problems.push(`unknown severity "${String(f.severity)}": one of ${Object.keys(LABEL).join(', ')}`);
  if ([f.body, f.title ?? ''].some((t) => /^\W*(critical|high|medium|minor|major|low)\b\W*[:\]*]/i.test(t.trim()))) problems.push('severity label written in the body or title; `sous post` adds it');
  if (!f.path || !Number.isInteger(f.line) || f.line < 1) problems.push('finding has no file and line');
  return problems;
}
