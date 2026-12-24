/** Calls to Stripe's API. Sandbox keys only: a live key stops every payment function. */

const API = 'https://api.stripe.com';
export const STRIPE_VERSION = '2026-10-28.endive';

export class StripeError extends Error {
  status: number;
  code: string | null;
  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }

  /**
   * True when Stripe refused, so nothing happened. False when the answer was
   * lost or Stripe was busy: it may have happened, so check before repeating.
   */
  get refused() {
    return this.status >= 400 && this.status < 500 && this.status !== 409 && this.status !== 429;
  }
}

export function stripeKey(): string {
  const key = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
  if (!key) throw new Error('Payments are not set up yet: STRIPE_SECRET_KEY is missing.');
  if (!/^(sk|rk)_test_/.test(key)) {
    throw new Error('Payments only run with a Stripe test key.');
  }
  return key;
}

/** The public half of the key. The app needs it to open Stripe's payment sheet. */
export function publishableKey(): string {
  const key = Deno.env.get('STRIPE_PUBLISHABLE_KEY') ?? '';
  if (!key) throw new Error('Payments are not set up yet: STRIPE_PUBLISHABLE_KEY is missing.');
  if (!key.startsWith('pk_test_')) throw new Error('Payments only run with a Stripe test key.');
  return key;
}

/** The hosted portal. Stripe sends brands back to it. */
export function portalUrl(): string {
  const url = (Deno.env.get('PORTAL_URL') ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/\S+$/.test(url)) {
    throw new Error('Payments are not set up yet: PORTAL_URL is missing.');
  }
  return url;
}

type Value = string | number | boolean | null | undefined | Value[] | { [key: string]: Value };

/** { a: { b: [1] } } → a[b][0]=1, the format of Stripe's v1 API. */
export function toForm(value: Record<string, Value>): URLSearchParams {
  const form = new URLSearchParams();
  const add = (name: string, item: Value) => {
    if (item === undefined || item === null) return;
    if (Array.isArray(item)) item.forEach((entry, index) => add(`${name}[${index}]`, entry));
    else if (typeof item === 'object') {
      for (const [key, entry] of Object.entries(item)) add(`${name}[${key}]`, entry);
    } else form.append(name, String(item));
  };
  for (const [key, item] of Object.entries(value)) add(key, item);
  return form;
}

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, Value>,
  idempotencyKey?: string,
): Promise<T> {
  const v2 = path.startsWith('/v2/');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${stripeKey()}`,
    'Stripe-Version': STRIPE_VERSION,
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let payload: string | undefined;
  if (method === 'POST') {
    headers['Content-Type'] = v2 ? 'application/json' : 'application/x-www-form-urlencoded';
    payload = v2 ? JSON.stringify(body ?? {}) : toForm(body ?? {}).toString();
  }

  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new StripeError(`Could not reach Stripe: ${error instanceof Error ? error.message : error}`, 0, null);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const problem = (data as { error?: { message?: string; code?: string } } | null)?.error;
    throw new StripeError(problem?.message ?? `Stripe answered ${response.status}`, response.status, problem?.code ?? null);
  }
  return data as T;
}

export const stripe = {
  get: <T>(path: string) => request<T>('GET', path),
  /** Every POST needs a key, so repeating it can't do it twice. */
  post: <T>(path: string, body: Record<string, Value>, idempotencyKey: string) =>
    request<T>('POST', path, body, idempotencyKey),
};

function hex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Compares without stopping at the first difference. */
export function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i += 1) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return different === 0;
}

/** Checks the Stripe-Signature header against the exact body Stripe sent. */
export async function signatureIsValid(
  body: string,
  header: string | null,
  secret: string,
  nowSeconds = Date.now() / 1000,
): Promise<boolean> {
  if (!header || !secret) return false;
  let time = '';
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const at = part.indexOf('=');
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === 't') time = value;
    if (name === 'v1') signatures.push(value);
  }
  // Older than 5 minutes could be a copy of an earlier message.
  if (!/^\d+$/.test(time) || Math.abs(nowSeconds - Number(time)) > 300) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const expected = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${time}.${body}`)));
  return signatures.some((signature) => sameText(signature, expected));
}
