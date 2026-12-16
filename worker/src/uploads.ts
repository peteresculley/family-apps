import crypto from 'node:crypto';
import { requireAuth } from './auth.js';
import { imageType, sendFile } from './files.js';
import { notFound, readForm, type App, type Services } from './http.js';
import { canReadAttachment, getAttachment, HttpError, insertAttachment, toAttachmentDTO } from './store.js';

// Types safe to render inline. Everything else is forced to download.
const INLINE_TYPES = /^(image\/(jpeg|png|gif|webp|avif)|video\/(mp4|webm)|audio\/[\w.+-]+|application\/pdf)$/;
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_THUMB_BYTES = 1024 * 1024;
const TOO_LARGE = `File too large (max ${MAX_BYTES / 1048576} MB)`;

const pixels = (v: File | string | null) => {
  const n = Number(v);
  return typeof v === 'string' && Number.isInteger(n) && n > 0 && n < 100_000 ? n : null;
};

export function registerUploadRoutes(app: App, s: Services) {
  const { db, files } = s;
  const auth = requireAuth(s);

  /**
   * Multipart: file, and for a picture optionally thumb (a small WebP or JPEG) and its width and height. The app makes those in
   * the browser; without a thumb the picture is shown as a file to download.
   */
  app.post('/api/uploads', auth, async (c) => {
    const form = await readForm(c, MAX_BYTES, TOO_LARGE);
    const file = form.get('file') ?? [...form.values()].find((v) => typeof v !== 'string');
    if (!file || typeof file === 'string') throw new HttpError(400, 'No file');
    if (file.size > MAX_BYTES) throw new HttpError(413, TOO_LARGE);

    const id = crypto.randomBytes(16).toString('hex');
    const path = `${id.slice(0, 2)}/${id}`;
    const mime = (file.type || 'application/octet-stream').toLowerCase();

    const thumb = form.get('thumb');
    let thumbPath: string | null = null;
    if (thumb && typeof thumb !== 'string' && mime.startsWith('image/') && thumb.size <= MAX_THUMB_BYTES) {
      const bytes = new Uint8Array(await thumb.arrayBuffer());
      const type = imageType(bytes);
      if (type === 'image/webp' || type === 'image/jpeg') {
        thumbPath = `${path}.thumb.${type.slice(6)}`;
        await files.put(`uploads/${thumbPath}`, bytes);
      }
    }
    await files.put(`uploads/${path}`, file);

    const row = {
      id,
      uploader_id: c.var.user.id,
      filename: sanitizeFilename(file.name),
      mime,
      size: file.size,
      path,
      thumb_path: thumbPath,
      width: thumbPath ? pixels(form.get('width')) : null,
      height: thumbPath ? pixels(form.get('height')) : null,
    };
    insertAttachment(db, row);
    return c.json(toAttachmentDTO(row));
  });

  app.get('/api/uploads/:id', auth, async (c) => {
    const a = getAttachment(db, c.req.param('id'));
    if (!a || !canReadAttachment(db, a, c.var.user.id)) return notFound(c);

    const useThumb = c.req.query('thumb') === '1' && a.thumb_path;
    const mime = useThumb ? (a.thumb_path!.endsWith('.jpeg') ? 'image/jpeg' : 'image/webp') : a.mime;
    const inline = !c.req.query('download') && INLINE_TYPES.test(mime);
    return sendFile(c, files, `uploads/${useThumb ? a.thumb_path : a.path}`, {
      'content-type': inline ? mime : 'application/octet-stream',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
      'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      'cache-control': 'private, max-age=31536000, immutable',
    });
  });
}

function sanitizeFilename(name: string | undefined): string {
  const cleaned = (name || 'file').replace(/[\\/\x00-\x1f]/g, '_').trim();
  return cleaned.slice(-200) || 'file';
}
