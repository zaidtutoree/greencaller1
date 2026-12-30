---
name: WhatsApp Business (Meta Cloud API direct)
description: Per-user WhatsApp tab with two modes — "managed" (number added to Greencaller's own WABA via API, admin verifies the code, Greencaller bills ~£4/mo) or "customer" (user connects THEIR OWN Meta business via Embedded Signup, Meta bills them). Chat + profile in-app. Tables, functions, secrets, Meta app setup, pricing, App Review, traps.
type: project
---

## Decision history
- 2026-11-15: first built on Telnyx's WhatsApp API (hosted signup). Blocked: Telnyx's own portal
  button uses Telnyx's Meta app; getting it into Greencaller needs a Greencaller Meta Tech Provider
  app linked by Telnyx support anyway. Zaid chose to **go direct to Meta** so customers own their
  WABA and Meta bills them (no Telnyx markup / support ticket). Telnyx code removed same day.
- PDL CRM (`C:\Users\zaid\Downloads\PDLU`) looks similar but its Connect button is a bare link to
  business.facebook.com; numbers were onboarded by hand in the Telnyx portal. Not a reference.

## What it is
Admin dashboard → **WhatsApp** tab grants a user WhatsApp on one of their numbers. The user's
**WhatsApp** tab (basic/premium route `/dashboard/whatsapp`; enterprise `MainSidebar` tab
`whatsapp`) opens Meta's Embedded Signup popup (Facebook JS SDK, `FB.login` with `config_id`,
`response_type: 'code'`); the customer logs into THEIR Facebook, creates THEIR portfolio + WABA,
registers the assigned number (OTP by voice call → answered in Greencaller, or SMS). The popup's
`WA_EMBEDDED_SIGNUP` FINISH message gives `waba_id`/`phone_number_id`; the login callback gives a
30-second `code`. Frontend posts both to `whatsapp-connect {action:"complete"}`.

## Pieces
- Migrations `20261115000000_create_whatsapp.sql` (tables) + `20261116000000_whatsapp_meta_direct.sql`
  (`business_id`, `name_status`, `whatsapp_secrets` service-only table for the business token + PIN,
  private storage bucket `whatsapp-media` with per-user folder read policy).
- `supabase/functions/_shared/meta-whatsapp.ts` — Graph helper (`graph()`, `graphError`, `isAuthError`,
  `copyMediaToStorage`, field lists). Graph version pinned in `GRAPH_VERSION`.
- Edge functions (all `verify_jwt = false`):
  - `admin-whatsapp` (x-admin-token): readiness (secrets, app token check via `/{app_id}`, app
    webhook subscription via `/{app_id}/subscriptions`), setup (POST subscription → Meta immediately
    GETs the webhook with hub.challenge, so deploy the webhook first), list / enable / disable / remove.
  - `whatsapp-connect` (user JWT): config, status, complete (code→token, `POST /{waba}/subscribed_apps`,
    verify `display_phone_number` matches the assigned number, `POST /{pnid}/register {pin}`, cache
    profile), reset, profile, update-profile (`whatsapp_business_profile`; display name via
    `POST /{pnid}?new_display_name=`), upload-photo (Resumable Upload API → `profile_picture_handle`),
    templates (`/{waba}/message_templates?status=APPROVED`), media (lazy copy to storage), mark-read.
  - `whatsapp-send` (user JWT): `POST /{pnid}/messages` text | template | media-by-link. Stores wamid in
    `whatsapp_messages.foreign_id` (the `telnyx_message_id` column is now unused).
  - `meta-whatsapp-webhook` (public): GET handshake (`META_WEBHOOK_VERIFY_TOKEN`), POST with
    `X-Hub-Signature-256` HMAC check (skipped only if `META_APP_SECRET` unset). Handles `messages`
    (inbound + statuses, media copied to storage immediately — Meta URLs die in 5 min),
    `phone_number_name_update` (re-registers number on APPROVED), logs `account_update`.
- Frontend: `components/WhatsAppView.tsx` (user), `components/admin/WhatsAppAdmin.tsx` (admin),
  copied to exe. Connect is disabled inside Electron (FB popup) — connect from greencaller.app.

## Secrets (Supabase → Edge Functions → Secrets)
`META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID` (Facebook Login for Business → Configurations →
Embedded Signup config), `META_WEBHOOK_VERIFY_TOKEN` (any random string). Redeploy functions after setting.

## Meta app setup Zaid must do once
1. Meta Business portfolio for Greencaller + business verification (needed for Advanced Access).
2. developers.facebook.com → app type **Business**, add **WhatsApp** product + **Facebook Login for
   Business**. App Review: Advanced Access for `whatsapp_business_messaging`,
   `whatsapp_business_management`. WhatsApp → "Become a Tech Provider" onboarding. Live mode.
3. Facebook Login for Business → Settings: enable Client OAuth, Web OAuth, JS SDK login, Enforce HTTPS;
   **Allowed Domains for the JavaScript SDK** must include `greencaller.app` (and any preview domain).
   Configurations → create a *WhatsApp Embedded Signup* config → Config ID.
4. Set the four secrets, deploy `meta-whatsapp-webhook` first, then admin tab → **Run setup**
   (registers callback `…/functions/v1/meta-whatsapp-webhook` with fields messages,
   account_update, phone_number_name_update). Readiness goes green.
5. Customers must add a payment method in WhatsApp Manager (tech-provider model: Meta bills them).
   Error 131030 on send = still in test mode / no payment method.

## Managed mode (added 2026-12-30)
Zaid wants to sell WhatsApp to one-person businesses as a flat ~£4/month add-on with zero Meta headache,
so `whatsapp_accounts.mode` ('customer' | 'managed', migration `20261230000000_whatsapp_managed.sql`):
- **managed**: admin picks user + number + display name → `admin-whatsapp enable {mode:"managed"}` adds the
  number to GREENCALLER's WABA (`POST /{META_MANAGED_WABA_ID}/phone_numbers {cc, phone_number, verified_name}`,
  reuses it if already there), then a Verify dialog: `managed_request_code {method: SMS|VOICE}` →
  `managed_verify {code}` (`/verify_code`) → `/register {pin}` → connected. `managed_register` retries
  registration; `managed_code_hint` looks for a WhatsApp code in `messages` (Twilio-format inbound SMS table —
  only works if Telnyx SMS is routed there). Voice OTP rings the number → user answers in Greencaller.
- Token: `whatsapp_secrets.access_token = 'managed'` marker; `loadSecrets()` swaps it for the
  `META_MANAGED_TOKEN` secret (system-user token, permanent). Rotating the token = change the secret only.
  Send / webhook / profile code is unchanged — it all goes through `loadSecrets`.
- Secrets: `META_MANAGED_WABA_ID`, `META_MANAGED_TOKEN` (Business settings → System users → Add → assign the
  WABA with full control → Generate token with whatsapp_business_messaging + whatsapp_business_management).
  Admin readiness card has a "Managed WhatsApp" block; **Run setup** also does `POST /{waba}/subscribed_apps`.
- User side: managed + not connected shows "being set up" card (no Connect button); billing banner, WhatsApp
  Manager links and `reset`/`complete` are disabled for managed rows.
- Templates are per WABA, so all managed customers share Greencaller's templates → create generic ones with
  the business name as a parameter (e.g. "Hi {{1}}, this is {{2}} following up…"). No in-app template editor yet.
- Advanced Access / App Review is NOT needed for managed numbers (own WABA, standard access suffices); it
  is only needed for the customer mode. Business verification of the Greencaller portfolio raises the
  per-WABA number cap (2 unverified → ~120) and messaging limits.
- Risk: Greencaller is the sender in Meta's eyes; one spammy customer can hurt the shared WABA. Consider a
  per-customer template cap + Stripe meter overage later. Leaving = number migration out of our WABA.

## Meta pricing (checked 2026-12-30)
Per delivered message since 2026-10-01. UK ≈ $0.064 marketing, $0.022 utility/authentication; service
(free-text replies inside the 24-h window) first 1,000 per **phone number** per calendar month free, then
≈ $0.022. Inbound never charged. Utility templates inside the window are charged (no longer free).
Messaging limit (250 → 2,000 → 10,000…) = unique customers the business may *start* conversations with per
rolling 24 h; replies never count. Phone WhatsApp Business app has none of this (quick replies are free).

## App Review (submitted 2026-12-27)
Allowed-usage screencast = Connect via Embedded Signup → inbox → reply → profile; "1 of 1 API calls" counter
needs a real send + up to 24 h. Data handling: processor Supabase (IT/cloud, Sweden + US), controller
"Tutoree Limited", UK, no national-security requests, policies = legality review + data minimisation +
documentation. Reviewer instructions require a Website platform (App settings → Basic → Add platform);
test login = info@greencaller.co.uk (already connected) — change its password after review. Facebook
Login question = No (Embedded Signup uses Facebook Login for Business only to connect a WABA).

## Traps
- Business token from code exchange is a *business integration system user token* (non-expiring
  unless the ES config is the "60-day expiration" template). Auth errors (190/102) flip the account
  to `failed` with "reconnect".
- Register error 133005 = number already has a two-step PIN → user must disable two-step in
  WhatsApp Manager, reset, reconnect. We generate + store the PIN so re-registration (after display
  name approval) works.
- Display-name change: Meta review, then re-register within 14 days (webhook does it).
- Inbound `from` is digits without "+"; we store E.164. Outbound `to` sent without "+".
- 24-h window: error 131047 → template required. Templates are created in WhatsApp Manager (no UI here).

## Not done / ideas
- Sending media from the UI (function supports `media_url`), template creation, coexistence signup,
  deregistering on remove, Electron connect (open in browser instead).
