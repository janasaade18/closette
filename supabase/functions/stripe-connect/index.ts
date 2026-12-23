import { call } from '../_shared/payments.ts';
import { json, optionsResponse, requireUser } from '../_shared/requireAdmin.ts';
import { portalUrl, stripe, StripeError, stripeKey } from '../_shared/stripe.ts';

type Brand = { brand_id: string; name: string; account_id: string | null; status: string };

type Account = {
  id: string;
  configuration?: {
    recipient?: { capabilities?: { stripe_balance?: { stripe_transfers?: { status?: string } } } } | null;
  } | null;
};

const statusOf = (account: Account) =>
  account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status === 'active'
    ? 'ready'
    : 'details_needed';

const readAccount = (id: string) =>
  stripe.get<Account>(`/v2/core/accounts/${id}?include[0]=configuration.recipient&include[1]=requirements`);

/**
 * { action: 'start' }  → a link to Stripe's own form. Closette never sees bank details.
 * { action: 'status' } → asks Stripe whether the brand can receive money.
 */
Deno.serve(async (req) => {
  const options = optionsResponse(req);
  if (options) return options;

  const gate = await requireUser(req);
  if ('error' in gate) return gate.error;
  const { userId, email, service } = gate;

  try {
    stripeKey();
    const body = await req.json().catch(() => null);
    const brand = await call<Brand | null>(service, 'brand_for_stripe', { p_user_id: userId });
    if (!brand) return json({ error: 'Only an active brand can link Stripe.' }, 403);

    let account: Account | null = null;
    if (brand.account_id) {
      account = await readAccount(brand.account_id).catch((error) => {
        // The account belongs to another sandbox, or was deleted there.
        if (error instanceof StripeError && error.status === 404) return null;
        throw error;
      });
    }

    if (body?.action === 'status') {
      const status = account ? statusOf(account) : 'not_connected';
      if (status !== brand.status) {
        await call(service, 'save_brand_stripe', {
          p_brand_id: brand.brand_id,
          p_account_id: account?.id ?? null,
          p_status: status,
        });
      }
      return json({ status });
    }

    if (body?.action !== 'start') return json({ error: 'Unknown action.' }, 400);
    const portal = portalUrl();
    if (!account) {
      account = await stripe.post<Account>(
        '/v2/core/accounts',
        {
          contact_email: email,
          display_name: brand.name,
          dashboard: 'express',
          identity: { country: (Deno.env.get('STRIPE_CONNECT_COUNTRY') ?? 'us').toLowerCase() },
          defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
          configuration: {
            recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
          },
          include: ['configuration.recipient', 'requirements'],
        },
        `brand-${brand.brand_id}-${brand.account_id ?? 'first'}`,
      );
      await call(service, 'save_brand_stripe', {
        p_brand_id: brand.brand_id,
        p_account_id: account.id,
        p_status: statusOf(account),
      });
    }

    const link = await stripe.post<{ url: string }>(
      '/v2/core/account_links',
      {
        account: account.id,
        use_case: {
          type: 'account_onboarding',
          account_onboarding: {
            configurations: ['recipient'],
            return_url: `${portal}/brand/finance?stripe=back`,
            // Used when the link is old or was already opened.
            refresh_url: `${portal}/brand/finance?stripe=expired`,
          },
        },
      },
      // Each link works once, so every press needs a new one.
      crypto.randomUUID(),
    );
    return json({ url: link.url });
  } catch (error) {
    console.error('stripe-connect', error);
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('Payments ')) return json({ error: message }, 503);
    if (error instanceof StripeError && error.refused) return json({ error: `Stripe said: ${message}` }, 502);
    return json({ error: 'Could not reach Stripe. Try again.' }, 502);
  }
});
