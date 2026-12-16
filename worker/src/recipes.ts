import crypto from 'node:crypto';
import net from 'node:net';
import { requirePerson } from './auth.js';
import type { DB } from './db.js';
import { imageType, sendFile } from './files.js';
import { notFound, readBody, readForm, type App, type Services } from './http.js';
import { amountText, recipeWarnings, slugify, type Ingredient, type Step } from '../../server/src/recipeText.js';
import { addShoppingItem } from './shopping.js';
import { HttpError, now, personIds } from './store.js';

// EatWell: the family's recipes (web/recipes, at /r/), shared by every person. Recipes mostly arrive from an AI
// assistant through the MCP tools. Every change first saves the recipe as it was into recipe_versions, so nothing
// is ever overwritten for good. Deleting is only possible from the app itself, never from an assistant.
//
// Pictures are stored here (recipes/ in the bucket), never linked: an assistant's image links expire. The app makes the
// picture and a small one for lists in the browser (both WebP); a picture given as a URL is downloaded straight away and
// kept as it is, whatever its type (the name still ends in .webp, the content type is the real one).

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
    where.push('instr(search, ?) > 0'); // not LIKE: Cloudflare allows its patterns only 50 bytes
    params.push(w);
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

/**
 * Keeps a picture, and a small one for lists if there is one. Returns the file name, which always ends in .webp; what it
 * really is, is kept with the file.
 */
async function storeImage(files: R2Bucket, picture: Uint8Array, thumb: Uint8Array | null = null): Promise<string> {
  const contentType = imageType(picture);
  if (!contentType) throw new HttpError(400, "That file isn't a picture");
  const base = crypto.randomBytes(12).toString('hex');
  const thumbType = thumb && imageType(thumb);
  if (thumbType) await files.put(`recipes/${base}.thumb.webp`, thumb, { httpMetadata: { contentType: thumbType } });
  await files.put(`recipes/${base}.webp`, picture, { httpMetadata: { contentType } });
  return `${base}.webp`;
}

/**
 * Private, loopback and other non-public addresses: never fetched. (Workers run on Cloudflare's network and have no
 * private one to reach; names aren't looked up here, only addresses written in the link.)
 */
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
export async function downloadImage(url: string): Promise<Uint8Array> {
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
    if (host === 'localhost' || host.endsWith('.localhost') || (net.isIP(host) && !isPublicAddress(host)))
      throw new HttpError(400, 'The picture link must be on the public internet');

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
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) throw new HttpError(400, 'The picture is too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new HttpError(400, 'The picture link redirects too often');
}

// ---------- routes ----------

export function registerRecipeRoutes(app: App, s: Services) {
  const { db, hub, files } = s;
  const auth = requirePerson(s);
  const changed = (id: number) => hub.publish(personIds(db), { type: 'recipes.changed', id });

  /** A picture from a link, for add/update: the recipe still saves when it fails, with a warning instead. */
  async function imageFromUrl(url: unknown, warnings: string[]): Promise<string | undefined> {
    if (url === undefined || url === null || url === '') return undefined;
    try {
      if (typeof url !== 'string') throw new HttpError(400, 'imageUrl must be text');
      return await storeImage(files, await downloadImage(url.trim()));
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      warnings.push(`Picture not saved: ${err.message}. The recipe was saved without it.`);
      return undefined;
    }
  }

  app.get('/api/recipes', auth, (c) => c.json({
    recipes: listRecipes(db, {
      q: c.req.query('q'),
      tag: c.req.query('tag'),
      addedBy: c.req.query('addedBy') ? Number(c.req.query('addedBy')) : undefined,
    }),
  }));

  app.get('/api/recipes/:id', auth, (c) => {
    const r = getRecipe(db, Number(c.req.param('id')));
    return r ? c.json({ recipe: r }) : notFound(c);
  });

  /** Body: the recipe's fields, plus an optional imageUrl to download its picture from. */
  app.post('/api/recipes', auth, async (c) => {
    const body = await readBody<any>(c);
    const f = cleanFields(body, true) as Fields;
    const warnings = recipeWarnings(f.ingredients, f.steps);
    const image = await imageFromUrl(body.imageUrl, warnings);
    const t = now();
    const id = db.transaction(() => {
      const { lastInsertRowid } = db
        .prepare('INSERT INTO recipes (title, added_by, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run(f.title, c.var.user.id, t, t);
      const id = Number(lastInsertRowid);
      writeRecipe(db, id, { ...f, image: image ?? null }, c.var.user.id);
      return id;
    })();
    changed(id);
    return c.json({ recipe: getRecipe(db, id), warnings }, 201);
  });

  /**
   * Changes the fields given (ingredients and steps are replaced as whole lists); imageUrl downloads a new
   * picture, image: null removes it. The recipe as it was is kept in its history.
   */
  app.patch('/api/recipes/:id', auth, async (c) => {
    const body = await readBody<any>(c);
    const current = getRecipe(db, Number(c.req.param('id')));
    if (!current) return notFound(c);
    const b: any = body;
    const f = { ...current, ...cleanFields(b, false) };
    const warnings = b.ingredients !== undefined || b.steps !== undefined ? recipeWarnings(f.ingredients, f.steps) : [];
    const image = await imageFromUrl(b.imageUrl, warnings);
    if (image) f.image = image;
    else if (b.image === null) f.image = null;
    // Saving the editor without changing anything shouldn't fill the history with identical versions.
    const content = (r: typeof f) =>
      JSON.stringify([r.title, r.description, r.servings, r.prepMin, r.cookMin, r.tags, r.notes, r.ingredients, r.steps, r.image]);
    if (content(f) === content(current)) return c.json({ recipe: current, warnings });
    db.transaction(() => {
      saveVersion(db, current, c.var.user.id);
      writeRecipe(db, current.id, f, c.var.user.id);
    })();
    changed(current.id);
    return c.json({ recipe: getRecipe(db, current.id), warnings });
  });

  /** A picture taken or chosen in the app (multipart: file, and thumb, a small one of it). */
  app.post('/api/recipes/:id/image', auth, async (c) => {
    const id = Number(c.req.param('id'));
    if (!getRecipe(db, id)) return notFound(c);
    const form = await readForm(c, MAX_IMAGE_BYTES, 'The picture is too large');
    const bytes = async (v: File | string | null) => (v && typeof v !== 'string' ? new Uint8Array(await v.arrayBuffer()) : null);
    const picture = await bytes(form.get('file'));
    if (!picture) throw new HttpError(400, 'No file');
    if (picture.length > MAX_IMAGE_BYTES) throw new HttpError(413, 'The picture is too large');
    const image = await storeImage(files, picture, await bytes(form.get('thumb')));
    // As it is now: it may have been changed while the picture was on its way.
    const current = getRecipe(db, id);
    if (!current) return notFound(c);
    db.transaction(() => {
      saveVersion(db, current, c.var.user.id);
      writeRecipe(db, current.id, { ...current, image }, c.var.user.id);
    })();
    changed(current.id);
    return c.json({ recipe: getRecipe(db, current.id) });
  });

  // File names are random and never reused, so pictures can be cached for good (and offline).
  app.get('/api/recipes/images/:name', auth, async (c) => {
    const name = c.req.param('name');
    if (!IMAGE_NAME.test(name)) return notFound(c);
    // Pictures downloaded from a link have no small one.
    let key = `recipes/${name}`;
    let file = await files.head(key);
    if (!file && name.endsWith('.thumb.webp')) file = await files.head((key = key.replace('.thumb.webp', '.webp')));
    if (!file) return notFound(c);
    return sendFile(c, files, key, {
      'content-type': file.httpMetadata?.contentType ?? 'image/webp',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'private, max-age=31536000, immutable',
    });
  });

  app.get('/api/recipes/:id/versions', auth, (c) => {
    const id = Number(c.req.param('id'));
    if (!getRecipe(db, id)) return notFound(c);
    const rows = db.prepare('SELECT * FROM recipe_versions WHERE recipe_id = ? ORDER BY id DESC').all(id) as any[];
    return c.json({
      versions: rows.map((v): RecipeVersionDTO => ({ id: v.id, replacedAt: v.replaced_at, replacedBy: v.replaced_by, recipe: JSON.parse(v.payload) })),
    });
  });

  /** Brings back an earlier version (the current one goes into the history, so this can be undone too). */
  app.post('/api/recipes/:id/versions/:versionId/restore', auth, (c) => {
    const current = getRecipe(db, Number(c.req.param('id')));
    const v = db.prepare('SELECT payload FROM recipe_versions WHERE id = ? AND recipe_id = ?').get(Number(c.req.param('versionId')), current?.id ?? -1) as
      | { payload: string }
      | undefined;
    if (!current || !v) return notFound(c);
    const old: RecipeDTO = JSON.parse(v.payload);
    db.transaction(() => {
      saveVersion(db, current, c.var.user.id);
      writeRecipe(db, current.id, old, c.var.user.id);
    })();
    changed(current.id);
    return c.json({ recipe: getRecipe(db, current.id) });
  });

  /**
   * Puts ingredients on the family shopping list, with amounts for `servings`. `keys` picks which ones; by
   * default every ingredient that has an amount and scales (so not "salt, to taste" or "a 24 cm tin").
   */
  app.post('/api/recipes/:id/shopping', auth, async (c) => {
    const body = await readBody<{ servings?: number; keys?: string[] }>(c);
    const r = getRecipe(db, Number(c.req.param('id')));
    if (!r) return notFound(c);
    const servings = body.servings === undefined ? r.servings : servingsOf(body.servings);
    const keys = body.keys;
    if (keys !== undefined && !(Array.isArray(keys) && keys.every((k) => typeof k === 'string'))) throw new HttpError(400, 'keys must be a list of ingredient keys');
    const chosen = keys ? r.ingredients.filter((i) => keys.includes(i.key)) : r.ingredients.filter((i) => i.amount !== null && i.scalable);
    const ratio = servings / r.servings;
    const added: { text: string; quantity: string; alreadyOnList: boolean }[] = [];
    let any = false;
    db.transaction(() => {
      for (const i of chosen) {
        const quantity = (amountText(i.amount, i.unit, ratio, i.scalable) ?? '').slice(0, 30);
        const res = addShoppingItem(db, c.var.user.id, { text: i.name, quantity });
        any ||= res.changed;
        added.push({ text: res.item.text, quantity: res.item.quantity, alreadyOnList: res.existing });
      }
    })();
    if (any) hub.publish(personIds(db), { type: 'shopping.changed' });
    return c.json({ added });
  });

  /** People only, in the app: an AI assistant can't delete recipes. Its pictures stay (older versions use them). */
  app.delete('/api/recipes/:id', auth, (c) => {
    if (c.var.authMethod !== 'cookie') return c.json({ error: 'Recipes can only be deleted in the app' }, 403);
    const id = Number(c.req.param('id'));
    if (!getRecipe(db, id)) return notFound(c);
    db.prepare('DELETE FROM recipes WHERE id = ?').run(id);
    changed(id);
    return c.json({ ok: true });
  });
}
