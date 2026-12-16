import { ACCESS_401, ApiError, authApi, request } from '../../shared/api';
import { decode, shrink } from '../../shared/pictures';
import type { Ingredient, Step } from '../../../server/src/recipeText';

export type { Ingredient, Step };

export interface Recipe {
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
  /** File name of the picture (see imageUrl); null when there is none. */
  image: string | null;
  addedBy: number | null;
  updatedBy: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RecipeVersion {
  id: number;
  replacedAt: number;
  replacedBy: number | null;
  recipe: Recipe;
}

/** What the edit page sends: the recipe's own fields. */
export type RecipeFields = Pick<Recipe, 'title' | 'description' | 'servings' | 'prepMin' | 'cookMin' | 'tags' | 'notes' | 'ingredients' | 'steps'>;

export const imageUrl = (name: string, thumb = false) =>
  `/api/recipes/images/${thumb ? name.replace(/\.webp$/, '.thumb.webp') : name}`;

async function upload(id: number, file: File) {
  const form = new FormData();
  const picture = await decode(file);
  form.append('file', (picture && (await shrink(picture, 1600, 'inside'))) ?? file);
  const thumb = picture && (await shrink(picture, 480, 'cover'));
  if (thumb) form.append('thumb', thumb);
  picture?.close();
  const res = await fetch(`/api/recipes/${id}/image`, { method: 'POST', body: form, credentials: 'same-origin', headers: ACCESS_401 });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data as { recipe: Recipe };
}

export const api = {
  ...authApi,
  recipes: () => request<{ recipes: Recipe[] }>('GET', '/api/recipes'),
  create: (fields: RecipeFields) => request<{ recipe: Recipe; warnings: string[] }>('POST', '/api/recipes', fields),
  update: (id: number, patch: Partial<RecipeFields> & { image?: null }) =>
    request<{ recipe: Recipe; warnings: string[] }>('PATCH', `/api/recipes/${id}`, patch),
  uploadImage: upload,
  versions: (id: number) => request<{ versions: RecipeVersion[] }>('GET', `/api/recipes/${id}/versions`),
  restore: (id: number, versionId: number) => request<{ recipe: Recipe }>('POST', `/api/recipes/${id}/versions/${versionId}/restore`),
  shop: (id: number, servings: number, keys: string[]) =>
    request<{ added: { text: string; quantity: string; alreadyOnList: boolean }[] }>('POST', `/api/recipes/${id}/shopping`, { servings, keys }),
  remove: (id: number) => request('DELETE', `/api/recipes/${id}`),
};
