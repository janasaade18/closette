import { call } from '../_shared/payments.ts';
import { json, optionsResponse, requireUser } from '../_shared/requireAdmin.ts';
import { portalUrl, stripe, StripeError, stripeKey } from '../_shared/stripe.ts';

type Session = { id: string; url: string | null; status: string };

type Started = {
  problems?: { product_id: string; size: string | null; name: string; problem: string }[];
  price_changed?: boolean;
  checkout_id: string;
  total_cents: number;
  expires_at: number;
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
    const portal = portalUrl();

    const started = await call<Started>(service, 'start_checkout', {
      p_user_id: userId,
      p_items: body.items,
      p_customer: customer,
      p_expected_cents: Math.round(Number(body.expectedCents) || 0),
    });
    if (started.problems) return json({ problems: started.problems });
    if (started.price_changed) return json({ priceChanged: true, totalCents: started.total_cents });

    // Close this person's other payment pages first, so only one can be paid.
    for (const older of started.older) {
      if (older.session_id) {
        try {
          await stripe.post(`/v1/checkout/sessions/${older.session_id}/expire`, {}, `expire-${older.checkout_id}`);
        } catch (error) {
          const session = await stripe.get<Session>(`/v1/checkout/sessions/${older.session_id}`);
          if (session.status === 'complete') {
            // They paid it just now. Don't let them pay for a second cart by accident.
            if (!started.url) await call(service, 'close_checkout', { p_checkout_id: started.checkout_id, p_status: 'failed' });
            return json({ alreadyPaying: older.checkout_id });
          }
          if (session.status !== 'expired') throw error;
        }
      }
      await call(service, 'close_checkout', { p_checkout_id: older.checkout_id, p_status: 'expired' });
    }

    if (started.url) return json({ checkoutId: started.checkout_id, url: started.url });

    let session: Session;
    try {
      session = await stripe.post<Session>(
        '/v1/checkout/sessions',
        {
          mode: 'payment',
          allowed_payment_method_types: ['card'],
          customer_email: email,
          client_reference_id: started.checkout_id,
          expires_at: started.expires_at,
          success_url: `${portal}/payment-done?result=paid`,
          cancel_url: `${portal}/payment-done?result=closed`,
          metadata: { checkout_id: started.checkout_id },
          payment_intent_data: {
            transfer_group: started.checkout_id,
            metadata: { checkout_id: started.checkout_id },
          },
          custom_text: { submit: { message: 'Test payment, no real money.' } },
          line_items: started.lines.map((line) => ({
            quantity: line.quantity,
            price_data: {
              currency: 'usd',
              unit_amount: line.unit_cents,
              product_data: { name: line.name, description: line.brand },
            },
          })),
        },
        `checkout-${started.checkout_id}`,
      );
    } catch (error) {
      // Without a clear no, another tap may be opening this same page right now.
      if (error instanceof StripeError && error.refused) {
        await call(service, 'close_checkout', { p_checkout_id: started.checkout_id, p_status: 'failed' });
      }
      throw error;
    }
    await call(service, 'save_checkout_session', {
      p_checkout_id: started.checkout_id,
      p_session_id: session.id,
      p_url: session.url,
    });
    return json({ checkoutId: started.checkout_id, url: session.url });
  } catch (error) {
    console.error('create-checkout', error);
    const message = error instanceof Error ? error.message : '';
    if (message.includes('cart_not_valid')) return json({ error: 'Something in your cart is not valid.' }, 400);
    if (message.startsWith('Payments ')) return json({ error: message }, 503);
    return json({ error: 'Could not open the payment page. Nothing was charged. Try again.' }, 502);
  }
});
