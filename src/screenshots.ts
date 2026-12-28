import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Gh } from './gh.ts';

const HOST = 'private-user-images.githubusercontent.com';
const MAX_IMAGES = 5;
const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** Signed links to images uploaded to GitHub, from a body GitHub rendered. No other host is ever fetched. */
export function imageLinks(html: string): string[] {
  const links = [...html.matchAll(/<img\b[^>]*?\ssrc="([^"]+)"/gi)].map((m) => m[1]!.replaceAll('&amp;', '&'));
  return [...new Set(links)].filter((l) => URL.canParse(l) && new URL(l).origin === `https://${HOST}`).slice(0, MAX_IMAGES);
}

/** The type its first bytes show, whatever the link or the server calls it; null for anything the Read tool can't show. */
export function imageType(b: Buffer): 'png' | 'jpg' | 'gif' | 'webp' | null {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (/^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return 'gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

async function download(link: string, fetcher: typeof fetch): Promise<Buffer | null> {
  const r = await fetcher(link, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok || !r.body) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of r.body) {
    size += part.length;
    if (size > MAX_BYTES) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/**
 * Saves the images in a PR's description. Their folder's name ends as the PR text's does: an image can hold
 * words, so the guard keeps it from the verifier and writer as it does the text. One that fails is left out.
 */
export async function saveScreenshots(gh: Gh, repo: string, n: number, body: string | null, prText: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  if (!/!\[|<img\b/i.test(body ?? '')) return [];
  // The links are signed for a few minutes, so they are read right before the download.
  const html = await gh(['api', '-H', 'Accept: application/vnd.github.full+json', `repos/${repo}/pulls/${n}`]).then((r) => (JSON.parse(r) as { body_html?: string }).body_html ?? '', () => '');
  const dir = `${prText}.images`;
  const saved = await Promise.all(imageLinks(html).map(async (link, i) => {
    const image = await download(link, fetcher).catch(() => null);
    const type = image && imageType(image);
    if (!type) return [];
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${i + 1}.${type}`);
    writeFileSync(file, image);
    return [file];
  }));
  return saved.flat();
}
