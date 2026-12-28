import type { Finding, Severity } from './voice-lint.ts';

/**
 * How a comment looks on GitHub: a severity badge, a bold title and a folded fix. Code draws all of it, so the
 * writer only ever supplies words.
 */
export const LABEL: Record<Severity, 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'MINOR'> = { critical: 'CRITICAL', major: 'HIGH', minor: 'MEDIUM', nit: 'MINOR', suggestion: 'MINOR' };

/** PNG, not SVG: mail clients that show the comment drop SVG images. The alt text is the label when images are off. */
const BADGES = 'https://raw.githubusercontent.com/sivantha96/sous/main/assets/severity';
export const badge = (severity: Severity): string => `<img alt="${LABEL[severity]}" src="${BADGES}/${LABEL[severity].toLowerCase()}.png" height="20" align="top">`;
const BADGE = new RegExp(`<img alt="(${[...new Set(Object.values(LABEL))].join('|')})" src="${BADGES.replace(/[.]/g, '\\.')}/[a-z]+\\.png" height="20" align="top">`, 'g');

/** Badges as `[HIGH]`: for a model, which can't see an image, and for the outbound check, which refuses links Sous did not mean to send. */
export const plainBadges = (body: string): string => body.replace(BADGE, '[$1]');

export const headed = (f: Pick<Finding, 'severity' | 'title'>, text: string): string => (f.title?.trim() ? `${badge(f.severity)} **${f.title.trim()}**\n\n${text}` : `${badge(f.severity)} ${text}`);

/** A posted comment's own words, without its label, badge or title: what duplicate checks compare. */
export const unheaded = (body: string): string => plainBadges(body).replace(/^(?:\[(?:CRITICAL|HIGH|MEDIUM|MINOR)\] (?:\*\*[^\n]*\*\*\n\n)?|\*\*\[(?:CRITICAL|HIGH|MEDIUM|MINOR)\]\*\* )/, '');

/** The fix, folded so the comment shows its point first. The blank lines let GitHub render the markdown inside. */
export const folded = (fix: string): string => (fix ? `<details><summary>Fix</summary>\n\n${fix}\n\n</details>` : '');

/** The points about the PR in a posted Sous review body. The lines on what was read are no such point. */
export function ownPoints(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((l) => l.replace(/^- /, '').trim())
    .filter((l) => l && !/^_[^_].*_$/.test(l) && !/^(Sous read \d+ of \d+ changed files|This review read [0-9a-f]{12}\.)/.test(l))
    .join(' ');
}
