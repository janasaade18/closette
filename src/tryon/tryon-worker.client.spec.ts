import type { ConfigService } from '@nestjs/config';
import { TryOnWorkerClient, TryOnWorkerError } from './tryon-worker.client';

function makeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: <T>(key: string) => values[key] as T,
  } as unknown as ConfigService;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

describe('TryOnWorkerClient', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('picks main when main is online and loaded', async () => {
    global.fetch = jest.fn((url: string | URL | Request) => {
      const target = requestUrl(url);
      if (target.startsWith('http://main:8095/health')) {
        return Promise.resolve(
          jsonResponse({ engine: 'catvton', version: 'v1', loaded: true }),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${target}`));
    }) as typeof fetch;

    const client = new TryOnWorkerClient(
      makeConfig({
        TRYON_WORKER_URL: 'http://main:8095',
        TRYON_BACKUP_URL: 'http://backup:8096',
      }),
    );

    await expect(client.selectWorker()).resolves.toEqual({
      role: 'main',
      engine: 'catvton',
      version: 'v1',
    });
  });

  it('uses a worker whose GPU is asleep, because a look is what wakes it', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(
        jsonResponse({
          ok: true,
          engine: 'catvton',
          version: 'v1',
          device: 'L4',
          asleep: true,
        }),
      ),
    ) as unknown as typeof fetch;
    const client = new TryOnWorkerClient(
      makeConfig({ TRYON_WORKER_URL: 'https://closette.modal.run' }),
    );

    await expect(client.selectWorker()).resolves.toEqual({
      role: 'main',
      engine: 'catvton',
      version: 'v1',
    });
  });

  it('falls back to backup when main is offline or its model is not loaded', async () => {
    let mainState: 'offline' | 'unloaded' | 'ready' = 'offline';

    global.fetch = jest.fn((url: string | URL | Request) => {
      const target = requestUrl(url);
      if (target.startsWith('http://main:8095/health')) {
        if (mainState === 'offline') {
          return Promise.reject(new Error('ECONNREFUSED'));
        }
        if (mainState === 'unloaded') {
          return Promise.resolve(
            jsonResponse({
              engine: 'catvton',
              version: 'v1',
              loaded: false,
            }),
          );
        }
        return Promise.resolve(
          jsonResponse({ engine: 'catvton', version: 'v1', loaded: true }),
        );
      }
      if (target.startsWith('http://backup:8096/health')) {
        return Promise.resolve(
          jsonResponse({ engine: 'space', version: 'space-1' }),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${target}`));
    }) as typeof fetch;

    const client = new TryOnWorkerClient(
      makeConfig({
        TRYON_WORKER_URL: 'http://main:8095',
        TRYON_BACKUP_URL: 'http://backup:8096',
      }),
    );

    // Offline -> backup
    await expect(client.selectWorker()).resolves.toEqual({
      role: 'backup',
      engine: 'space',
      version: 'space-1',
    });

    // Online but model not loaded -> backup
    mainState = 'unloaded';
    await expect(client.selectWorker()).resolves.toEqual({
      role: 'backup',
      engine: 'space',
      version: 'space-1',
    });

    // Back online & loaded -> main immediately, no restart
    mainState = 'ready';
    await expect(client.selectWorker()).resolves.toEqual({
      role: 'main',
      engine: 'catvton',
      version: 'v1',
    });
  });

  it('returns null when both workers are offline', async () => {
    global.fetch = jest.fn(() =>
      Promise.reject(new Error('ECONNREFUSED')),
    ) as typeof fetch;

    const client = new TryOnWorkerClient(
      makeConfig({
        TRYON_WORKER_URL: 'http://main:8095',
        TRYON_BACKUP_URL: 'http://backup:8096',
      }),
    );

    await expect(client.selectWorker()).resolves.toBeNull();
  });

  it('reports backup as not configured when TRYON_BACKUP_URL is unset', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(
        jsonResponse({ engine: 'catvton', version: 'v1', loaded: true }),
      ),
    ) as typeof fetch;

    const client = new TryOnWorkerClient(
      makeConfig({ TRYON_WORKER_URL: 'http://main:8095' }),
    );

    const all = await client.healthAll();
    expect(all.main).toMatchObject({
      configured: true,
      online: true,
      engine: 'catvton',
      modelLoaded: true,
    });
    expect(all.backup).toEqual({
      configured: false,
      online: false,
      engine: null,
      modelLoaded: null,
      version: null,
    });
  });

  it('sends each worker its own API key and classifies retriable errors', async () => {
    const seenHeaders: Record<string, string | null> = {};
    global.fetch = jest.fn(
      (url: string | URL | Request, init?: RequestInit) => {
        const target = requestUrl(url);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenHeaders[target] = headers['X-Tryon-Key'] ?? null;
        if (target.startsWith('http://backup:8096')) {
          return Promise.resolve(jsonResponse({ detail: 'bad image' }, 422));
        }
        return Promise.resolve(
          new Response(Buffer.from([1, 2, 3]), { status: 200 }),
        );
      },
    ) as typeof fetch;

    const client = new TryOnWorkerClient(
      makeConfig({
        TRYON_WORKER_URL: 'http://main:8095',
        TRYON_WORKER_KEY: 'main-secret',
        TRYON_BACKUP_URL: 'http://backup:8096',
        TRYON_BACKUP_KEY: 'backup-secret',
      }),
    );

    const out = await client.step(
      Buffer.from('p'),
      Buffer.from('g'),
      'upper',
      'main',
    );
    expect(out).toEqual(Buffer.from([1, 2, 3]));
    expect(seenHeaders['http://main:8095/v1/tryon/step']).toBe('main-secret');

    await expect(
      client.step(Buffer.from('p'), Buffer.from('g'), 'upper', 'backup'),
    ).rejects.toMatchObject({
      retriable: false,
    } satisfies Partial<TryOnWorkerError>);
    expect(seenHeaders['http://backup:8096/v1/tryon/step']).toBe(
      'backup-secret',
    );
  });
});
