import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ClothType } from './tryon-plan';

export class TryOnWorkerError extends Error {
  constructor(
    message: string,
    readonly retriable = true,
  ) {
    super(message);
  }
}

export type WorkerRole = 'main' | 'backup';

export type WorkerInfo = {
  role: WorkerRole;
  engine: string;
  version: string;
};

export type WorkerHealth = {
  configured: boolean;
  online: boolean;
  engine: string | null;
  modelLoaded: boolean | null;
  version: string | null;
};

type WorkerEndpoint = {
  role: WorkerRole;
  baseUrl: string;
  apiKey: string;
};

/** One garment, including waiting in line for a shared GPU. */
const DEFAULT_STEP_TIMEOUT_MS = 420_000;

/** On Modal even the small server that answers /health sleeps when unused. */
const HEALTH_TIMEOUT_MS = 20_000;

export function isWorkerReady(health: WorkerHealth): boolean {
  return health.configured && health.online && health.modelLoaded !== false;
}

/** HTTP client for the Python try-on workers (main GPU + optional backup). */
@Injectable()
export class TryOnWorkerClient {
  private readonly logger = new Logger(TryOnWorkerClient.name);
  private readonly main: WorkerEndpoint;
  private readonly backup: WorkerEndpoint | null;
  private readonly timeoutMs: number;
  private readonly steps: number;

  constructor(config: ConfigService) {
    const mainUrl = (
      config.get<string>('TRYON_WORKER_URL') ?? 'http://127.0.0.1:8095'
    )
      .trim()
      .replace(/\/$/, '');
    this.main = {
      role: 'main',
      baseUrl: mainUrl,
      apiKey: config.get<string>('TRYON_WORKER_KEY')?.trim() ?? '',
    };

    const backupUrl = (config.get<string>('TRYON_BACKUP_URL') ?? '')
      .trim()
      .replace(/\/$/, '');
    this.backup = backupUrl
      ? {
          role: 'backup',
          baseUrl: backupUrl,
          apiKey: config.get<string>('TRYON_BACKUP_KEY')?.trim() ?? '',
        }
      : null;

    this.timeoutMs = Number(
      config.get<string>('TRYON_WORKER_TIMEOUT_MS') ?? DEFAULT_STEP_TIMEOUT_MS,
    );
    this.steps = Number(config.get<string>('TRYON_STEPS') ?? 50);
  }

  hasBackup(): boolean {
    return this.backup !== null;
  }

  private endpoint(role: WorkerRole): WorkerEndpoint | null {
    return role === 'main' ? this.main : this.backup;
  }

  private headers(endpoint: WorkerEndpoint): Record<string, string> {
    return endpoint.apiKey ? { 'X-Tryon-Key': endpoint.apiKey } : {};
  }

  /** Engine + model version for a specific worker, throwing if unreachable. */
  async info(role: WorkerRole = 'main'): Promise<WorkerInfo> {
    const target = this.endpoint(role);
    if (!target) {
      throw new TryOnWorkerError(
        'The backup try-on server is not configured.',
        false,
      );
    }
    let response: Response;
    try {
      response = await fetch(`${target.baseUrl}/health`, {
        headers: this.headers(target),
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn(`Try-on ${role} worker unreachable: ${String(error)}`);
      throw new TryOnWorkerError(
        'The try-on server is offline right now. Try again in a few minutes.',
        true,
      );
    }
    if (!response.ok) {
      throw new TryOnWorkerError(
        `The try-on server answered ${response.status}.`,
        response.status >= 500,
      );
    }
    const body = (await response.json()) as Partial<WorkerInfo>;
    return {
      role,
      engine: body.engine ?? 'unknown',
      version: body.version ?? 'unknown',
    };
  }

  /** Non-throwing health probe for one worker. */
  async health(role: WorkerRole = 'main'): Promise<WorkerHealth> {
    const target = this.endpoint(role);
    if (!target) {
      return {
        configured: false,
        online: false,
        engine: null,
        modelLoaded: null,
        version: null,
      };
    }
    try {
      const response = await fetch(`${target.baseUrl}/health`, {
        headers: this.headers(target),
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (!response.ok) {
        return {
          configured: true,
          online: false,
          engine: null,
          modelLoaded: null,
          version: null,
        };
      }
      const body = (await response.json()) as {
        engine?: string;
        version?: string;
        model_loaded?: boolean;
        loaded?: boolean;
        ok?: boolean;
      };
      const engine = body.engine ?? null;
      const modelLoaded =
        typeof body.model_loaded === 'boolean'
          ? body.model_loaded
          : typeof body.loaded === 'boolean'
            ? body.loaded
            : engine === 'mock' || engine === 'space'
              ? true
              : null;
      return {
        configured: true,
        online: true,
        engine,
        modelLoaded,
        version: body.version ?? null,
      };
    } catch {
      return {
        configured: true,
        online: false,
        engine: null,
        modelLoaded: null,
        version: null,
      };
    }
  }

  /** Non-throwing health probe for both workers. */
  async healthAll(): Promise<{ main: WorkerHealth; backup: WorkerHealth }> {
    const [main, backup] = await Promise.all([
      this.health('main'),
      this.health('backup'),
    ]);
    return { main, backup };
  }

  /** Returns worker info if that worker is online and its model is loaded. */
  async probeReady(role: WorkerRole): Promise<WorkerInfo | null> {
    const status = await this.health(role);
    if (!isWorkerReady(status)) {
      return null;
    }
    return {
      role,
      engine: status.engine ?? 'unknown',
      version: status.version ?? 'unknown',
    };
  }

  /**
   * Check main first; if offline or model isn't loaded, fall back to backup.
   * Returns null when neither worker is ready.
   */
  async selectWorker(): Promise<WorkerInfo | null> {
    const main = await this.probeReady('main');
    if (main) {
      return main;
    }
    return this.probeReady('backup');
  }

  async step(
    person: Buffer,
    garment: Buffer,
    clothType: ClothType,
    role: WorkerRole = 'main',
  ): Promise<Buffer> {
    const target = this.endpoint(role);
    if (!target) {
      throw new TryOnWorkerError(
        'The backup try-on server is not configured.',
        false,
      );
    }

    const form = new FormData();
    form.append('person', new Blob([new Uint8Array(person)]), 'person.png');
    form.append('garment', new Blob([new Uint8Array(garment)]), 'garment.png');
    form.append('cloth_type', clothType);
    form.append('steps', String(this.steps));

    let response: Response;
    try {
      response = await fetch(`${target.baseUrl}/v1/tryon/step`, {
        method: 'POST',
        body: form,
        headers: this.headers(target),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new TryOnWorkerError(
        timedOut
          ? 'The try-on server took too long. Try again.'
          : 'The try-on server is offline right now. Try again in a few minutes.',
        true,
      );
    }

    if (!response.ok) {
      let detail = `status ${response.status}`;
      try {
        const body = (await response.json()) as { detail?: unknown };
        if (typeof body.detail === 'string') detail = body.detail;
      } catch {
        // Keep the status text.
      }
      const retriable =
        response.status >= 500 ||
        response.status === 408 ||
        response.status === 429;
      throw new TryOnWorkerError(
        `The try-on server could not dress the photo (${detail}).`,
        retriable,
      );
    }

    return Buffer.from(await response.arrayBuffer());
  }
}
