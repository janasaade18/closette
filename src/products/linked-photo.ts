import { lookup } from 'dns/promises';
import { BlockList, isIP } from 'net';

/** The link doesn't lead to a usable photo. The message is shown to the brand. */
export class LinkedPhotoError extends Error {}

const MAX_BYTES = 12 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

/**
 * Brands type these links and this server opens them, so they must never reach
 * this computer or its network.
 */
const PRIVATE = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  PRIVATE.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 127],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(address, prefix, 'ipv6');
}

export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const value = mapped ?? address;
  const version = isIP(value);
  return version === 0 || PRIVATE.check(value, version === 6 ? 'ipv6' : 'ipv4');
}

async function checkHost(url: URL): Promise<void> {
  if (url.protocol !== 'https:' || (url.port && url.port !== '443')) {
    throw new LinkedPhotoError('The photo link must start with https://.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true });
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new LinkedPhotoError(
      'The photo link does not lead to a public website.',
    );
  }
}

/**
 * Downloads a photo from a public https link. Throws LinkedPhotoError when the
 * link itself is the problem, and any other error when the internet is.
 */
export async function downloadLinkedPhoto(
  link: string,
  fetcher: typeof fetch = fetch,
): Promise<Buffer> {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new LinkedPhotoError('The photo link is not a valid web address.');
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await checkHost(url);
    const response = await fetcher(url, { redirect: 'manual', signal });
    const next = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && next) {
      await response.body?.cancel();
      url = new URL(next, url);
      continue;
    }
    if (response.status >= 500) {
      throw new Error(`${url.hostname} answered ${response.status}`);
    }
    if (!response.ok || !response.body) {
      throw new LinkedPhotoError(
        'The photo link does not work. Upload the photo instead.',
      );
    }
    return readLimited(response.body);
  }
  throw new LinkedPhotoError('The photo link redirects too many times.');
}

async function readLimited(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BYTES) {
      throw new LinkedPhotoError('The photo is larger than 12 MB.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
