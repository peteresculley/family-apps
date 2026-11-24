export { back, navigate, usePath } from '../../shared/router';

export function activeConversationId(path: string): number | null {
  const m = path.match(/^\/c\/(\d+)/);
  return m ? Number(m[1]) : null;
}
