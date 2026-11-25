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
  createdAt: number;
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
  deleteItem: (id: number) => request('DELETE', `/api/todo/items/${id}`),
  clearDone: (listId: number) => request('POST', `/api/todo/lists/${listId}/clear-done`),
};
