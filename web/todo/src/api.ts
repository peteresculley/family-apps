import { authApi, request } from '../../shared/api';

export interface TodoList {
  id: number;
  title: string;
  /** Shared with everyone; otherwise personal. */
  shared: boolean;
  openCount: number;
  doneCount: number;
  createdAt: number;
}

export interface TodoItem {
  id: number;
  listId: number;
  text: string;
  done: boolean;
  doneAt: number | null;
  createdBy: number | null;
  /** The person the item is assigned to, if any. */
  assignedTo: number | null;
  /** Sort key for open items (lowest first). */
  position: number;
  createdAt: number;
}

export interface ShoppingItem {
  id: number;
  text: string;
  labels: string[];
  /** Free text, e.g. "2" or "500 g"; '' when not given. */
  quantity: string;
  bought: boolean;
  boughtAt: number | null;
  /** Sort key for items still to buy (lowest first). */
  position: number;
  createdBy: number | null;
  createdAt: number;
}

/** A name from the buying history, with its latest spelling and labels. */
export interface ShoppingPast {
  text: string;
  labels: string[];
  count: number;
  lastAddedAt: number;
}

export const api = {
  ...authApi,
  lists: () => request<{ lists: TodoList[] }>('GET', '/api/todo/lists'),
  createList: (title: string, shared: boolean) => request<{ list: TodoList }>('POST', '/api/todo/lists', { title, shared }),
  updateList: (id: number, patch: { title?: string; shared?: boolean }) =>
    request<{ list: TodoList }>('PATCH', `/api/todo/lists/${id}`, patch),
  deleteList: (id: number) => request('DELETE', `/api/todo/lists/${id}`),
  items: (listId: number) => request<{ items: TodoItem[] }>('GET', `/api/todo/lists/${listId}/items`),
  addItem: (listId: number, text: string) => request<{ item: TodoItem }>('POST', `/api/todo/lists/${listId}/items`, { text }),
  updateItem: (id: number, patch: { text?: string; done?: boolean; assignedTo?: number | null }) =>
    request<{ item: TodoItem }>('PATCH', `/api/todo/items/${id}`, patch),
  moveItem: (id: number, afterId: number | null) => request<{ item: TodoItem }>('POST', `/api/todo/items/${id}/move`, { afterId }),
  deleteItem: (id: number) => request('DELETE', `/api/todo/items/${id}`),
  clearDone: (listId: number) => request('POST', `/api/todo/lists/${listId}/clear-done`),

  shopping: () => request<{ items: ShoppingItem[] }>('GET', '/api/shopping/items'),
  shoppingHistory: () => request<{ items: ShoppingPast[] }>('GET', '/api/shopping/history'),
  addShopping: (text: string, quantity: string) =>
    request<{ item: ShoppingItem; existing?: boolean; matched?: boolean }>('POST', '/api/shopping/items', { text, quantity }),
  updateShopping: (id: number, patch: { text?: string; labels?: string[]; quantity?: string; bought?: boolean }) =>
    request<{ item: ShoppingItem }>('PATCH', `/api/shopping/items/${id}`, patch),
  moveShopping: (id: number, afterId: number | null) =>
    request<{ item: ShoppingItem }>('POST', `/api/shopping/items/${id}/move`, { afterId }),
  deleteShopping: (id: number) => request('DELETE', `/api/shopping/items/${id}`),
  clearBought: () => request('POST', '/api/shopping/clear-bought'),
  forgetShopping: (text: string) => request('POST', '/api/shopping/history/forget', { text }),
};
