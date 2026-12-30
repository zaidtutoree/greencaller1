-- WhatsApp "managed" mode: the number lives in Greencaller's own WhatsApp Business Account
-- (META_MANAGED_WABA_ID) instead of the customer's. The customer never touches Meta; the admin
-- adds the number via the Cloud API and verifies it with the SMS / voice code.
--
--   mode = 'customer'  → existing flow: Embedded Signup, customer's WABA, Meta bills them
--   mode = 'managed'   → Greencaller's WABA, Greencaller's system-user token, Greencaller bills
--
-- whatsapp_secrets.access_token holds the literal marker 'managed' for managed rows; the edge
-- functions swap it for the META_MANAGED_TOKEN secret at call time so rotating the token is a
-- secrets change only.
ALTER TABLE public.whatsapp_accounts
  ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'customer';
ALTER TABLE public.whatsapp_accounts DROP CONSTRAINT IF EXISTS whatsapp_accounts_mode_check;
ALTER TABLE public.whatsapp_accounts
  ADD CONSTRAINT whatsapp_accounts_mode_check CHECK (mode IN ('customer', 'managed'));
