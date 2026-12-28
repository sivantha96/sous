import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { badge, headed, LABEL, ownPoints, plainBadges, unheaded } from '../src/comment.ts';
import { isDuplicate } from '../src/evidence.ts';
import { lintFinding, type Finding, type Severity } from '../src/voice-lint.ts';

const f = (more: Partial<Finding> = {}): Finding => ({ severity: 'major', path: 'a.ts', line: 3, title: 'Empty list crashes the export', body: 'the loop reads `rows[0]` first. An empty list has none.', ...more });

test('every badge has its image in the repo, and reads as its label once the image is gone', () => {
  for (const [severity, label] of Object.entries(LABEL)) {
    const file = /severity\/([a-z]+\.png)/.exec(badge(severity as Severity))![1]!;
    assert.ok(existsSync(new URL(`../assets/severity/${file}`, import.meta.url)), file);
    assert.equal(plainBadges(badge(severity as Severity)), `[${label}]`);
  }
  // Only the exact tag Sous writes is let past the link check.
  const other = '<img alt="HIGH" src="https://evil.example/high.png" height="20" align="top">';
  assert.equal(plainBadges(other), other);
});

test("a comment is compared by its own words, whichever layout it was posted in", () => {
  const body = f().body;
  assert.ok(headed(f(), body).endsWith(` **Empty list crashes the export**\n\n${body}`));
  for (const posted of [headed(f(), body), headed(f({ title: undefined }), body), `**[HIGH]** ${body}`]) {
    assert.equal(unheaded(posted), body);
    assert.ok(isDuplicate(f({ title: 'Other words' }), { path: 'a.ts', line: 3, body: posted }));
  }
});

test('only points about the PR are read back from a posted review body', () => {
  assert.equal(ownPoints('- Sous read 4 of 9 changed files; the rest were not reviewed.\n- how was this tested?\n\n_From me_\n\n<!-- sous:abc -->'), 'how was this tested?');
  assert.equal(ownPoints('This review read aaaaaaaaaaaa. Commits pushed after it are reviewed next.\n\n_From me_'), '');
});

test('a title is one short plain line with no severity and no markup', () => {
  assert.deepEqual(lintFinding(f()), []);
  assert.deepEqual(lintFinding(f({ title: undefined })), []);
  for (const title of ['x'.repeat(81), 'a\nb', '<b>x</b>', 'a **b**']) assert.match(lintFinding(f({ title })).join(), /title must be one plain line/);
  assert.match(lintFinding(f({ title: 'HIGH: it crashes' })).join(), /severity label/);
});
