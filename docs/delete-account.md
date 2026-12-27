# Delete account

Shoppers can delete their account in the app, under Profile, Privacy and data.
They confirm with their password.

`supabase/functions/delete-account` removes their closet photos, try-on photo,
looks and profile photo, then their data, then their login. Orders are kept for
the brand and its payments, without a link to the account. Brand and admin
accounts can't be deleted this way.

Deploy it like the other functions people call while signed in:

```bash
supabase functions deploy delete-account
```

Test: `deno test supabase/functions/delete-account/index.test.ts`.
