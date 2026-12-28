/**
 * Text a person reading the PR on GitHub can't see but a model reads: HTML comments, characters that
 * display as nothing (zero-width, bidirectional controls, Unicode tags, fillers), image alt text, link titles
 * and HTML attributes. GitHub's own coding agent strips the same before reading an issue. In code, bidi
 * controls can make a line read differently from how it runs, so the diff's are reported as findings rather
 * than removed. U+FE0F stays: emoji use it.
 */
export const INVISIBLE = /(?!\uFE0F)\p{Default_Ignorable_Code_Point}|[\uFFF9-\uFFFB]/gu;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/;
const HTML_COMMENT = /<!--(?! sous:[0-9a-f]+ -->)[\s\S]*?-->/g;
const CODE = /((?<![\\`])```[\s\S]*?```|(?<![\\`])`[^`\n]*`)/g;
const HTML_TAG = /<[a-z](?:"[^"]*"|'[^']*'|[^'"<>])*>/gi;
const HIDDEN_ATTRIBUTE = /\s(?:alt|title|aria-label|placeholder|data-[\w-]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/gi;

/** Markup whose words show only on hover or not at all. Code shows as it is written, so it is left alone. */
const stripUnshown = (text: string): string =>
  text
    .split(CODE)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            // Cut at each `]` first: matching from every `![` takes seconds on a body that is full of them.
            .replace(/[^\]]+(?:\](?=[([]))?/g, (piece) => (piece.endsWith(']') ? piece.replace(/!\[[\s\S]*/, '![]') : piece))
            .replace(/(\]\([^()\s]+)\s+(?:"[^"]*"|'[^']*')\s*\)/g, '$1)')
            .replace(/^( {0,3}\[[^\]\n]+\]:[ \t]*\S+)[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))[ \t]*$/gm, '$1')
            .replace(HTML_TAG, (tag) => tag.replace(HIDDEN_ATTRIBUTE, '')),
    )
    .join('');

/** `removed` counts comments and invisible characters only: ordinary screenshots have alt text too. */
export function stripHidden(text: string): { text: string; removed: number } {
  let removed = 0;
  const out = text
    .replace(HTML_COMMENT, () => {
      removed++;
      return '';
    })
    .replace(INVISIBLE, () => {
      removed++;
      return '';
    });
  return { text: stripUnshown(out), removed };
}

export interface HiddenChar {
  path: string;
  line: number;
  codepoints: string[];
  bidi: boolean;
}

/** Added lines in a unified diff (`git diff`) that carry invisible or bidi characters. */
export function hiddenInDiff(diff: string): HiddenChar[] {
  const out: HiddenChar[] = [];
  let path = '';
  let line = 0;
  for (const row of diff.split('\n')) {
    if (row.startsWith('+++ ')) {
      path = row.replace(/^\+\+\+ (b\/)?/, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (row.startsWith('-') || row.startsWith('\\')) continue;
    if (row.startsWith('+')) {
      const found = row.match(INVISIBLE);
      // A byte-order mark on a file's first line is ordinary.
      const real = found?.filter((c) => !(c === '\uFEFF' && line === 1));
      if (real?.length) out.push({ path, line, codepoints: [...new Set(real.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`))], bidi: real.some((c) => BIDI.test(c)) });
    }
    line++;
  }
  return out;
}
