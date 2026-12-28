import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { decide } from '../src/guard.ts';
import { imageLinks, imageType, saveScreenshots } from '../src/screenshots.ts';

const HOST = 'https://private-user-images.githubusercontent.com';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const img = (src: string) => `<p><img width="9" src="${src}" alt="x"></p>`;

test('only images uploaded to GitHub are linked, five at most', () => {
  const bad = ['http://private-user-images.githubusercontent.com/a', `${HOST}.evil.com/a`, `${HOST}@evil.com/a`, `${HOST}:8443/a`, 'http://169.254.169.254/x', 'not a url'];
  assert.deepEqual(imageLinks(bad.map(img).join('')), []);
  assert.deepEqual(imageLinks(img(`${HOST}/1/a.png?jwt=x&amp;y=1`)), [`${HOST}/1/a.png?jwt=x&y=1`]);
  assert.equal(imageLinks(Array.from({ length: 9 }, (_, i) => img(`${HOST}/${i}`)).join('')).length, 5);
});

test('an image is saved by what its bytes say, with no redirect or token; anything else is left out', async () => {
  assert.equal(imageType(Buffer.from('<svg onload=x>')), null);
  const replies: Record<string, () => Response> = {
    ok: () => new Response(PNG),
    html: () => new Response('<html>'),
    big: () => new Response(Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)])),
    gone: () => new Response('no', { status: 404 }),
    down: () => {
      throw new Error('offline');
    },
  };
  const seen: (RequestInit | undefined)[] = [];
  const fetcher = (async (link: string, init?: RequestInit) => {
    seen.push(init);
    return replies[link.split('/').at(-1)!]!();
  }) as typeof fetch;
  const gh = async () => JSON.stringify({ body_html: Object.keys(replies).map((k) => img(`${HOST}/${k}`)).join('') });
  const prText = join(mkdtempSync(join(tmpdir(), 'sous-img-')), 'r-1-abc.pr-text.md');
  const saved = await saveScreenshots(gh, 'o/r', 1, '![a](b)', prText, fetcher);
  assert.deepEqual(saved.map((f) => basename(f)), ['1.png']);
  assert.deepEqual(readFileSync(saved[0]!), PNG);
  assert.ok(seen.length === 5 && seen.every((i) => i?.redirect === 'error' && !i.headers));
  for (const [agent, ok] of [['lens', true], ['verifier', false], ['writer', false]] as const) assert.equal(decide({ tool_name: 'Read', tool_input: { file_path: saved[0]! }, agent_type: agent }).ok, ok, agent);
});

test('a description with no image asks GitHub nothing', async () => {
  const gh = async () => {
    throw new Error('asked');
  };
  assert.deepEqual(await saveScreenshots(gh, 'o/r', 1, 'Why.', '/nowhere/x.pr-text.md'), []);
});
