/**
 * Credential shapes that must never reach GitHub. Shared by the voice lint (refuse) and publishing (redact).
 * A distinctive prefix needs no word boundary before it: logs put a colour code or an escaped newline right there.
 */
export const SECRET_PATTERNS: [RegExp, string][] = [
  // An App's token may be `ghs_<app id>_<JWT>`.
  [/ghs_[A-Za-z0-9]{1,40}_eyJ[\w-]{10,}(?:\.[\w-]+){0,2}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}/g, 'GitHub token'],
  [/(?:\b|(?<=\\[nrt])|(?<=\[[\d;]*m))(AKIA|ASIA)[A-Z0-9]{16}\b/g, 'AWS access key'],
  [/(sk-ant-|\bsk-)[A-Za-z0-9_-]{20,}/g, 'API key'],
  [/xox[abposr]-[A-Za-z0-9-]{10,}\b/g, 'Slack token'],
  [/\bdp\.(st|ct|pt|sa|scim)\.[A-Za-z0-9_.-]{20,}\b/g, 'Doppler token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|(?:\s*[A-Za-z0-9+/=]{16,})+)/g, 'private key'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, 'JWT'],
];

export const findSecrets = (text: string): string[] => SECRET_PATTERNS.filter(([re]) => new RegExp(re.source).test(text)).map(([, what]) => what);

/**
 * Makes model text safe to publish: redacts credential shapes, turns images into links
 * (no tracking pixels or remote loads), and puts @mentions in code so nobody gets notified.
 * Code spans and fences are left as they are, except for redaction.
 */
export function cleanForPublishing(text: string): string {
  let out = text;
  for (const [re] of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (_, alt: string, url: string) => `[image: ${alt || 'link'}](${url})`).replace(/(^|[^\w`/.-])@([A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\/[A-Za-z0-9._-]+)?)\b/g, '$1`@$2`'),
    )
    .join('');
}
