import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { requireAuth } from './auth.js';
import type { DB } from './db.js';
import { canReadAttachment, getAttachment, insertAttachment, toAttachmentDTO } from './store.js';

// Types safe to render inline. Everything else is forced to download.
const INLINE_TYPES = /^(image\/(jpeg|png|gif|webp|avif)|video\/(mp4|webm)|audio\/[\w.+-]+|application\/pdf)$/;
const THUMB_TYPES = /^image\/(jpeg|png|gif|webp|avif|heic|heif)$/;

export function registerUploadRoutes(app: FastifyInstance, db: DB, uploadsDir: string, maxBytes: number) {
  const auth = requireAuth(db);
  fs.mkdirSync(uploadsDir, { recursive: true });

  app.post('/api/uploads', { preHandler: auth }, async (req, reply) => {
    const file = await req.file({ limits: { fileSize: maxBytes, files: 1 } });
    if (!file) return reply.code(400).send({ error: 'No file' });

    const id = crypto.randomBytes(16).toString('hex');
    const dir = path.join(uploadsDir, id.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true });
    const rel = path.join(id.slice(0, 2), id);
    const abs = path.join(uploadsDir, rel);

    await pipeline(file.file, fs.createWriteStream(abs));
    if (file.file.truncated) {
      fs.rmSync(abs, { force: true });
      return reply.code(413).send({ error: `File too large (max ${Math.round(maxBytes / 1048576)} MB)` });
    }
    const size = fs.statSync(abs).size;
    const mime = (file.mimetype || 'application/octet-stream').toLowerCase();

    let thumbRel: string | null = null;
    let width: number | null = null;
    let height: number | null = null;
    if (THUMB_TYPES.test(mime)) {
      try {
        const img = sharp(abs, { animated: false }).rotate(); // apply EXIF orientation
        const meta = await sharp(abs).metadata();
        const swap = (meta.orientation ?? 1) >= 5;
        width = (swap ? meta.height : meta.width) ?? null;
        height = (swap ? meta.width : meta.height) ?? null;
        thumbRel = rel + '.thumb.webp';
        await img
          .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 78 })
          .toFile(path.join(uploadsDir, thumbRel));
      } catch (err) {
        req.log.warn({ err: String(err) }, 'thumbnail failed');
        thumbRel = null;
      }
    }

    const row = {
      id,
      uploader_id: req.user!.id,
      filename: sanitizeFilename(file.filename),
      mime,
      size,
      path: rel,
      thumb_path: thumbRel,
      width,
      height,
    };
    insertAttachment(db, row);
    return toAttachmentDTO(row);
  });

  app.get<{ Params: { id: string }; Querystring: { thumb?: string; download?: string } }>(
    '/api/uploads/:id',
    { preHandler: auth },
    async (req, reply) => {
      const a = getAttachment(db, req.params.id);
      if (!a || !canReadAttachment(db, a, req.user!.id)) return reply.code(404).send({ error: 'Not found' });

      const useThumb = req.query.thumb === '1' && a.thumb_path;
      const abs = path.join(uploadsDir, useThumb ? a.thumb_path! : a.path);
      const mime = useThumb ? 'image/webp' : a.mime;
      const inline = !req.query.download && INLINE_TYPES.test(mime);

      reply
        .header('content-type', inline ? mime : 'application/octet-stream')
        .header(
          'content-disposition',
          `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
        )
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox")
        .header('cache-control', 'private, max-age=31536000, immutable');
      if (!useThumb) reply.header('content-length', a.size);
      return reply.send(fs.createReadStream(abs));
    },
  );
}

function sanitizeFilename(name: string | undefined): string {
  const cleaned = (name || 'file').replace(/[\\/\x00-\x1f]/g, '_').trim();
  return cleaned.slice(-200) || 'file';
}
