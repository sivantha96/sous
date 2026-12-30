/**
 * Decides, from the changed paths alone, how deep a review goes: which lenses run, whether the
 * "what was missed" pass runs, and the risk drivers behind it. Plain rules, no model call.
 */
export interface PlanFile {
  filename: string;
  additions: number;
  deletions: number;
  /** GitHub's file status; `removed` is a whole-file deletion. */
  status?: string;
}

export interface Plan {
  risk: number;
  drivers: string[];
  lenses: string[];
  missedPass: boolean;
  /** Lenses that run twice, each time without seeing the other: two readers of a risky change find different bugs. */
  secondPass: string[];
  /** The PR description says how the change was tested: steps, commands, screenshots or a testing section. */
  testingNotes: boolean;
  /** Files ordered most important first, for large PRs. */
  order: string[];
  /** Files past the first MAX_FILES of `order`: not read this run. */
  capped: string[];
  /** Over MAX_REVIEW_LINES changed lines outside tests: too large for a useful review. */
  tooLarge: boolean;
  /** One lens reads this change; `fullLenses` run too when it asks for them. */
  light: boolean;
  fullLenses?: string[];
  /** The single reader stands in for a panel that ran a short while ago, whatever the size of this push. */
  oneReader?: true;
  /** Sections the PR text answers with "none", so the verifier can hold them against the diff without reading the text. */
  noneSections: string[];
}

/** How many files one review reads, in `order`. */
export const MAX_FILES = 40;
/** Changed lines outside tests past which a review is skipped; a guess, the largest PR reviewed in full was far smaller. */
export const MAX_REVIEW_LINES = 20_000;

/**
 * The file-type checklists (`prompts/checks/<name>.md`) a change needs, each with the lens that reads it: the first of
 * its readers this review runs. No matching file, no checklist, so nobody reads rules for files that aren't there.
 */
export function checklists(paths: string[], lenses: string[]): { name: string; lens: string }[] {
  const wanted = [
    { name: 'github-workflows', files: /(^|\/)\.github\/(workflows|actions)\/.+\.ya?ml$|(^|\/)action\.ya?ml$/, readers: ['security', 'correctness', 'light'] },
    { name: 'sql', files: /\.sql$|(^|\/)migrations\/.+\.(sql|ts|js|py|rb)$/, readers: ['correctness', 'light'] },
  ];
  return wanted.flatMap(({ name, files, readers }) => {
    const lens = readers.find((r) => lenses.includes(r));
    return lens && paths.some((p) => files.test(p)) ? [{ name, lens }] : [];
  });
}

/** Matched on whole path segments, never substrings: `token` must not match `tokenizer`. */
const TRIGGERS: { name: string; segments: RegExp; lenses: string[]; weight: number }[] = [
  { name: 'database or migrations', segments: /^(migrations?|seeders?|db|sql|schema|drizzle|prisma)$/, lenses: ['specs-and-safety', 'security'], weight: 25 },
  { name: 'auth, tenancy or money', segments: /^(auth|authn|authz|session|sessions|tenant|tenants|tenancy|payments?|billing|money|stripe|wallet|rbac|permissions?)$/, lenses: ['security', 'specs-and-safety'], weight: 25 },
  { name: 'infrastructure or CI', segments: /^(infra|pulumi|terraform|\.github|policy|iam)$/, lenses: ['org-rules', 'security'], weight: 20 },
  { name: 'public contracts', segments: /^(contracts?|openapi|api|routes|events|webhooks?|proto|graphql)$/, lenses: ['contracts', 'specs-and-safety'], weight: 15 },
  { name: 'runtime start-up', segments: /^(instrument|telemetry|tracing|otel|sentry|bootstrap|main|server|worker|workers|queue|queues)(\.[a-z]+)?$/, lenses: ['specs-and-safety', 'correctness'], weight: 10 },
  { name: 'docs and decisions', segments: /^(docs|decisions|adr|runbooks?)$/, lenses: ['docs-and-decisions'], weight: 5 },
  { name: 'app UI', segments: /^(apps|components|screens|ui)$/, lenses: ['org-rules'], weight: 5 },
  { name: 'dependencies', segments: /^(package\.json|pnpm-workspace\.yaml|Dockerfile|pyproject\.toml|Cargo\.toml|go\.mod)$/, lenses: ['specs-and-safety', 'pr-hygiene'], weight: 10 },
];

const isTest = (p: string): boolean => /(^|\/)(tests?|__tests__|spec)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /(^|\/)test_[^/]+\.py$/.test(p) || /_test\.(go|py)$/.test(p);

/** Made-up input for a test: its name says nothing about what the change touches. */
const isFixture = (p: string): boolean => /(^|\/)(__)?fixtures(__)?\//.test(p);

/** Drizzle's record of the schema after a migration: generated from the tables file, which the review reads. */
const isSnapshot = (p: string): boolean => /(^|\/)migrations\/.+\/snapshot\.json$/.test(p);
/** The files a schema change is made of. */
const isSchemaFile = (p: string): boolean => /(^|\/)migrations\//.test(p) || /\.tables\.ts$/.test(p);

const isProse = (p: string): boolean => /\.(md|mdx|txt)$/i.test(p);

/** A push with fewer changed code lines than this, on a PR reviewed before, gets the core lenses: the full set read the PR already. */
export const SMALL_INCREMENT = 50;

/** A push that changes at most this many plan lines can get the light review: larger ones kept yielding points only the plan lenses found. */
const SMALL_PLAN_PUSH = 15;

/** Plans, specs and design docs: what most accepted findings Sous missed were about. */
const isPlan = (p: string): boolean => isProse(p) && /(^|\/)(plans?|specs?|designs?|rfcs?)\//.test(p);
const PLAN_LENSES = ['plan-build', 'plan-behaviour'];

/**
 * A light review: one lens reads the whole change for everything the core lenses look for. Only for a small change
 * that is no plan or spec and touches no sensitive path; that lens can still ask for the full set (`escalate`).
 */
export const LIGHT = { codeLines: 100, lines: 400, files: 15 };
const SENSITIVE = ['database or migrations', 'auth, tenancy or money', 'infrastructure or CI'];

/** Lenses every review runs, whatever the paths. */
const ALWAYS = ['correctness', 'tests-and-guards', 'pr-hygiene', 'docs-and-decisions'];

/** Template sections the PR text answers with "none": their labels only, never the author's words. */
export const noneSections = (body: string): string[] => [...new Set([...body.matchAll(/^#{1,6}\s*([A-Za-z][A-Za-z /&-]{0,40}?)\s*\n+\s*none\b/gim), ...body.matchAll(/^\s*(?:[-*]\s*)?(?:\*\*)?([A-Z][A-Za-z /&-]{0,30}?)(?:\*\*)?:(?:\*\*)?\s*none\b/gm)].map((m) => m[1]!.trim()))];

/** A testing heading or heading-like line, a checked test box, a command block, or an image or video in the PR description. */
export const hasTestingNotes = (body: string): boolean =>
  /^#{1,6}\s*(how\b[^\n]*\btest\w*|test(ing|ed|s)?|evidence|verification|verified|qa)\b/im.test(body) ||
  // The same heading as a plain or bold line of its own ("How it was tested", "**Testing:**").
  /^\s*(\*\*|__)?(how\b[^\n]*\btest\w*\??|testing|test plan|tested|verification|qa)(\*\*|__)?\s*:?\s*(\*\*|__)?\s*$/im.test(body) ||
  /^\s*[-*]\s*\[x\].*\b(test|verif|tried|ran)/im.test(body) ||
  /```[\s\S]*?\b(test|curl|pnpm|npm|yarn|pytest|go test)\b[\s\S]*?```/i.test(body) ||
  /!\[[^\]]*\]\(|<img\s|<video\s|\.(png|jpe?g|gif|mp4|mov)\b/i.test(body);

/** A path's segments plus the words of its file name: `auth.middleware.ts` also gives `auth` and `middleware`. Still whole words, so `tokenizer.ts` never matches `token`. */
const words = (path: string): string[] => {
  const segments = path.split('/');
  return [...segments, ...(segments.at(-1) ?? '').split(/[.\-_]/).filter(Boolean)];
};

export function plan(files: PlanFile[], opts: { stacked: boolean; orgRules: boolean; body?: string; carried?: string[]; incremental?: boolean; oneReader?: boolean }): Plan {
  const drivers = new Set<string>();
  const lenses = new Set(ALWAYS);
  let risk = 0;
  const weightOf = new Map<string, number>();
  const carried = new Set(opts.carried ?? []);
  for (const f of files) {
    // A test file's name says what it tests, not what it changes: it adds no trigger or lens.
    const segments = isTest(f.filename) || isFixture(f.filename) ? [] : words(f.filename);
    let w = 0;
    for (const t of TRIGGERS) {
      if (segments.some((s) => t.segments.test(s))) {
        if (!drivers.has(t.name)) risk += t.weight;
        drivers.add(t.name);
        // Prose has no query, grant or secret to check, and a service folder named `api` is not itself a contract.
        for (const l of t.lenses) if (!(l === 'security' && isProse(f.filename)) && !(l === 'contracts' && !segments.some((s, i) => t.segments.test(s) && !(i === 1 && s === 'api' && /^(services|apps)$/.test(segments[0]!))))) lenses.add(l);
        w += t.weight;
      }
    }
    // Code before its tests, then by risk weight, then by size.
    // A file carried over from an earlier run's cap comes after this run's own files. A whole-file deletion can't
    // take a comment and runs nowhere, so it ranks after every file that still exists, tests included.
    const tier = f.status === 'removed' ? -20_000_000 : carried.has(f.filename) ? -10_000_000 : 0;
    weightOf.set(f.filename, tier + (isTest(f.filename) || isFixture(f.filename) || isSnapshot(f.filename) ? 0 : 1_000_000) + w * 1000 + Math.min(999, f.additions + f.deletions));
  }
  const changed = files.reduce((n, f) => n + f.additions + f.deletions, 0);
  // Size risk counts code lines only: a thousand lines of new tests are not a thousand lines of risk.
  const riskLines = files.filter((f) => !isTest(f.filename) && !isSnapshot(f.filename)).reduce((n, f) => n + f.additions + f.deletions, 0);
  const planLines = files.filter((f) => isPlan(f.filename)).reduce((n, f) => n + f.additions + f.deletions, 0);
  const small = !!opts.incremental && riskLines < SMALL_INCREMENT;
  const sizeRisk = Math.min(30, Math.round(riskLines / 50));
  if (sizeRisk >= 10) drivers.add(`${riskLines} changed code lines`);
  risk = Math.min(100, risk + sizeRisk);
  const untested = files.some((f) => !isTest(f.filename) && !isSnapshot(f.filename) && f.additions > 20) && !files.some((f) => isTest(f.filename));
  if (untested) {
    risk = Math.min(100, risk + 10);
    drivers.add('new code without test changes');
  }
  // A plan line or two beside a code change is a doc edit: docs-and-decisions reads it. A push that is mostly plan keeps both lenses, however small.
  if (planLines >= 20 || (planLines > 0 && planLines * 10 >= changed)) {
    for (const l of PLAN_LENSES) lenses.add(l);
    // With no code to read, their checks cover what these two would look for.
    if (files.every((f) => isProse(f.filename))) for (const l of ['correctness', 'tests-and-guards']) lenses.delete(l);
  }
  // Its points are about the title, the description and the PR's shape, which a push rarely changes: 105 re-reviews gave one comment.
  if (opts.incremental) lenses.delete('pr-hygiene');
  if (opts.stacked) lenses.add('stack-consistency');
  if (opts.orgRules) lenses.add('org-rules');
  // A small push is as deep as its size, not as its paths: they ran the deep lenses on the first review.
  if (small) risk = Math.min(risk, 14);
  if (risk < 15) {
    // Small, low-risk PRs get the core lenses only.
    for (const l of [...lenses]) {
      if (!ALWAYS.includes(l) && !PLAN_LENSES.includes(l) && l !== 'org-rules' && l !== 'stack-consistency') lenses.delete(l);
    }
  } else {
    lenses.add('specs-and-safety');
    // Every PR past the core tier also gets an attacker: a lens that tries to break the change.
    lenses.add('breaker');
  }
  // A first review of a plan needs its own lenses. A few lines pushed to one already reviewed need one careful reader.
  const plans = files.some((f) => isPlan(f.filename)) && !(small && planLines <= SMALL_PLAN_PUSH);
  // The contracts lens is in only for a published shape, where one line can break an old client.
  const sensitive = SENSITIVE.some((d) => drivers.has(d)) || lenses.has('contracts');
  const light = !!opts.oneReader || ((small || !sensitive) && !plans && !carried.size && files.length > 0 && files.length <= LIGHT.files && riskLines <= LIGHT.codeLines && changed <= LIGHT.lines);
  // From 40 a review needs the missed pass and the adversarial round, which a change this small does not.
  if (light) risk = Math.min(risk, 39);
  // A few lines of schema get the database, security and breaker lenses once, not the missed pass and a second attack.
  const source = files.filter((f) => !isTest(f.filename));
  if (riskLines < 20 && source.length > 0 && source.every((f) => isSchemaFile(f.filename))) risk = Math.min(risk, 39);
  // Only code changes need testing notes; a docs or test-only PR doesn't.
  const changesCode = files.some((f) => !isTest(f.filename) && !/\.(md|mdx|txt)$/i.test(f.filename));
  const testingNotes = !changesCode || hasTestingNotes(opts.body ?? '');
  if (!testingNotes) drivers.add('no testing notes in the PR description');
  const order = [...files].sort((a, b) => (weightOf.get(b.filename) ?? 0) - (weightOf.get(a.filename) ?? 0)).map((f) => f.filename);
  // Thousands of lines of new tests are still reviewable; a vendor sync or generated tree is not.
  // A deleted file has no line left to read; what it breaks shows in the files that still name it.
  const codeChanged = files.filter((f) => !isTest(f.filename) && !isSnapshot(f.filename) && f.status !== 'removed').reduce((n, f) => n + f.additions + f.deletions, 0);
  return {
    risk,
    drivers: [...drivers],
    lenses: light ? ['light'] : [...lenses],
    light,
    ...(light ? { fullLenses: [...lenses] } : {}),
    ...(opts.oneReader ? { oneReader: true as const } : {}),
    missedPass: risk >= 40,
    secondPass: risk >= 40 ? ['correctness', 'breaker'].filter((l) => lenses.has(l)) : [],
    testingNotes,
    order,
    capped: order.slice(MAX_FILES),
    tooLarge: codeChanged > MAX_REVIEW_LINES,
    noneSections: noneSections(opts.body ?? ''),
  };
}

/** GitHub blob or tree links to code, pinned later to a commit. */
export interface CodeLink {
  owner: string;
  repo: string;
  ref: string;
  path: string;
  lines?: [number, number];
}

export function codeLinks(text: string): CodeLink[] {
  const out: CodeLink[] = [];
  const re = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:blob|tree)\/([\w./-]+?)\/([^\s)#?]+)(?:#L(\d+)(?:-L(\d+))?)?/g;
  for (const m of text.matchAll(re)) {
    const lines: [number, number] | undefined = m[5] ? [Number(m[5]), Number(m[6] ?? m[5])] : undefined;
    out.push({ owner: m[1]!, repo: m[2]!, ref: m[3]!, path: m[4]!, ...(lines ? { lines } : {}) });
  }
  return out;
}
