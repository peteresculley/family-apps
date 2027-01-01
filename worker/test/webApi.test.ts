// The API client of the web apps (web/shared/api.ts): an answer that was cut off must never look like an empty one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../web/shared/track', () => ({ trackOffline: vi.fn() }));
import { ApiError, request } from '../../web/shared/api';

const whole = () => new Response('{"items":[1]}');
const cutOff = () => new Response('{"items":[');
const answers = vi.fn<() => Response>();

beforeEach(() => vi.stubGlobal('fetch', async () => answers()));
afterEach(() => {
  answers.mockReset();
  vi.unstubAllGlobals();
});

describe('answers cut off halfway', () => {
  it('asks again once when only looking', async () => {
    answers.mockReturnValueOnce(cutOff()).mockReturnValueOnce(whole());
    expect(await request('GET', '/api/x')).toEqual({ items: [1] });
    answers.mockReset().mockImplementation(cutOff);
    await expect(request('GET', '/api/x')).rejects.toThrow('Try again in a moment');
    expect(answers).toHaveBeenCalledTimes(2);
  });

  it('never sends a change twice', async () => {
    answers.mockImplementation(cutOff);
    await expect(request('POST', '/api/x', {})).rejects.toThrow('Check if it was saved');
    expect(answers).toHaveBeenCalledTimes(1);
  });

  it('still says what the server refused', async () => {
    answers.mockReturnValueOnce(new Response('{"error":"No"}', { status: 400 })).mockReturnValueOnce(new Response('{"err', { status: 401 }));
    await expect(request('GET', '/api/x')).rejects.toMatchObject({ status: 400, message: 'No' });
    const e = await request('GET', '/api/x').catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(401);
    expect(answers).toHaveBeenCalledTimes(2);
  });
});
