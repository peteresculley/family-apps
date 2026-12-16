// Making pictures smaller in the browser, before they are uploaded: the server stores files as they come.

/** Decodes a picture the right way up; null when this browser can't (e.g. HEIC in most). */
export async function decode(file: Blob): Promise<ImageBitmap | null> {
  if (!file.type.startsWith('image/')) return null;
  return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
}

/** `inside`: the whole picture, no side longer than `size`, never enlarged. `cover`: a size×size square from its middle. */
export async function shrink(img: ImageBitmap, size: number, fit: 'inside' | 'cover', quality = 0.8): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  const scale = fit === 'inside' ? Math.min(1, size / Math.max(img.width, img.height)) : size / Math.min(img.width, img.height);
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  canvas.width = fit === 'inside' ? w : size;
  canvas.height = fit === 'inside' ? h : size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  const blob = (type: string) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, quality));
  const webp = await blob('image/webp');
  if (webp?.type === 'image/webp') return webp;
  // Safari can't write WebP. JPEG has no transparency: put white behind.
  ctx.globalCompositeOperation = 'destination-over';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return blob('image/jpeg');
}
