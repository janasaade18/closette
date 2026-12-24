import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { stripe, StripeError } from './stripe.ts';

/** Calls a database function and returns its answer, or throws its message. */
export async function call<T>(db: SupabaseClient, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// -------------------------------------------------------------- refunds

type Refund = {
  id: string;
  status: string;
  failure_reason?: string | null;
  metadata?: Record<string, string>;
};

type TransferToReverse = { transfer_id: string; reversed_cents: number; left_cents: number };

type RefundPlan = {
  done: boolean;
  status: string;
  order_id: string;
  attempt: number;
  payment_intent: string;
  refund_id: string | null;
  amount_cents: number;
};

/**
 * Takes a brand's share back from its Stripe account. If the account doesn't
 * have enough, the brand owes it and the next payout is smaller.
 */
async function takeBack(db: SupabaseClient, transfers: TransferToReverse[]) {
  for (const transfer of transfers) {
    try {
      await stripe.post(
        `/v1/transfers/${transfer.transfer_id}/reversals`,
        { amount: transfer.left_cents },
        `reverse-${transfer.transfer_id}-${transfer.reversed_cents}`,
      );
      await call(db, 'sync_reversal', {
        p_event_id: null,
        p_transfer_id: transfer.transfer_id,
        p_total_cents: transfer.reversed_cents + transfer.left_cents,
      });
    } catch (error) {
      console.warn(`Transfer ${transfer.transfer_id} was not reversed: ${reasonOf(error)}`);
    }
  }
}

export async function saveRefund(db: SupabaseClient, eventId: string | null, orderId: string, refund: Refund) {
  const transfers = await call<TransferToReverse[]>(db, 'finish_refund', {
    p_event_id: eventId,
    p_order_id: orderId,
    p_refund_id: refund.id,
    p_status: refund.status,
    p_reason: refund.failure_reason ?? null,
  });
  await takeBack(db, transfers);
}

/** Refunds one order, not the whole cart. Safe to call again if it was interrupted. */
export async function refundOrder(
  db: SupabaseClient,
  actorId: string | null,
  orderId: string,
): Promise<{ status: string; refund: 'done' | 'on_its_way' | 'failed' }> {
  const plan = await call<RefundPlan>(db, 'begin_refund', { p_actor: actorId, p_order_id: orderId });
  if (plan.done) return { status: plan.status, refund: 'done' };

  let refund: Refund | undefined;
  try {
    if (plan.refund_id) {
      refund = await stripe.get<Refund>(`/v1/refunds/${plan.refund_id}`);
    } else {
      // An earlier call may have reached Stripe without us hearing back.
      const made = await stripe.get<{ data: Refund[] }>(
        `/v1/refunds?payment_intent=${encodeURIComponent(plan.payment_intent)}&limit=100`,
      );
      refund = made.data.find(
        (item) => item.metadata?.order_id === orderId && item.status !== 'failed' && item.status !== 'canceled',
      );
    }
    refund ??= await stripe.post<Refund>(
      '/v1/refunds',
      {
        payment_intent: plan.payment_intent,
        amount: plan.amount_cents,
        reason: 'requested_by_customer',
        metadata: { order_id: orderId },
      },
      `refund-${orderId}-${plan.attempt}`,
    );
  } catch (error) {
    if (error instanceof StripeError && error.refused) {
      await call(db, 'finish_refund', {
        p_event_id: null,
        p_order_id: orderId,
        p_refund_id: null,
        p_status: 'failed',
        p_reason: error.message,
      });
      return { status: plan.status, refund: 'failed' };
    }
    // No answer. The order stays "refunding" and the hourly run finishes it.
    console.warn(`Refund for ${orderId} is unfinished: ${reasonOf(error)}`);
    return { status: plan.status, refund: 'on_its_way' };
  }

  await saveRefund(db, null, orderId, refund);
  if (refund.status === 'succeeded') return { status: plan.status, refund: 'done' };
  if (refund.status === 'failed' || refund.status === 'canceled') return { status: plan.status, refund: 'failed' };
  return { status: plan.status, refund: 'on_its_way' };
}

// ------------------------------------------------------------ transfers

type Claim = {
  payout_id: string;
  attempt: number;
  check_first: boolean;
  order_id: string;
  destination: string;
  charge_id: string | null;
  checkout_id: string;
  amount_cents: number;
};

type Transfer = { id: string; metadata?: Record<string, string> };

/** Sends every transfer that is ready, for one brand or for all of them. */
export async function sendTransfers(db: SupabaseClient, brandId: string | null) {
  const claims = await call<Claim[]>(db, 'claim_transfers', { p_brand_id: brandId });
  const result = { sent: 0, sentCents: 0, waiting: 0, failed: [] as string[] };

  for (const claim of claims) {
    try {
      let transfer: Transfer | undefined;
      if (claim.check_first) {
        const made = await stripe.get<{ data: Transfer[] }>(
          `/v1/transfers?transfer_group=${claim.checkout_id}&destination=${claim.destination}&limit=100`,
        );
        transfer = made.data.find((item) => item.metadata?.payout_id === claim.payout_id);
      }
      if (!transfer && !claim.charge_id) {
        throw new StripeError('The payment for this order has no charge.', 400, null);
      }
      transfer ??= await stripe.post<Transfer>(
        '/v1/transfers',
        {
          amount: claim.amount_cents,
          currency: 'usd',
          destination: claim.destination,
          // Ties it to the customer's payment, so it can't use anyone else's money.
          source_transaction: claim.charge_id,
          metadata: { payout_id: claim.payout_id, order_id: claim.order_id },
        },
        `transfer-${claim.payout_id}-${claim.attempt}`,
      );
      await call(db, 'finish_transfer', {
        p_event_id: null,
        p_payout_id: claim.payout_id,
        p_transfer_id: transfer.id,
      });
      result.sent += 1;
      result.sentCents += Number(claim.amount_cents);
    } catch (error) {
      if (error instanceof StripeError && error.refused) {
        await call(db, 'fail_transfer', { p_payout_id: claim.payout_id, p_reason: error.message });
        result.failed.push(error.message);
      } else {
        // It may have been sent. The next run looks in Stripe first.
        console.warn(`Transfer ${claim.payout_id} is unfinished: ${reasonOf(error)}`);
        result.waiting += 1;
      }
    }
  }
  return result;
}

export type PaymentIntent = {
  id: string;
  status: string;
  client_secret: string;
  amount_received: number;
  latest_charge: { id: string; receipt_url: string | null } | null;
  metadata: Record<string, string> | null;
};

export const readPayment = (id: string) =>
  stripe.get<PaymentIntent>(`/v1/payment_intents/${id}?expand[]=latest_charge`);

/**
 * Marks a cart's orders as paid, but only when Stripe itself says the payment
 * succeeded. The webhook and the app's check can both call it: the second one
 * changes nothing.
 */
export async function savePayment(db: SupabaseClient, eventId: string | null, id: string): Promise<PaymentIntent> {
  const payment = await readPayment(id);
  const checkoutId = payment.metadata?.checkout_id;
  if (payment.status !== 'succeeded' || !checkoutId) return payment;
  if (!payment.latest_charge) throw new Error('The payment has no charge yet');
  await call(db, 'mark_checkout_paid', {
    p_event_id: eventId,
    p_checkout_id: checkoutId,
    p_session_id: payment.id,
    p_payment_intent: payment.id,
    p_charge: payment.latest_charge.id,
    p_receipt_url: payment.latest_charge.receipt_url,
    p_amount_cents: payment.amount_received,
  });
  return payment;
}

/**
 * Makes sure an unpaid payment can't be paid any more. False when it's too
 * late because the customer has paid. Ids starting with cs_ are the payment
 * pages used before payments moved into the app.
 */
export async function stopPayment(id: string | null): Promise<boolean> {
  if (!id) return true;
  const page = id.startsWith('cs_');
  const path = page ? `/v1/checkout/sessions/${id}` : `/v1/payment_intents/${id}`;
  try {
    await stripe.post(`${path}/${page ? 'expire' : 'cancel'}`, {}, `stop-${id}`);
    return true;
  } catch (error) {
    const { status } = await stripe.get<{ status: string }>(path);
    if (status === 'expired' || status === 'canceled') return true;
    if (status === 'complete' || status === 'succeeded' || status === 'processing') return false;
    throw error;
  }
}
