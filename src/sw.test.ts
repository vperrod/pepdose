import { describe, it, expect } from 'vitest';
import swSource from '../public/sw.js?raw';

/** Runs sw.js with the network down and one cached shell, then fetches `url`. */
function offlineFetch(url: string, mode: string): Promise<unknown> {
  const handlers: Record<string, (e: unknown) => void> = {};
  const self = {
    location: { origin: 'https://app.test' },
    addEventListener: (type: string, fn: (e: unknown) => void) => { handlers[type] = fn; },
  };
  const caches = {
    match: async (req: unknown) => (typeof req === 'string' ? 'shell' : undefined),
  };
  const offline = async () => { throw new TypeError('offline'); };
  new Function('self', 'caches', 'fetch', swSource)(self, caches, offline);

  let answer: Promise<unknown> = Promise.resolve(undefined);
  handlers.fetch({
    request: { method: 'GET', url, mode },
    respondWith: (p: Promise<unknown>) => { answer = p; },
  });
  return answer;
}

describe('service worker offline fallback', () => {
  it('serves the app shell for a navigation', async () => {
    expect(await offlineFetch('https://app.test/pepdose/calendar', 'navigate')).toBe('shell');
  });

  it('answers an uncached script with a network error, not the shell', async () => {
    const answer = await offlineFetch('https://app.test/pepdose/assets/Calendar-abc.js', 'cors');
    expect((answer as Response).type).toBe('error');
  });
});
