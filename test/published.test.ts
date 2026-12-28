import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanForPublishing, findSecrets } from '../src/published.ts';
import { lintText } from '../src/voice-lint.ts';

test('credential shapes are redacted and refused by the lint', () => {
  const t = 'token ghp_abcdefghijklmnopqrstuvwxyz0123 and AKIAABCDEFGHIJKLMNOP';
  assert.equal(cleanForPublishing(t), 'token [redacted] and [redacted]');
  assert.deepEqual(findSecrets(t), ['GitHub token', 'AWS access key']);
  assert.ok(lintText(t).some((p) => /cite where it is/.test(p)));
  assert.deepEqual(findSecrets('see src/config.ts:12'), []);
});

test('an App token with a JWT, a token right after a colour code or an escape, and a key cut short are redacted', () => {
  const jwt = `eyJ${'a'.repeat(30)}.eyJ${'b'.repeat(60)}.${'c'.repeat(43)}`;
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${`${'Q'.repeat(64)}\n`.repeat(3)}`;
  for (const [secret, what] of [[`ghs_1234567_${jwt}`, 'GitHub token'], [`\x1b[32mghp_${'A'.repeat(36)}`, 'GitHub token'], [`\\nAKIA${'A'.repeat(16)}`, 'AWS access key'], [pem, 'private key'], [jwt, 'JWT']] as const) {
    assert.ok(findSecrets(secret).includes(what), what);
    assert.doesNotMatch(cleanForPublishing(secret), /[aAbcQ]{16}/);
  }
  for (const plain of ['the task-force-meeting-notes-folder', 'a file with -----BEGIN RSA PRIVATE KEY----- in it', 'ghs_ and sk- are prefixes']) assert.deepEqual(findSecrets(plain), []);
});

test('images become links and @mentions are put in code, outside code spans', () => {
  assert.equal(cleanForPublishing('![x](https://t.example/p.png)'), '[image: x](https://t.example/p.png)');
  assert.equal(cleanForPublishing('ask @octocat or @acme/reviewers'), 'ask `@octocat` or `@acme/reviewers`');
  assert.equal(cleanForPublishing('mail a@b.com and `@types/node`'), 'mail a@b.com and `@types/node`');
});

test('an invisible character in text Sous posts is refused; its escape is not', () => {
  assert.ok(lintText('the regex is /^﻿/ here').some((p) => /invisible character/.test(p)));
  assert.ok(lintText('zero​width').some((p) => /invisible character/.test(p)));
  assert.deepEqual(lintText('the regex is /^\\uFEFF/ here'), []);
  // The check holds no state between calls.
  assert.ok(lintText('zero​width').some((p) => /invisible character/.test(p)));
});
