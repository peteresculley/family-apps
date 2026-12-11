import { authApi, request } from '../../shared/api';

export type RunStatus = 'running' | 'ok' | 'failed' | 'timeout' | 'lost';

export interface Run {
  id: number;
  buttonId: number | null;
  status: RunStatus;
  exitCode: number | null;
  /** The last lines the script printed; null for someone else's press on a shared button. */
  output: string | null;
  pressedBy: number | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface Button {
  id: number;
  machineId: number;
  machineName: string;
  ownerId: number;
  ownerName: string;
  mine: boolean;
  script: string;
  label: string;
  icon: string;
  color: string;
  shared: boolean;
  confirm: boolean;
  position: number;
  online: boolean;
  scriptFound: boolean;
  lastRun: Run | null;
  createdAt: number;
}

export interface Machine {
  id: number;
  name: string;
  online: boolean;
  lastSeenAt: number | null;
  scripts: string[];
  createdAt: number;
}

export type ButtonFields = Pick<Button, 'machineId' | 'script' | 'label' | 'icon' | 'color' | 'shared' | 'confirm'>;

export const api = {
  ...authApi,
  all: () => request<{ buttons: Button[]; machines: Machine[] }>('GET', '/api/buttons'),
  add: (f: ButtonFields) => request<{ button: Button }>('POST', '/api/buttons', f),
  update: (id: number, f: Partial<ButtonFields>) => request<{ button: Button }>('PATCH', `/api/buttons/${id}`, f),
  remove: (id: number) => request('DELETE', `/api/buttons/${id}`),
  move: (id: number, afterId: number | null) => request<{ button: Button }>('POST', `/api/buttons/${id}/move`, { afterId }),
  run: (id: number) => request<{ run: Run }>('POST', `/api/buttons/${id}/run`),
  runs: (id: number) => request<{ runs: Run[] }>('GET', `/api/buttons/${id}/runs`),
  addMachine: (name: string) => request<{ machine: Machine; token: string }>('POST', '/api/buttons/machines', { name }),
  renameMachine: (id: number, name: string) => request<{ machine: Machine }>('PATCH', `/api/buttons/machines/${id}`, { name }),
  newToken: (id: number) => request<{ machine: Machine; token: string }>('POST', `/api/buttons/machines/${id}/token`),
  removeMachine: (id: number) => request('DELETE', `/api/buttons/machines/${id}`),
};
