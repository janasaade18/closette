import { savePayment } from '../_shared/payments.ts';
import { json, optionsResponse, requireUser } from '../_shared/requireAdmin.ts';

/**
 * What happened to a payment. The app asks once Stripe's sheet is closed.
 * If Stripe says it's paid, the orders are marked as paid here, so nobody
 * waits for the webhook. The webhook does the same if the app was closed.
 *
 * paid        the orders are placed
 * confirming  the bank is still working on it
 * open        not paid, it can still be paid
 * closed      cancelled or failed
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

  // A payment page from before payments moved into the app: paying again replaces it.
  if (!data.stripe_session_id.startsWith('pi_')) return json({ status: 'open' });

  try {
    const payment = await savePayment(gate.service, null, data.stripe_session_id);
    if (payment.status === 'succeeded') {
      return json({
        status: 'paid',
        receiptUrl: payment.latest_charge?.receipt_url ?? null,
        totalCents: Number(data.total_cents),
      });
    }
    if (payment.status === 'processing') return json({ status: 'confirming' });
    return json({ status: payment.status === 'canceled' ? 'closed' : 'open' });
  } catch (failure) {
    console.warn('checkout-status', failure);
    return json({ status: 'confirming' });
  }
});
