import { createResilientFetch, networkErrorCode } from './resilient-fetch';

function networkError(code: string): TypeError {
  const error = new TypeError('fetch failed');
  (error as TypeError & { cause: unknown }).cause = Object.assign(
    new Error(code),
    { code },
  );
  return error;
}

const noSleep = () => Promise.resolve();

describe('createResilientFetch', () => {
  it('retries a request that never connected, even a POST', async () => {
    let calls = 0;
    const base = (() => {
      calls += 1;
      return calls < 3
        ? Promise.reject(networkError('UND_ERR_CONNECT_TIMEOUT'))
        : Promise.resolve(new Response('ok'));
    }) as unknown as typeof fetch;
    const resilient = createResilientFetch(base, { sleep: noSleep });
    const response = await resilient('https://x.supabase.co/rest/v1/garments', {
      method: 'POST',
      body: '{}',
    });
    expect(await response.text()).toBe('ok');
    expect(calls).toBe(3);
  });

  it('does not retry a POST whose connection dropped mid-way', async () => {
    let calls = 0;
    const base = (() => {
      calls += 1;
      return Promise.reject(networkError('ECONNRESET'));
    }) as unknown as typeof fetch;
    const resilient = createResilientFetch(base, { sleep: noSleep });
    await expect(
      resilient('https://x.supabase.co/rest/v1/garments', {
        method: 'POST',
        body: '{}',
      }),
    ).rejects.toThrow('fetch failed');
    expect(calls).toBe(1);
  });

  it('retries a dropped GET, then gives up and says why', async () => {
    let calls = 0;
    const messages: string[] = [];
    const base = (() => {
      calls += 1;
      return Promise.reject(networkError('ECONNRESET'));
    }) as unknown as typeof fetch;
    const resilient = createResilientFetch(base, {
      sleep: noSleep,
      attempts: 3,
      onGiveUp: (message) => messages.push(message),
    });
    await expect(
      resilient('https://x.supabase.co/rest/v1/garments'),
    ).rejects.toThrow('fetch failed');
    expect(calls).toBe(3);
    expect(messages[0]).toContain('ECONNRESET');
    expect(messages[0]).toContain('x.supabase.co');
  });

  it('reads the code from a Happy Eyeballs AggregateError', () => {
    const error = new TypeError('fetch failed');
    (error as TypeError & { cause: unknown }).cause = new AggregateError(
      [Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })],
      'all addresses failed',
    );
    expect(networkErrorCode(error)).toBe('ETIMEDOUT');
  });
});
