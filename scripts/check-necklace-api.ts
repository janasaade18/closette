import { loadEnv } from './load-env';
import { NECKLACE_SEEDS, NON_NECKLACE_PRODUCT_ID } from './necklace-products';

type TryOnBody = {
  success?: boolean;
  statusCode?: number;
  code?: string;
  data?: {
    name?: string;
    specs?: {
      necklaceLengthMm?: number | null;
      necklaceWidthMm?: number | null;
      pendantDiameterMm?: number | null;
    };
  };
};

function line(ok: boolean, message: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${message}`);
}

async function main(): Promise<void> {
  loadEnv();
  const base = (
    process.env.NECKLACE_API_BASE_URL ??
    process.env.API_BASE_URL ??
    'http://localhost:3000'
  ).replace(/\/$/, '');
  let failed = 0;

  for (const product of NECKLACE_SEEDS) {
    const response = await fetch(
      `${base}/brands/products/${product.id}/try-on`,
    );
    const body = (await response.json()) as TryOnBody;
    if (!product.tryOnEnabled) {
      const ok = response.status === 422 && body.code === 'try_on_disabled';
      if (!ok) failed += 1;
      line(
        ok,
        `${product.name} expected 422 try_on_disabled, got ${response.status} ${body.code ?? ''}`.trim(),
      );
      continue;
    }
    const specs = body.data?.specs;
    const ok =
      response.status === 200 &&
      body.success === true &&
      body.data?.name === product.name &&
      specs?.necklaceLengthMm === product.lengthMm &&
      specs?.necklaceWidthMm === product.widthMm &&
      specs?.pendantDiameterMm === product.pendantMm;
    if (!ok) failed += 1;
    line(
      ok,
      `${product.name} expected 200 ${product.lengthMm}/${product.widthMm}/${product.pendantMm ?? 'null'}, got ${response.status} ${body.data?.name ?? body.code ?? ''} ${specs?.necklaceLengthMm ?? '-'}/${specs?.necklaceWidthMm ?? '-'}/${specs?.pendantDiameterMm ?? 'null'}`,
    );
  }

  const other = await fetch(
    `${base}/brands/products/${NON_NECKLACE_PRODUCT_ID}/try-on`,
  );
  const otherBody = (await other.json()) as TryOnBody;
  const otherOk = other.status === 422 && otherBody.code === 'not_a_necklace';
  if (!otherOk) failed += 1;
  line(
    otherOk,
    `${NON_NECKLACE_PRODUCT_ID} expected 422 not_a_necklace, got ${other.status} ${otherBody.code ?? ''}`.trim(),
  );

  if (failed > 0) {
    throw new Error(`${failed} necklace API check(s) failed.`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
