import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import sharp from 'sharp';
import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
import { amountText, recipeWarnings, slugify, type Ingredient, type Step } from './recipeText.js';
import { addShoppingItem } from './shopping.js';
import { HttpError, now, personIds } from './store.js';

// EatWell: the family's recipes (web/recipes, at /r/), shared by every person. Recipes mostly arrive from an AI
// assistant through the MCP tools. Every change first saves the recipe as it was into recipe_versions, so nothing
// is ever overwritten for good. Deleting is only possible from the app itself, never from an assistant.
//
// Pictures are stored here (data/recipes/), never linked: an assistant's image links expire. A picture given as a
// URL is downloaded straight away.

const MAX = { title: 200, description: 2000, notes: 10_000, tags: 20, tag: 30, ingredients: 100, steps: 60, name: 200, unit: 20, note: 200, group: 60, step: 3000 };
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_NAME = /^[0-9a-f]{24}(\.thumb)?\.webp$/;

export interface RecipeDTO {
  id: number;
  title: string;
  description: string;
  /** The servings the stored amounts are for. */
  servings: number;
  prepMin: number | null;
  cookMin: number | null;
  tags: string[];
  notes: string;
  ingredients: Ingredient[];
  steps: Step[];
  /** The picture's file name under /api/recipes/images/ (also <image>.thumb.webp); null when there is none. */
  image: string | null;
  addedBy: number | null;
  updatedBy: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RecipeVersionDTO {
  id: number;
  /** When it was replaced, and by whom. */
  replacedAt: number;
  replacedBy: number | null;
  recipe: RecipeDTO;
}

function rowToRecipe(r: any): RecipeDTO {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    servings: r.servings,
    prepMin: r.prep_min,
    cookMin: r.cook_min,
    tags: JSON.parse(r.tags),
    notes: r.notes,
    ingredients: JSON.parse(r.ingredients),
    steps: JSON.parse(r.steps),
    image: r.image ? `${r.image}.webp` : null,
    addedBy: r.added_by,
    updatedBy: r.updated_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getRecipe(db: DB, id: number): RecipeDTO | null {
  const r = db.prepare('SELECT * FROM recipes WHERE id = ?').get(id);
  return r ? rowToRecipe(r) : null;
}

/** Newest first. Every word of `q` must appear in the title, description, tags, ingredients or notes. */
export function listRecipes(db: DB, f: { q?: string; tag?: string; addedBy?: number } = {}): RecipeDTO[] {
  const where: string[] = [];
  const params: unknown[] = [];
  for (const w of (f.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)) {
    where.push(`search LIKE ? ESCAPE '\\'`);
    params.push(`%${w.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
  }
  if (f.tag) {
    where.push(`EXISTS (SELECT 1 FROM json_each(recipes.tags) WHERE value = ?)`);
    params.push(f.tag.trim().toLowerCase());
  }
  if (f.addedBy !== undefined) {
    where.push('added_by = ?');
    params.push(f.addedBy);
  }
  return (
    db.prepare(`SELECT * FROM recipes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`).all(...params) as any[]
  ).map(rowToRecipe);
}

// ---------- input ----------

function str(v: unknown, what: string, max: number, required = false): string {
  if (v === undefined || v === null) {
    if (required) throw new HttpError(400, `${what} is missing`);
    return '';
  }
  if (typeof v !== 'string') throw new HttpError(400, `${what} must be text`);
  const s = v.trim();
  if (required && !s) throw new HttpError(400, `${what} is empty`);
  if (s.length > max) throw new HttpError(400, `${what} is too long (max ${max} characters)`);
  return s;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ');

function minutes(v: unknown, what: string): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new HttpError(400, `${what} must be a number of minutes`);
  return Math.round(n);
}

function servingsOf(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new HttpError(400, 'Servings must be a whole number from 1 to 100');
  return n;
}

function cleanTags(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, 'Tags must be a list');
  const out: string[] = [];
  for (const t of v) {
    const s = oneLine(str(t, 'Tag', MAX.tag)).toLowerCase();
    if (s && !out.includes(s)) out.push(s);
  }
  if (out.length > MAX.tags) throw new HttpError(400, `Too many tags (max ${MAX.tags})`);
  return out;
}

function cleanIngredients(v: unknown): Ingredient[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, 'Ingredients must be a list');
  if (v.length > MAX.ingredients) throw new HttpError(400, `Too many ingredients (max ${MAX.ingredients})`);
  const out: Ingredient[] = [];
  v.forEach((x: any, n) => {
    if (!x || typeof x !== 'object') throw new HttpError(400, `Ingredient ${n + 1} must be an object`);
    const name = oneLine(str(x.name, `Ingredient ${n + 1}'s name`, MAX.name, true));
    let amount: number | null = null;
    if (x.amount !== undefined && x.amount !== null && x.amount !== '') {
      amount = Number(x.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) throw new HttpError(400, `Ingredient "${name}": amount must be a positive number`);
    }
    // Keys are what steps reference: keep the one given (as a slug), else make one from the name; never repeat.
    let key = slugify(typeof x.key === 'string' && x.key.trim() ? x.key : name);
    if (out.some((i) => i.key === key)) {
      let k = 2;
      while (out.some((i) => i.key === `${key}-${k}`)) k++;
      key = `${key}-${k}`;
    }
    out.push({
      key,
      name,
      amount,
      unit: oneLine(str(x.unit, `Ingredient "${name}": unit`, MAX.unit)),
      note: oneLine(str(x.note, `Ingredient "${name}": note`, MAX.note)),
      scalable: x.scalable !== false,
      group: oneLine(str(x.group, `Ingredient "${name}": group`, MAX.group)),
    });
  });
  return out;
}

function cleanSteps(v: unknown): Step[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, 'Steps must be a list');
  if (v.length > MAX.steps) throw new HttpError(400, `Too many steps (max ${MAX.steps})`);
  return v.map((x: any, n) => {
    if (typeof x === 'string') x = { text: x };
    if (!x || typeof x !== 'object') throw new HttpError(400, `Step ${n + 1} must be an object`);
    return {
      text: str(x.text, `Step ${n + 1}`, MAX.step, true),
      durationMin: minutes(x.durationMin, `Step ${n + 1}'s duration`),
      passive: x.passive === true,
    };
  });
}

type Fields = Omit<RecipeDTO, 'id' | 'image' | 'addedBy' | 'updatedBy' | 'createdAt' | 'updatedAt'>;

/** The fields given in `b`, checked. With `all`, a whole new recipe (title and servings required). */
function cleanFields(b: any, all: boolean): Partial<Fields> {
  const has = (k: string) => all || b[k] !== undefined;
  const f: Partial<Fields> = {};
  if (has('title')) f.title = oneLine(str(b.title, 'Title', MAX.title, true));
  if (has('description')) f.description = str(b.description, 'Description', MAX.description);
  if (has('servings')) f.servings = servingsOf(b.servings ?? (all ? 4 : undefined));
  if (has('prepMin')) f.prepMin = minutes(b.prepMin, 'Prep time');
  if (has('cookMin')) f.cookMin = minutes(b.cookMin, 'Cooking time');
  if (has('tags')) f.tags = cleanTags(b.tags);
  if (has('notes')) f.notes = str(b.notes, 'Notes', MAX.notes);
  if (has('ingredients')) f.ingredients = cleanIngredients(b.ingredients);
  if (has('steps')) f.steps = cleanSteps(b.steps);
  return f;
}

/** Lowercased text that search matches against. */
function searchText(r: Fields): string {
  return [r.title, r.description, r.tags.join(' '), r.ingredients.map((i) => `${i.name} ${i.group}`).join(' '), r.notes]
    .join('\n')
    .toLowerCase();
}

function writeRecipe(db: DB, id: number, r: Fields & { image: string | null }, userId: number) {
  db.prepare(
    `UPDATE recipes SET title = ?, description = ?, servings = ?, prep_min = ?, cook_min = ?, tags = ?, notes = ?,
       ingredients = ?, steps = ?, image = ?, search = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
  ).run(
    r.title,
    r.description,
    r.servings,
    r.prepMin,
    r.cookMin,
    JSON.stringify(r.tags),
    r.notes,
    JSON.stringify(r.ingredients),
    JSON.stringify(r.steps),
    r.image ? r.image.replace(/\.webp$/, '') : null,
    searchText(r),
    userId,
    now(),
    id,
  );
}

/** Keeps the recipe as it is now, before `userId` changes it. */
function saveVersion(db: DB, current: RecipeDTO, userId: number) {
  db.prepare('INSERT INTO recipe_versions (recipe_id, payload, replaced_by, replaced_at) VALUES (?, ?, ?, ?)').run(
    current.id,
    JSON.stringify(current),
    userId,
    now(),
  );
}

// ---------- pictures ----------

/** Any image → a WebP picture plus a small one for lists. Returns the file name. */
async function storeImage(dir: string, input: Buffer | string): Promise<string> {
  const base = crypto.randomBytes(12).toString('hex');
  let img: ReturnType<typeof sharp>;
  try {
    img = sharp(input, { animated: false, limitInputPixels: 80_000_000 }).rotate();
    await img.metadata();
  } catch {
    throw new HttpError(400, "That file isn't a picture");
  }
  try {
    await img.clone().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toFile(path.join(dir, `${base}.webp`));
    await img.clone().resize(480, 480, { fit: 'cover' }).webp({ quality: 74 }).toFile(path.join(dir, `${base}.thumb.webp`));
  } catch {
    fs.rmSync(path.join(dir, `${base}.webp`), { force: true });
    throw new HttpError(400, "That picture couldn't be read");
  }
  return `${base}.webp`;
}

/** Private, loopback and other non-public addresses: never fetched, so a URL can't reach into the server's network. */
function isPublicAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19))
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPublicAddress(v.slice(7));
  return !(v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff'));
}

/** Downloads a picture from a public http(s) URL (following a few redirects), at most MAX_IMAGE_BYTES. */
export async function downloadImage(url: string): Promise<Buffer> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    let u: URL;
    try {
      u = new URL(current);
    } catch {
      throw new HttpError(400, 'The picture link is not a valid URL');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(400, 'The picture link must start with https://');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
    if (!addresses.length) throw new HttpError(400, `Couldn't find ${host}`);
    if (!addresses.every(isPublicAddress)) throw new HttpError(400, 'The picture link must be on the public internet');

    const res = await fetch(u, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      headers: { accept: 'image/*', 'user-agent': 'Mozilla/5.0 (compatible; family-recipes/1.0)' },
    }).catch(() => {
      throw new HttpError(400, "Couldn't download the picture");
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location')!, u).toString();
      continue;
    }
    if (!res.ok || !res.body) throw new HttpError(400, `Couldn't download the picture (HTTP ${res.status})`);
    if (Number(res.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) throw new HttpError(400, 'The picture is too large');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) throw new HttpError(400, 'The picture is too large');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new HttpError(400, 'The picture link redirects too often');
}

// ---------- routes ----------

export function registerRecipeRoutes(app: FastifyInstance, db: DB, hub: Hub, imagesDir: string, opts: { download?: typeof downloadImage } = {}) {
  const auth = { preHandler: requirePerson(db) };
  const download = opts.download ?? downloadImage;
  fs.mkdirSync(imagesDir, { recursive: true });
  const changed = (id: number) => hub.publish(personIds(db), { type: 'recipes.changed', id });
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };

  /** A picture from a link, for add/update: the recipe still saves when it fails, with a warning instead. */
  async function imageFromUrl(url: unknown, warnings: string[]): Promise<string | undefined> {
    if (url === undefined || url === null || url === '') return undefined;
    try {
      if (typeof url !== 'string') throw new HttpError(400, 'imageUrl must be text');
      return await storeImage(imagesDir, await download(url.trim()));
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      warnings.push(`Picture not saved: ${err.message}. The recipe was saved without it.`);
      return undefined;
    }
  }

  app.get<{ Querystring: { q?: string; tag?: string; addedBy?: string } }>('/api/recipes', auth, async (req) => ({
    recipes: listRecipes(db, {
      q: req.query.q,
      tag: req.query.tag,
      addedBy: req.query.addedBy ? Number(req.query.addedBy) : undefined,
    }),
  }));

  app.get<{ Params: { id: string } }>('/api/recipes/:id', auth, async (req, reply) => {
    const r = getRecipe(db, Number(req.params.id));
    return r ? { recipe: r } : reply.code(404).send({ error: 'Not found' });
  });

  /** Body: the recipe's fields, plus an optional imageUrl to download its picture from. */
  app.post<{ Body: any }>('/api/recipes', auth, async (req, reply) => {
    try {
      const f = cleanFields(req.body ?? {}, true) as Fields;
      const warnings = recipeWarnings(f.ingredients, f.steps);
      const image = await imageFromUrl((req.body as any)?.imageUrl, warnings);
      const t = now();
      const id = db.transaction(() => {
        const { lastInsertRowid } = db
          .prepare('INSERT INTO recipes (title, added_by, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run(f.title, req.user!.id, t, t);
        const id = Number(lastInsertRowid);
        writeRecipe(db, id, { ...f, image: image ?? null }, req.user!.id);
        return id;
      })();
      changed(id);
      return reply.code(201).send({ recipe: getRecipe(db, id), warnings });
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * Changes the fields given (ingredients and steps are replaced as whole lists); imageUrl downloads a new
   * picture, image: null removes it. The recipe as it was is kept in its history.
   */
  app.patch<{ Params: { id: string }; Body: any }>('/api/recipes/:id', auth, async (req, reply) => {
    const current = getRecipe(db, Number(req.params.id));
    if (!current) return reply.code(404).send({ error: 'Not found' });
    try {
      const b: any = req.body ?? {};
      const f = { ...current, ...cleanFields(b, false) };
      const warnings = b.ingredients !== undefined || b.steps !== undefined ? recipeWarnings(f.ingredients, f.steps) : [];
      const image = await imageFromUrl(b.imageUrl, warnings);
      if (image) f.image = image;
      else if (b.image === null) f.image = null;
      // Saving the editor without changing anything shouldn't fill the history with identical versions.
      const content = (r: typeof f) =>
        JSON.stringify([r.title, r.description, r.servings, r.prepMin, r.cookMin, r.tags, r.notes, r.ingredients, r.steps, r.image]);
      if (content(f) === content(current)) return { recipe: current, warnings };
      db.transaction(() => {
        saveVersion(db, current, req.user!.id);
        writeRecipe(db, current.id, f, req.user!.id);
      })();
      changed(current.id);
      return { recipe: getRecipe(db, current.id), warnings };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** A picture taken or chosen in the app (multipart, one file). */
  app.post<{ Params: { id: string } }>('/api/recipes/:id/image', auth, async (req, reply) => {
    const current = getRecipe(db, Number(req.params.id));
    if (!current) return reply.code(404).send({ error: 'Not found' });
    try {
      const file = await req.file({ limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } });
      if (!file) throw new HttpError(400, 'No file');
      const buf = await file.toBuffer().catch(() => {
        throw new HttpError(413, 'The picture is too large');
      });
      const image = await storeImage(imagesDir, buf);
      db.transaction(() => {
        saveVersion(db, current, req.user!.id);
        writeRecipe(db, current.id, { ...current, image }, req.user!.id);
      })();
      changed(current.id);
      return { recipe: getRecipe(db, current.id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // File names are random and never reused, so pictures can be cached for good (and offline).
  app.get<{ Params: { name: string } }>('/api/recipes/images/:name', auth, async (req, reply) => {
    const name = req.params.name;
    const abs = path.join(imagesDir, name);
    if (!IMAGE_NAME.test(name) || !fs.existsSync(abs)) return reply.code(404).send({ error: 'Not found' });
    reply
      .header('content-type', 'image/webp')
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=31536000, immutable');
    return reply.send(fs.createReadStream(abs));
  });

  app.get<{ Params: { id: string } }>('/api/recipes/:id/versions', auth, async (req, reply) => {
    const id = Number(req.params.id);
    if (!getRecipe(db, id)) return reply.code(404).send({ error: 'Not found' });
    const rows = db.prepare('SELECT * FROM recipe_versions WHERE recipe_id = ? ORDER BY id DESC').all(id) as any[];
    return {
      versions: rows.map((v): RecipeVersionDTO => ({ id: v.id, replacedAt: v.replaced_at, replacedBy: v.replaced_by, recipe: JSON.parse(v.payload) })),
    };
  });

  /** Brings back an earlier version (the current one goes into the history, so this can be undone too). */
  app.post<{ Params: { id: string; versionId: string } }>('/api/recipes/:id/versions/:versionId/restore', auth, async (req, reply) => {
    const current = getRecipe(db, Number(req.params.id));
    const v = db.prepare('SELECT payload FROM recipe_versions WHERE id = ? AND recipe_id = ?').get(Number(req.params.versionId), current?.id ?? -1) as
      | { payload: string }
      | undefined;
    if (!current || !v) return reply.code(404).send({ error: 'Not found' });
    const old: RecipeDTO = JSON.parse(v.payload);
    db.transaction(() => {
      saveVersion(db, current, req.user!.id);
      writeRecipe(db, current.id, old, req.user!.id);
    })();
    changed(current.id);
    return { recipe: getRecipe(db, current.id) };
  });

  /**
   * Puts ingredients on the family shopping list, with amounts for `servings`. `keys` picks which ones; by
   * default every ingredient that has an amount and scales (so not "salt, to taste" or "a 24 cm tin").
   */
  app.post<{ Params: { id: string }; Body: { servings?: number; keys?: string[] } }>('/api/recipes/:id/shopping', auth, async (req, reply) => {
    const r = getRecipe(db, Number(req.params.id));
    if (!r) return reply.code(404).send({ error: 'Not found' });
    try {
      const servings = req.body?.servings === undefined ? r.servings : servingsOf(req.body.servings);
      const keys = req.body?.keys;
      if (keys !== undefined && !(Array.isArray(keys) && keys.every((k) => typeof k === 'string'))) throw new HttpError(400, 'keys must be a list of ingredient keys');
      const chosen = keys ? r.ingredients.filter((i) => keys.includes(i.key)) : r.ingredients.filter((i) => i.amount !== null && i.scalable);
      const ratio = servings / r.servings;
      const added: { text: string; quantity: string; alreadyOnList: boolean }[] = [];
      let any = false;
      db.transaction(() => {
        for (const i of chosen) {
          const quantity = (amountText(i.amount, i.unit, ratio, i.scalable) ?? '').slice(0, 30);
          const res = addShoppingItem(db, req.user!.id, { text: i.name, quantity });
          any ||= res.changed;
          added.push({ text: res.item.text, quantity: res.item.quantity, alreadyOnList: res.existing });
        }
      })();
      if (any) hub.publish(personIds(db), { type: 'shopping.changed' });
      return { added };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** People only, in the app: an AI assistant can't delete recipes. Its pictures stay (older versions use them). */
  app.delete<{ Params: { id: string } }>('/api/recipes/:id', auth, async (req, reply) => {
    if (req.authMethod !== 'cookie') return reply.code(403).send({ error: 'Recipes can only be deleted in the app' });
    const id = Number(req.params.id);
    if (!getRecipe(db, id)) return reply.code(404).send({ error: 'Not found' });
    db.prepare('DELETE FROM recipes WHERE id = ?').run(id);
    changed(id);
    return { ok: true };
  });
}
