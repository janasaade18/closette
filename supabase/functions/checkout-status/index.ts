import { json, optionsResponse, requireUser } from '../_shared/requireAdmin.ts';
import { stripe } from '../_shared/stripe.ts';

/**
 * What happened to a payment, for the app to show once the page is closed.
 * It only reads: the webhook is the one that marks an order as paid.
 *
 * paid        the webhook has confirmed it
 * confirming  Stripe has the money, the webhook is on its way
 * open        not paid, the page still works
 * closed      expired or failed
 */
Deno.serve(async (req) => {
  const options = optionsResponse(req);
  if (options) return options;

  const gate = await requireUser(req);
  if ('error' in gate) return gate.error;

  const body = await req.json().catch(() => null);
  const { data, error } = await gate.service
    .from('checkouts')
    .select('status, stripe_session_id, receipt_url, total_cents')
    .eq('id', String(body?.checkoutId ?? ''))
    .eq('user_id', gate.userId)
    .maybeSingle();
  if (error) return json({ error: 'Could not check your payment.' }, 400);
  if (!data) return json({ error: 'Payment not found.' }, 404);

  if (data.status === 'paid') {
    return json({ status: 'paid', receiptUrl: data.receipt_url, totalCents: Number(data.total_cents) });
  }
  if (data.status !== 'unpaid' || !data.stripe_session_id) return json({ status: 'closed' });

  try {
    const session = await stripe.get<{ status: string }>(`/v1/checkout/sessions/${data.stripe_session_id}`);
    if (session.status === 'complete') return json({ status: 'confirming' });
    return json({ status: session.status === 'open' ? 'open' : 'closed' });
  } catch (failure) {
    console.warn('checkout-status', failure);
    return json({ status: 'confirming' });
  }
});
