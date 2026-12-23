// Deploy with --no-verify-jwt: the hourly job has no login, it sends PAYOUTS_CRON_SECRET.
import { createClient } from 'npm:@supabase/supabase-js@2';

import { call, refundOrder, sendTransfers } from '../_shared/payments.ts';
import { json, optionsResponse, requireAdmin } from '../_shared/requireAdmin.ts';
import { sameText, stripe, stripeKey } from '../_shared/stripe.ts';

type Unfinished = {
  refunds: string[];
  checkouts: { checkout_id: string; session_id: string | null }[];
};

/**
 * Every hour: pays brands what is ready and finishes anything that was
 * interrupted. An admin pressing "Send now" runs only the transfers, for one brand.
 */
Deno.serve(async (req) => {
  const options = optionsResponse(req);
  if (options) return options;

  const secret = Deno.env.get('PAYOUTS_CRON_SECRET') ?? '';
  const hourly = secret.length >= 16 && sameText(req.headers.get('x-cron-secret') ?? '', secret);
  let db;
  if (hourly) {
    db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
  } else {
    const gate = await requireAdmin(req);
    if ('error' in gate) return gate.error;
    db = gate.service;
  }

  try {
    stripeKey();
    const body = await req.json().catch(() => null);
    const brandId = body?.brandId ? String(body.brandId) : null;
    if (!hourly && !brandId) return json({ error: 'Choose a brand.' }, 400);

    if (hourly) {
      const left = await call<Unfinished>(db, 'unfinished_payments');
      for (const orderId of left.refunds) {
        await refundOrder(db, null, orderId).catch((error) => console.warn(`refund ${orderId}`, error));
      }
      for (const checkout of left.checkouts) {
        try {
          const session = checkout.session_id
            ? await stripe.get<{ status: string }>(`/v1/checkout/sessions/${checkout.session_id}`)
            : null;
          // A completed one is left for the webhook, which Stripe keeps resending.
          if (session?.status !== 'complete') {
            await call(db, 'close_checkout', { p_checkout_id: checkout.checkout_id, p_status: 'expired' });
          }
        } catch (error) {
          console.warn(`checkout ${checkout.checkout_id}`, error);
        }
      }
    }
    return json(await sendTransfers(db, brandId));
  } catch (error) {
    console.error('run-payouts', error);
    const message = error instanceof Error ? error.message : '';
    return json({ error: message.startsWith('Payments ') ? message : 'Could not send payouts. Try again.' }, 502);
  }
});
