import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ClothType } from './tryon-plan';

export class TryOnWorkerError extends Error {}

export type WorkerInfo = { engine: string; version: string };

/** HTTP client for the Python try-on worker (tryon/app.py). */
@Injectable()
export class TryOnWorkerClient {
  private readonly logger = new Logger(TryOnWorkerClient.name);
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly steps: number;

  constructor(config: ConfigService) {
    this.baseUrl = (
      config.get<string>('TRYON_WORKER_URL') ?? 'http://127.0.0.1:8095'
    ).replace(/\/$/, '');
    this.apiKey = config.get<string>('TRYON_WORKER_KEY')?.trim() ?? '';
    this.timeoutMs = Number(config.get<string>('TRYON_WORKER_TIMEOUT_MS') ?? 240_000);
    this.steps = Number(config.get<string>('TRYON_STEPS') ?? 50);
  }

  private headers(): Record<string, string> {
    return this.apiKey ? { 'X-Tryon-Key': this.apiKey } : {};
  }

  /** Engine + model version, used in cache keys so mock and real results never mix. */
  async info(): Promise<WorkerInfo> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/health`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      this.logger.warn(`Try-on worker unreachable: ${String(error)}`);
      throw new TryOnWorkerError(
        'The try-on server is offline right now. Try again in a few minutes.',
      );
    }
    if (!response.ok) {
      throw new TryOnWorkerError(`The try-on server answered ${response.status}.`);
    }
    const body = (await response.json()) as Partial<WorkerInfo>;
    return {
      engine: body.engine ?? 'unknown',
      version: body.version ?? 'unknown',
    };
  }

  async step(person: Buffer, garment: Buffer, clothType: ClothType): Promise<Buffer> {
    const form = new FormData();
    form.append('person', new Blob([new Uint8Array(person)]), 'person.png');
    form.append('garment', new Blob([new Uint8Array(garment)]), 'garment.png');
    form.append('cloth_type', clothType);
    form.append('steps', String(this.steps));

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/tryon/step`, {
        method: 'POST',
        body: form,
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new TryOnWorkerError(
        timedOut
          ? 'The try-on server took too long. Try again.'
          : 'The try-on server is offline right now. Try again in a few minutes.',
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
      throw new TryOnWorkerError(`The try-on server could not dress the photo (${detail}).`);
    }

    return Buffer.from(await response.arrayBuffer());
  }
}
