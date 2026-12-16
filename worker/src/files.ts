import type { Ctx } from './http.js';
import { notFound } from './http.js';

// Files live in an R2 bucket: uploads/<attachment path>, recipes/<picture name>, apks/<app>.apk.

/** Answers with a file, or the part of it that was asked for (videos seek with Range requests). */
export async function sendFile(c: Ctx, bucket: R2Bucket, key: string, headers: Record<string, string>): Promise<Response> {
  const wantsPart = !!c.req.header('range');
  let file: R2ObjectBody | null;
  try {
    file = await bucket.get(key, wantsPart ? { range: c.req.raw.headers } : undefined);
  } catch {
    // A range beyond the file's end.
    return c.body(null, 416);
  }
  if (!file) return notFound(c);
  const all: Record<string, string> = { 'accept-ranges': 'bytes', etag: file.httpEtag, ...headers };
  const r = file.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (!wantsPart || !r) return new Response(file.body, { headers: { ...all, 'content-length': String(file.size) } });
  const start = r.suffix !== undefined ? Math.max(0, file.size - r.suffix) : (r.offset ?? 0);
  const length = r.suffix !== undefined ? file.size - start : (r.length ?? file.size - start);
  return new Response(file.body, {
    status: 206,
    headers: { ...all, 'content-length': String(length), 'content-range': `bytes ${start}-${start + length - 1}/${file.size}` },
  });
}

/** The kind of picture this is, by its first bytes; null when it isn't one that browsers show. */
export function imageType(b: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp' && /^avi[fs]/.test(ascii(8, 12))) return 'image/avif';
  return null;
}
