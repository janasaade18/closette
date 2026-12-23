// Deploy with --no-verify-jwt: Stripe proves who it is with a signature instead.
import { createClient } from 'npm:@supabase/supabase-js@2';

import { call, saveRefund } from '../_shared/payments.ts';
import { signatureIsValid, stripe, stripeKey } from '../_shared/stripe.ts';

type StripeObject = {
  id: string;
  status?: string;
  payment_status?: string;
  payment_intent?: string | null;
  amount_total?: number;
  amount_reversed?: number;
  failure_reason?: string | null;
  metadata?: Record<string, string> | null;
};

type StripeEvent = { id: string; type: string; livemode: boolean; data: { object: StripeObject } };

const reply = (message: string, status = 200) => new Response(message, { status });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return reply('Use POST', 405);
  // Read the text before anything else: the signature covers these exact bytes.
  const body = await req.text();
  const secret = Deno.env.get('STRIPE_WEBHOOK_SECRET') ?? '';
  if (!(await signatureIsValid(body, req.headers.get('Stripe-Signature'), secret))) {
    return reply('Signature not valid', 400);
  }

  try {
    stripeKey();
    const event = JSON.parse(body) as StripeEvent;
    if (event.livemode) return reply('Live events are ignored');
    const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const object = event.data.object;
    const meta = object.metadata ?? {};

    switch (event.type) {
      case 'checkout.session.completed': {
        if (!meta.checkout_id || object.payment_status !== 'paid' || !object.payment_intent) break;
        const payment = await stripe.get<{ latest_charge: { id: string; receipt_url: string | null } | null }>(
          `/v1/payment_intents/${object.payment_intent}?expand[]=latest_charge`,
        );
        if (!payment.latest_charge) throw new Error('The payment has no charge yet');
        await call(db, 'mark_checkout_paid', {
          p_event_id: event.id,
          p_checkout_id: meta.checkout_id,
          p_session_id: object.id,
          p_payment_intent: object.payment_intent,
          p_charge: payment.latest_charge.id,
          p_receipt_url: payment.latest_charge.receipt_url,
          p_amount_cents: object.amount_total,
        });
        break;
      }
      case 'checkout.session.expired':
        if (meta.checkout_id) {
          await call(db, 'close_checkout', { p_checkout_id: meta.checkout_id, p_status: 'expired' });
        }
        break;
      case 'refund.updated':
      case 'refund.failed':
        if (meta.order_id) {
          await saveRefund(db, event.id, meta.order_id, {
            id: object.id,
            status: object.status ?? 'pending',
            failure_reason: object.failure_reason,
          });
        }
        break;
      case 'transfer.created':
        if (meta.payout_id) {
          await call(db, 'finish_transfer', {
            p_event_id: event.id,
            p_payout_id: meta.payout_id,
            p_transfer_id: object.id,
          });
        }
        break;
      case 'transfer.reversed':
        await call(db, 'sync_reversal', {
          p_event_id: event.id,
          p_transfer_id: object.id,
          p_total_cents: object.amount_reversed ?? 0,
        });
        break;
    }
    return reply('ok');
  } catch (error) {
    // Anything but a 2xx makes Stripe send the event again later.
    console.error('stripe-webhook', error);
    return reply('Could not handle this event', 500);
  }
});
