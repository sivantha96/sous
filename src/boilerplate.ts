/**
 * Review bots wrap long machine text in collapsed `<details>` blocks: prompts for other AI agents,
 * the bot's own analysis and script output, commit and file lists. None of it is a point about the
 * PR, and a long-lived PR carries hundreds of lines of it. Blocks that hold findings (outside the
 * diff range, duplicates, nitpicks) have other summaries and stay.
 */
const BOILERPLATE = /prompt for (all )?ai agents|learnings? (used|added)|review details|committable suggestion|analysis chain|scripts? executed|^commits\b|files (selected|ignored|skipped|not reviewed|not processed)|^configuration used|^additional context used|^tips\b|^finishing touches|^walkthrough$/i;

interface Block {
  start: number;
  end: number;
  children: Block[];
}

/** Removes a bot comment's collapsed boilerplate blocks, nested ones included, and counts them. */
export function dropBotBoilerplate(body: string): { text: string; removed: number } {
  const roots: Block[] = [];
  const open: Block[] = [];
  for (const m of body.matchAll(/<details\b[^>]*>|<\/details>/gi)) {
    if (m[0].startsWith('</')) {
      const b = open.pop();
      if (b) b.end = m.index + m[0].length;
    } else {
      const b: Block = { start: m.index, end: -1, children: [] };
      (open.at(-1)?.children ?? roots).push(b);
      open.push(b);
    }
  }
  let removed = 0;
  const render = (from: number, to: number, blocks: Block[]): string => {
    let out = '';
    let at = from;
    for (const b of blocks) {
      // A block that never closes is left as it is.
      if (b.end < 0) continue;
      out += body.slice(at, b.start);
      const summary = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(body.slice(b.start, b.end))?.[1] ?? '';
      const label = summary.replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
      if (BOILERPLATE.test(label)) removed++;
      else out += render(b.start, b.end, b.children);
      at = b.end;
    }
    return out + body.slice(at, to);
  };
  const text = render(0, body.length, roots);
  return { text: removed ? text.replace(/\n{3,}/g, '\n\n') : body, removed };
}
