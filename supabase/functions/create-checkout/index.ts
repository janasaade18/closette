import { call, type PaymentIntent, readPayment, stopPayment } from '../_shared/payments.ts';
import { json, optionsResponse, requireUser } from '../_shared/requireAdmin.ts';
import { publishableKey, stripe, StripeError, stripeKey } from '../_shared/stripe.ts';

type Started = {
  problems?: { product_id: string; size: string | null; name: string; problem: string }[];
  price_changed?: boolean;
  checkout_id: string;
  total_cents: number;
  /** Set once Stripe has a payment for this cart, so the same one is used again. */
  url: string | null;
  older: { checkout_id: string; session_id: string | null }[];
  lines: { name: string; brand: string; unit_cents: number; quantity: number }[];
};

const text = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max);

Deno.serve(async (req) => {
  const options = optionsResponse(req);
  if (options) return options;

  const gate = await requireUser(req);
  if ('error' in gate) return gate.error;
  const { userId, email, service } = gate;

  const body = await req.json().catch(() => null);
  const customer = {
    name: text(body?.customer?.name, 120),
    phone: text(body?.customer?.phone, 40),
    location: text(body?.customer?.location, 300),
    email,
    notes: text(body?.customer?.notes, 1000),
  };
  if (!customer.name) return json({ error: 'Enter your full name.' }, 400);
  if (customer.phone.length < 3) return json({ error: 'Enter a valid phone number.' }, 400);
  if (customer.location.length < 2) return json({ error: 'Enter your delivery location.' }, 400);
  if (!Array.isArray(body?.items) || body.items.length === 0) return json({ error: 'Your cart is empty.' }, 400);

  try {
    stripeKey();
    const appKey = publishableKey();

    // Twice at most: a payment that can no longer be used is replaced by a new one.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const started = await call<Started>(service, 'start_checkout', {
        p_user_id: userId,
        p_items: body.items,
        p_customer: customer,
        p_expected_cents: Math.round(Number(body.expectedCents) || 0),
      });
      if (started.problems) return json({ problems: started.problems });
      if (started.price_changed) return json({ priceChanged: true, totalCents: started.total_cents });
      const checkoutId = started.checkout_id;

      // Stop this person's other unfinished payments first, so only one can be paid.
      for (const older of started.older) {
        if (!(await stopPayment(older.session_id))) {
          // They paid it just now. Don't let them pay for a second cart by accident.
          if (!started.url) await call(service, 'close_checkout', { p_checkout_id: checkoutId, p_status: 'failed' });
          return json({ alreadyPaying: older.checkout_id });
        }
        await call(service, 'close_checkout', { p_checkout_id: older.checkout_id, p_status: 'expired' });
      }

      if (started.url) {
        const { data, error } = await service
          .from('checkouts')
          .select('stripe_session_id')
          .eq('id', checkoutId)
          .maybeSingle();
        if (error) throw error;
        const id = (data?.stripe_session_id ?? null) as string | null;
        const payment = id?.startsWith('pi_') ? await readPayment(id) : null;
        if (payment && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(payment.status)) {
          return json({ checkoutId, clientSecret: payment.client_secret, publishableKey: appKey });
        }
        if (!(await stopPayment(id))) return json({ alreadyPaying: checkoutId });
        await call(service, 'close_checkout', { p_checkout_id: checkoutId, p_status: 'expired' });
        continue;
      }

      let payment: PaymentIntent;
      try {
        payment = await stripe.post<PaymentIntent>(
          '/v1/payment_intents',
          {
            amount: started.total_cents,
            currency: 'usd',
            allowed_payment_method_types: ['card'],
            description: started.lines.map((line) => `${line.quantity} × ${line.name}`).join(', ').slice(0, 500),
            transfer_group: checkoutId,
            metadata: { checkout_id: checkoutId },
          },
          `pay-${checkoutId}`,
        );
      } catch (error) {
        // Without a clear no, another tap may be opening this same payment right now.
        if (error instanceof StripeError && error.refused) {
          await call(service, 'close_checkout', { p_checkout_id: checkoutId, p_status: 'failed' });
        }
        throw error;
      }
      await call(service, 'save_checkout_session', {
        p_checkout_id: checkoutId,
        p_session_id: payment.id,
        p_url: 'in-app',
      });
      return json({ checkoutId, clientSecret: payment.client_secret, publishableKey: appKey });
    }
    throw new Error('The unfinished payment could not be replaced');
  } catch (error) {
    console.error('create-checkout', error);
    const message = error instanceof Error ? error.message : '';
    if (message.includes('cart_not_valid')) return json({ error: 'Something in your cart is not valid.' }, 400);
    if (message.startsWith('Payments ')) return json({ error: message }, 503);
    return json({ error: 'Could not start the payment. Nothing was charged. Try again.' }, 502);
  }
});
