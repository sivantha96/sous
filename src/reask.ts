/**
 * CodeRabbit posts a notice when it hits its review limit ("rate limited by coderabbit ... available
 * in 12 minutes") and then never reviews that commit unless someone asks again. A scheduled run asks
 * for it once the limit has lifted, as `@coderabbitai review`, once per commit.
 */
export const REASK_BODY = '@coderabbitai review';
/** Asked this long after the notice says the next review is available. */
const SLACK_MINUTES = 2;
/** When the notice gives no time. */
const DEFAULT_MINUTES = 60;

interface Comment {
  user: { login: string } | null;
  body: string | null;
  created_at: string;
  /** CodeRabbit keeps one limit notice per PR and edits it on each rate-limited push. */
  updated_at?: string;
}

/** CodeRabbit's latest limit notice on the PR: when it was posted and how long it said to wait. */
export function limitNotice(comments: Comment[], login: string): { at: string; minutes: number } | null {
  const visible = (c: Comment) => (c.body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  // A file-count skip ("289 over the limit of 150") never lifts with time, though its hidden marker says rate limited.
  const notice = comments.filter((c) => c.user?.login === login && /rate limited by coderabbit|rate limit exceeded|review limit|next included review/i.test(visible(c)) && !/over the limit of \d+/i.test(visible(c))).at(-1);
  if (!notice) return null;
  const body = notice.body ?? '';
  const hours = /available in[^.\n]*?(\d+)\s*hours?/i.exec(body);
  const minutes = /available in[^.\n]*?(\d+)\s*minutes?/i.exec(body);
  const seconds = /available in[^.\n]*?(\d+)\s*seconds?/i.exec(body);
  const wait = hours || minutes || seconds ? Number(hours?.[1] ?? 0) * 60 + Number(minutes?.[1] ?? 0) + Math.ceil(Number(seconds?.[1] ?? 0) / 60) : DEFAULT_MINUTES;
  return { at: notice.updated_at ?? notice.created_at, minutes: wait };
}

export interface ReaskInput {
  open: boolean;
  /** When the head commit was pushed. */
  headAt: string;
  notice: { at: string; minutes: number } | null;
  /** CodeRabbit reviews on the PR, by when they were submitted. */
  reviewedAt: string[];
  /** `@coderabbitai review` comments already on the PR, whoever posted them. */
  askedAt: string[];
  /** Sous already asked for this head. */
  askedHead: boolean;
  now: Date;
}

/** Whether to ask CodeRabbit again now, and when not, why. */
export function reaskDue(i: ReaskInput): { ask: true } | { ask: false; why: string } {
  const no = (why: string) => ({ ask: false as const, why });
  if (!i.open) return no('the PR is not open');
  if (!i.notice) return no('no limit notice from CodeRabbit');
  if (i.headAt > i.notice.at) return no('the head moved after the notice; CodeRabbit reviews a new push by itself');
  if (i.askedHead || i.askedAt.some((t) => t > i.notice!.at)) return no('already asked for this commit');
  if (i.reviewedAt.some((t) => t > i.notice!.at)) return no('CodeRabbit has reviewed since the notice');
  const liftsAt = Date.parse(i.notice.at) + (i.notice.minutes + SLACK_MINUTES) * 60_000;
  if (i.now.getTime() < liftsAt) return no(`the limit lifts at ${new Date(liftsAt).toISOString()}`);
  return { ask: true };
}
