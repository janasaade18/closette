# Payments

Customers pay on the checkout screen of the app: Stripe's card form slides up over it, and card details go straight to Stripe. Closette keeps a commission (10% unless an admin changes it) and brands are paid the rest. It only runs with Stripe **test** keys: a live key stops every payment function.

## Set it up

1. **Stripe.** Create an account, open a sandbox, and turn on Connect in it. Stripe only allows this kind of payment split for accounts in [certain countries](https://docs.stripe.com/connect/separate-charges-and-transfers). If yours isn't one, don't enter a false address: ask someone with an account in a supported country to invite you to a sandbox.
2. **Portal.** Host it (`docs/portal.md` in the app repo). Stripe sends brands back to it after they link their account. While testing you can use your laptop's address instead, such as `http://10.0.0.22:8081`, with `npm run portal` running.
3. **Database.** Run `supabase/migrations/20261225_payments.sql` in the SQL editor, after every earlier file. From then on orders can only be placed through the new checkout, so finish the next steps right after it.
4. **Secrets.** Both Stripe keys are on the sandbox's API keys page and must be from the same sandbox. The app gets the publishable key from `create-checkout`, so it isn't stored in the app. The cron secret is any random text of 16 characters or more.

   ```
   supabase secrets set STRIPE_SECRET_KEY=sk_test_...
   supabase secrets set STRIPE_PUBLISHABLE_KEY=pk_test_...
   supabase secrets set PORTAL_URL=https://your-portal.vercel.app
   supabase secrets set PAYOUTS_CRON_SECRET=...
   ```

   Brands are created as US accounts, which is what Stripe's test details need. To change that: `supabase secrets set STRIPE_CONNECT_COUNTRY=gb`.
5. **Functions.** The last two have no login check: one checks Stripe's signature, the other the cron secret.

   ```
   supabase functions deploy create-checkout
   supabase functions deploy checkout-status
   supabase functions deploy refund-order
   supabase functions deploy stripe-connect
   supabase functions deploy stripe-webhook --no-verify-jwt
   supabase functions deploy run-payouts --no-verify-jwt
   ```
6. **Webhook.** In Stripe, add `https://<project-ref>.supabase.co/functions/v1/stripe-webhook` for events on your own account: `payment_intent.succeeded`, `refund.updated`, `refund.failed`, `transfer.created`, `transfer.reversed`. Then save its signing secret:

   ```
   supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
   ```
7. **Hourly payouts.** Put your two values in `supabase/setup/hourly_payouts.sql` and run it in the SQL editor. Don't commit the values.

## Where the money is

| Amount | Meaning |
|---|---|
| Pending | Paid by the customer, not delivered yet |
| On hold | Delivered less than 3 days ago, a problem was reported, or a refund isn't finished |
| Ready to pay | Can be paid to the brand now. Negative when the brand was paid for an order that was refunded |
| Paid out | Already sent |

The number of days is on the admin's Finance page. `brand_ledger` has one row per movement, and rows are never edited, so for every brand:

sales − refunds = commission + pending + on hold + ready to pay + paid out

## How it stays correct

- The database sets prices, brand and commission. The app only sends products, sizes and quantities, plus the total it showed. If that total is out of date, nothing is charged.
- An order is marked as paid only after our server reads the payment from Stripe and it has succeeded. The app asks for that when the card form closes, the webhook does it if the app was closed, and the hourly run does it if both were missed. Whichever comes first counts, the others change nothing. Each Stripe event is saved with the work it causes, so a repeat does nothing and a failure is sent again.
- Every payment, refund and transfer has an idempotency key. If an answer is lost, the hourly run looks in Stripe before trying again.
- A returned order takes the brand's share back from Stripe. If the brand's balance is too low, the next payout is smaller.
- Commission rates and Stripe account IDs are in `brand_finance`, not `brands`, because every signed-in person can read `brands`.

## Check it

`supabase/tests/payments_checks.sql` walks orders from checkout to payout and refund, then rolls everything back.

Then test with Stripe. Use any future expiry date and any 3-digit code. Set the days on hold to 0 for tests 8, 9 and 11, and to 3 for the rest.

| # | Do this | Card | Expected |
|---|---|---|---|
| 1 | Buy one $50 item | 4000 0000 0000 0077 | Paid. Brand pending $45 |
| 2 | Declined payment | 4000 0000 0000 0002 | Error shown in the card form, cart kept, nothing in the portals |
| 3 | Bank check required | 4000 0000 0000 3220 | Paid only after confirming |
| 4 | Close the card form | None | Not paid, no portal alert, "Place order" works again |
| 5 | Buy from two brands | …0077 | One payment, each brand sees only its order |
| 6 | Resend the webhook from Stripe | None | Nothing changes |
| 7 | Link a brand's Stripe account | None | Status is Ready |
| 8 | Mark delivered, then "Send now" | None | $45 appears in the brand's test account |
| 9 | Deliver for a brand without Stripe, record a payout | None | Ready to pay goes to $0 |
| 10 | Cancel a paid order | None | Refunded, pending removed |
| 11 | Return an order after payout | None | Customer refunded, the $45 comes back |
| 12 | Report a problem | None | On hold, no transfer |
| 13 | Change the rate to 15% | None | Old orders keep 10% |
| 14 | Edit an order total from a brand login | None | Refused |
| 15 | Reject a product that's in a cart, then pay | None | No charge, the item is named |
| 16 | Reject a product after it was paid for | None | The order and the brand's money don't change |
| 17 | Buy the same product in S and M | …0077 | Two orders, each with its size |

To link a test brand, enter birth date 1901-01-01, ID 000000000, phone 0000000000, SMS code 000-000 and `address_full_match` as the street, with a real US city, state and postal code.
