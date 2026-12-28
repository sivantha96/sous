import { lineMatch, type Case, type Gold } from './replay.ts';

/** An inline comment as GitHub returns it, with what a miss needs. */
export interface Raised {
  id: number;
  in_reply_to_id?: number;
  user: { login: string } | null;
  body: string;
  path: string;
  original_line: number | null;
  original_commit_id: string;
  created_at: string;
}

type Spot = { path: string; line: number; body: string };

/** What Sous had at the head it reviewed. `context` is the file its lenses read, null when it is gone. */
export interface Reviewed {
  at: string;
  context: string | null;
  candidates: Spot[];
  posted: Spot[];
}

const YES = /\b(fixed|fixes|done|added|removed|changed|renamed|moved|updated|corrected|covered|replaced)\b|\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/i;
const NO = /\b(won'?t|will not|not (?:a|an|fix\w*|chang\w*|need\w*|adding|valid|applicable)|leaving|intentional\w*|disagree|no change|by design|already|false positive|out of scope)\b/i;

/** The author's own words say they acted on the point. The caller checks that the file changed too. */
export const accepted = (reply: string): boolean => YES.test(reply) && !NO.test(reply);

export interface Miss extends Gold {
  commentId: number;
  by: string;
  reply: string;
  at: string;
  /** `lens`: nobody raised it. `verifier`: a lens came near it and it was not posted. */
  lostAt: 'lens' | 'verifier';
}

/**
 * Points another reviewer raised on a commit Sous reviewed, that Sous had not been shown, did not post, and the
 * author says they fixed. A point listed in the context file was "already raised", so leaving it out was right.
 */
export function missed(comments: Raised[], reviews: Map<string, Reviewed>, author: string, skip: (c: Raised) => boolean): Miss[] {
  const out: Miss[] = [];
  for (const c of comments) {
    const r = reviews.get(c.original_commit_id);
    if (!r || c.in_reply_to_id || !c.original_line || !c.user || c.user.login === author || skip(c)) continue;
    if (r.context ? r.context.includes(`[${c.id}]`) : c.created_at <= r.at) continue;
    const reply = comments.filter((x) => x.in_reply_to_id === c.id && x.user?.login === author && !skip(x)).at(-1);
    if (!reply || !accepted(reply.body)) continue;
    const g: Gold = { path: c.path, line: c.original_line, text: c.body.replace(/<!--[\s\S]*?-->|<[^>]+>/g, '').trim().slice(0, 500), source: 'missed' };
    // Two bots often raise one point: the first is enough.
    if (r.posted.some((f) => lineMatch(g, f)) || out.some((m) => m.at === c.original_commit_id && lineMatch(g, { path: m.path, line: m.line, body: m.text }))) continue;
    out.push({ ...g, commentId: c.id, by: c.user.login, reply: reply.body.slice(0, 300), at: c.original_commit_id, lostAt: r.candidates.some((f) => lineMatch(g, f)) ? 'verifier' : 'lens' });
  }
  return out;
}

/** A replay case holding a head's misses, added to the one an earlier round wrote. The replay may read nothing newer than its first point. */
export function withMisses(old: Case | null, base: Omit<Case, 'gold' | 'before'>, misses: Miss[], before: string): Case {
  const known = old?.gold ?? [];
  const fresh = misses.filter((m) => !known.some((g) => g.path === m.path && g.line === m.line)).map(({ path, line, text, source }) => ({ path, line, text, source }));
  return { ...base, before: old && old.before < before ? old.before : before, gold: [...known, ...fresh] };
}
