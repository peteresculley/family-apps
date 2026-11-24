// Renders PNG app icons from <app>/public/favicon.svg.
// Run from the repo root:  node web/shared/icons.mjs web/todo '#2563eb'
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const [dir, background] = process.argv.slice(2);
if (!dir || !background) {
  console.error('Usage: node web/shared/icons.mjs <app dir> <maskable background colour>');
  process.exit(1);
}
const pub = path.resolve(dir, 'public');
const svg = fs.readFileSync(path.join(pub, 'favicon.svg'));
const out = (f) => path.join(pub, f);

await sharp(svg).resize(192, 192).png().toFile(out('icon-192.png'));
await sharp(svg).resize(512, 512).png().toFile(out('icon-512.png'));
await sharp(svg).resize(180, 180).png().toFile(out('apple-touch-icon.png'));
// Maskable: full-bleed background with the glyph inside the 80% safe zone.
const inner = await sharp(svg).resize(400, 400).png().toBuffer();
await sharp({ create: { width: 512, height: 512, channels: 4, background } })
  .composite([{ input: inner, gravity: 'center' }])
  .png()
  .toFile(out('icon-maskable-512.png'));
console.log(`icons written to ${pub}`);
