import { refundOrder } from '../_shared/payments.ts';
import { json, optionsResponse, requireUser } from '../_shared/requireAdmin.ts';
import { stripeKey } from '../_shared/stripe.ts';

/**
 * Cancels or returns a paid order and refunds it. The database decides who may:
 * the shopper and the brand until it ships, an admin at any time.
 */
const MESSAGES: Record<string, string> = {
  order_not_found: 'Order not found.',
  order_too_late_to_cancel: 'This order has already shipped, so it can’t be cancelled.',
  order_payout_in_progress: 'The brand is being paid for this order right now. Try again in a few minutes.',
  order_cannot_be_refunded: 'This order can’t be refunded.',
};

Deno.serve(async (req) => {
  const options = optionsResponse(req);
  if (options) return options;

  const gate = await requireUser(req);
  if ('error' in gate) return gate.error;

  const body = await req.json().catch(() => null);
  const orderId = String(body?.orderId ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return json({ error: 'Choose an order.' }, 400);

  try {
    stripeKey();
    return json(await refundOrder(gate.service, gate.userId, orderId));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const known = Object.keys(MESSAGES).find((code) => message.includes(code));
    if (known) return json({ error: MESSAGES[known] }, 409);
    console.error('refund-order', error);
    if (message.startsWith('Payments ')) return json({ error: message }, 503);
    return json({ error: 'Could not refund this order. Try again.' }, 502);
  }
});
