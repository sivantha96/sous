/** What a lens file says it opened, and what its candidates cite. */
export interface LensFile {
  checked?: unknown[];
  candidates?: { path?: string; evidence?: { path?: string }[]; counterEvidence?: { path?: string }[] }[];
}

/**
 * The files no lens opened: not listed in any `checked` and cited by no candidate. A lens may write a path in full,
 * with a line (`a.ts:12`) or with a note after it (`a.ts (whole file)`); each still counts for its file.
 */
export function unopened(files: string[], lenses: LensFile[], tree: string): string[] {
  const seen = lenses
    .flatMap((l) => [...(l.checked ?? []), ...(l.candidates ?? []).flatMap((c) => [c.path, ...[...(c.evidence ?? []), ...(c.counterEvidence ?? [])].map((q) => q.path)])])
    .filter((p): p is string => typeof p === 'string')
    .map((p) => (p.startsWith(`${tree}/`) ? p.slice(tree.length + 1) : p));
  return files.filter((f) => !seen.some((s) => s === f || (s.startsWith(f) && /^[:\s#,]/.test(s.slice(f.length)))));
}
