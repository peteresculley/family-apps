// Renders PNG app icons from public/favicon.svg. Run: npm run icons -w web
import fs from 'node:fs';
import sharp from 'sharp';

const svg = fs.readFileSync(new URL('../public/favicon.svg', import.meta.url));
const out = (f) => new URL(`../public/${f}`, import.meta.url).pathname;

await sharp(svg).resize(192, 192).png().toFile(out('icon-192.png'));
await sharp(svg).resize(512, 512).png().toFile(out('icon-512.png'));
await sharp(svg).resize(180, 180).png().toFile(out('apple-touch-icon.png'));
// Maskable: full-bleed background with the glyph inside the 80% safe zone.
const inner = await sharp(svg).resize(400, 400).png().toBuffer();
await sharp({ create: { width: 512, height: 512, channels: 4, background: '#0f766e' } })
  .composite([{ input: inner, gravity: 'center' }])
  .png()
  .toFile(out('icon-maskable-512.png'));
console.log('icons written');
