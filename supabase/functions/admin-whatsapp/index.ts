// Admin management of the WhatsApp Business feature (admin-token authed, like admin-user).
// Backend: Meta WhatsApp Cloud API directly (no Telnyx involvement).
//
// Two ways a user gets WhatsApp (whatsapp_accounts.mode):
//   customer → the user connects THEIR OWN Meta business via Embedded Signup in the WhatsApp tab.
//              Meta bills them. (Original flow.)
//   managed  → the number is added to GREENCALLER's WhatsApp Business Account (META_MANAGED_WABA_ID)
//              through the API right here; the admin verifies it with the SMS / voice code. The
//              user never sees Meta. Meta bills Greencaller; Greencaller bills the user.
//
// Actions:
//   readiness / setup    → Meta app secrets, app reachable, webhook subscribed; plus the managed
//                          WABA (token valid, our app subscribed to it — setup subscribes)
//   list                 → every whatsapp_accounts row + all users with their assigned numbers
//   enable  {userId, phoneNumber, mode?, displayName?}
//                        → grant WhatsApp. mode "managed" also adds the number to our WABA.
//   managed_request_code {userId, method: SMS|VOICE}   → Meta sends the verification code to the number
//   managed_code_hint    {userId}  → a 6-digit code seen in an inbound SMS to that number (if any)
//   managed_verify       {userId, code}                → verify the code, register, go live
//   managed_register     {userId}  → (re)try registration for an already-verified number
//   disable {userId}     → hide the tab (keeps connection data)
//   remove  {userId}     → delete the row (+ token). Does NOT deregister the number at Meta.
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import {
  corsHeaders, json, serviceClient, graph, graphError, digitsOnly, splitE164, profileToRow,
  META_APP_ID, META_APP_SECRET, META_CONFIG_ID, META_WEBHOOK_VERIFY_TOKEN, META_MANAGED_WABA_ID, META_MANAGED_TOKEN, MANAGED_TOKEN_MARKER,
  PHONE_FIELDS, PROFILE_FIELDS, Any,
} from "../_shared/meta-whatsapp.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const WEBHOOK_URL = `${SUPABASE_URL}/functions/v1/meta-whatsapp-webhook`;
const APP_TOKEN = META_APP_ID && META_APP_SECRET ? `${META_APP_ID}|${META_APP_SECRET}` : "";
const WEBHOOK_FIELDS = ["messages", "account_update", "phone_number_name_update"];

async function validateAdminToken(token: string): Promise<boolean> {
  const r = await fetch(
    `${SUPABASE_URL}/rest/v1/admin_sessions?token=eq.${encodeURIComponent(token)}&select=expires_at`,
    { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } },
  );
  if (!r.ok) return false;
  const rows = await r.json();
  return rows?.length > 0 && new Date(rows[0].expires_at) > new Date();
}

// Never hand tokens/session ids to the admin UI.
const publicAccount = (a: Any) => {
  if (!a) return null;
  const { signup_session_id: _s, signup_url: _u, last_otp_code: _o, ...rest } = a;
  return rest;
};

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const token = req.headers.get("x-admin-token");
    if (!token || !(await validateAdminToken(token))) return json({ error: "Invalid or expired admin token" }, 401);

    const admin = serviceClient();
    const body = await req.json();
    const action: string = body.action;

    const loadAccount = async (userId: string) => {
      const { data } = await admin.from("whatsapp_accounts").select("*").eq("user_id", userId).maybeSingle();
      return data as Any;
    };
    const save = async (userId: string, patch: Record<string, unknown>) => {
      const { data } = await admin.from("whatsapp_accounts").update(patch).eq("user_id", userId).select("*").maybeSingle();
      return data as Any;
    };
    const managedReady = () => !!META_MANAGED_WABA_ID && !!META_MANAGED_TOKEN;

    // ── readiness / setup ─────────────────────────────────────────────────
    if (action === "readiness" || action === "setup") {
      const errors: string[] = [];
      const managedErrors: string[] = [];
      const out: Record<string, unknown> = {
        app_id: META_APP_ID || null,
        app_secret: !!META_APP_SECRET,
        config_id: META_CONFIG_ID || null,
        verify_token: !!META_WEBHOOK_VERIFY_TOKEN,
        app_name: null,
        webhook_subscribed: false,
        webhook_fields: [] as string[],
        webhook_url: WEBHOOK_URL,
        managed_waba_id: META_MANAGED_WABA_ID || null,
        managed_token: !!META_MANAGED_TOKEN,
        managed_waba_name: null,
        managed_subscribed: false,
        managed_numbers: 0,
        managed_errors: managedErrors,
        errors,
      };
      if (!META_APP_ID) errors.push("META_APP_ID secret is not set (Meta app dashboard → App ID).");
      if (!META_APP_SECRET) errors.push("META_APP_SECRET secret is not set (Meta app dashboard → App settings → Basic → App secret).");
      if (!META_CONFIG_ID) errors.push("META_CONFIG_ID secret is not set (Meta app → Facebook Login for Business → Configurations → Embedded Signup config ID).");
      if (!META_WEBHOOK_VERIFY_TOKEN) errors.push("META_WEBHOOK_VERIFY_TOKEN secret is not set (any random string; Meta echoes it when verifying the webhook).");

      if (APP_TOKEN) {
        const app = await graph("GET", `/${META_APP_ID}?fields=name,link`, APP_TOKEN);
        if (app.ok) out.app_name = app.data?.name || null;
        else errors.push(`Meta rejected the app credentials: ${graphError(app)}`);

        if (action === "setup") {
          if (!META_WEBHOOK_VERIFY_TOKEN) {
            errors.push("Cannot subscribe the webhook without META_WEBHOOK_VERIFY_TOKEN.");
          } else {
            // Meta calls GET <callback>?hub.challenge=… during this request, so the webhook
            // function must already be deployed.
            const sub = await graph("POST", `/${META_APP_ID}/subscriptions`, APP_TOKEN, {
              object: "whatsapp_business_account",
              callback_url: WEBHOOK_URL,
              verify_token: META_WEBHOOK_VERIFY_TOKEN,
              fields: WEBHOOK_FIELDS,
              include_values: true,
            });
            if (!sub.ok) errors.push(`Webhook subscription failed: ${graphError(sub)}. Is meta-whatsapp-webhook deployed?`);
          }
        }

        const subs = await graph("GET", `/${META_APP_ID}/subscriptions`, APP_TOKEN);
        if (subs.ok) {
          const wa = (subs.data?.data || []).find((s: Any) => s.object === "whatsapp_business_account");
          const fields: string[] = (wa?.fields || []).map((f: Any) => (typeof f === "string" ? f : f?.name)).filter(Boolean);
          out.webhook_fields = fields;
          out.webhook_callback = wa?.callback_url || null;
          out.webhook_subscribed = !!wa && wa.active !== false && fields.includes("messages") && (wa.callback_url || "").startsWith(WEBHOOK_URL);
          if (wa && !out.webhook_subscribed) {
            errors.push(`Webhook is subscribed but points at ${wa.callback_url || "another URL"} or lacks the "messages" field. Run setup.`);
          } else if (!wa) {
            errors.push("The app has no whatsapp_business_account webhook yet. Run setup.");
          }
        } else {
          errors.push(`Could not read webhook subscriptions: ${graphError(subs)}`);
        }
      }
      out.ready = !!META_APP_ID && !!META_APP_SECRET && !!META_CONFIG_ID && !!META_WEBHOOK_VERIFY_TOKEN && !!out.app_name && out.webhook_subscribed === true;

      // Managed WABA (optional: only needed for mode "managed").
      if (!META_MANAGED_WABA_ID) managedErrors.push("META_MANAGED_WABA_ID secret is not set (Business settings → WhatsApp accounts → Greencaller's WABA → ID).");
      if (!META_MANAGED_TOKEN) managedErrors.push("META_MANAGED_TOKEN secret is not set (Business settings → System users → generate token with whatsapp_business_messaging + whatsapp_business_management, assets: that WABA).");
      if (managedReady()) {
        const waba = await graph("GET", `/${META_MANAGED_WABA_ID}?fields=id,name,account_review_status,business_verification_status`, META_MANAGED_TOKEN);
        if (waba.ok) {
          out.managed_waba_name = waba.data?.name || META_MANAGED_WABA_ID;
          out.managed_review_status = waba.data?.account_review_status || null;
        } else managedErrors.push(`Meta rejected the managed token / WABA: ${graphError(waba)}`);

        if (action === "setup" && waba.ok) {
          const sub = await graph("POST", `/${META_MANAGED_WABA_ID}/subscribed_apps`, META_MANAGED_TOKEN);
          if (!sub.ok) managedErrors.push(`Could not subscribe the app to the managed WABA: ${graphError(sub)}`);
        }
        const subs = await graph("GET", `/${META_MANAGED_WABA_ID}/subscribed_apps`, META_MANAGED_TOKEN);
        if (subs.ok) {
          out.managed_subscribed = (subs.data?.data || []).some((s: Any) => String(s?.whatsapp_business_api_data?.id || "") === META_APP_ID);
          if (!out.managed_subscribed) managedErrors.push("Our app is not subscribed to the managed WABA's webhooks yet. Run setup.");
        } else managedErrors.push(`Could not read the managed WABA's subscribed apps: ${graphError(subs)}`);
        const nums = await graph("GET", `/${META_MANAGED_WABA_ID}/phone_numbers?fields=id&limit=200`, META_MANAGED_TOKEN);
        if (nums.ok) out.managed_numbers = (nums.data?.data || []).length;
      }
      out.managed_ready = managedReady() && !!out.managed_waba_name && out.managed_subscribed === true;
      return json(out);
    }

    // ── list ──────────────────────────────────────────────────────────────
    if (action === "list") {
      const [{ data: accounts, error: e1 }, { data: users, error: e2 }, { data: numbers, error: e3 }] = await Promise.all([
        admin.from("whatsapp_accounts").select("*").order("created_at", { ascending: false }),
        admin.from("profiles").select("id, full_name, email, company_name, account_type").order("full_name", { ascending: true }),
        admin.from("phone_numbers").select("phone_number, assigned_to, provider, is_active, company_name").order("phone_number"),
      ]);
      if (e1 || e2 || e3) return json({ error: (e1 || e2 || e3)!.message }, 500);
      // Attach the profile in code: whatsapp_accounts.user_id has two relationships (profiles and
      // whatsapp_secrets), so a PostgREST embed on user_id is ambiguous.
      const byId = new Map((users || []).map((u) => [u.id, u]));
      const withProfiles = (accounts || []).map((a) => ({ ...publicAccount(a), profiles: byId.get(a.user_id) ?? null }));
      return json({ accounts: withProfiles, users: users || [], numbers: numbers || [] });
    }

    // ── managed helpers ───────────────────────────────────────────────────
    /** Make sure the number exists in Greencaller's WABA; store its phone_number_id. */
    const managedAddNumber = async (userId: string, e164: string, displayName: string) => {
      const digits = digitsOnly(e164);
      const list = await graph("GET", `/${META_MANAGED_WABA_ID}/phone_numbers?fields=id,display_phone_number,verified_name,code_verification_status,status&limit=200`, META_MANAGED_TOKEN);
      if (!list.ok) return save(userId, { status: "failed", last_error: `Could not read Greencaller's WhatsApp numbers: ${graphError(list)}` });
      let pn: Any = (list.data?.data || []).find((p: Any) => digitsOnly(p.display_phone_number).endsWith(digits.slice(-9)));
      if (!pn) {
        const parts = splitE164(e164);
        if (!parts) return save(userId, { status: "failed", last_error: `Could not work out the country code of ${e164}.` });
        const add = await graph("POST", `/${META_MANAGED_WABA_ID}/phone_numbers`, META_MANAGED_TOKEN, { cc: parts.cc, phone_number: parts.national, verified_name: displayName });
        if (!add.ok) return save(userId, { status: "failed", last_error: `Meta would not add ${e164} to Greencaller's WhatsApp account: ${graphError(add)}` });
        const read = await graph("GET", `/${add.data.id}?fields=${PHONE_FIELDS}`, META_MANAGED_TOKEN);
        pn = { id: add.data.id, ...(read.ok ? read.data : {}) };
      }
      const verified = pn.code_verification_status === "VERIFIED";
      const { data: sec } = await admin.from("whatsapp_secrets").select("pin").eq("user_id", userId).maybeSingle();
      const pin = sec?.pin && /^\d{6}$/.test(sec.pin) ? sec.pin : String(Math.floor(100000 + Math.random() * 900000));
      await admin.from("whatsapp_secrets").upsert({ user_id: userId, access_token: MANAGED_TOKEN_MARKER, pin, updated_at: new Date().toISOString() });
      return save(userId, {
        status: "connecting", waba_id: META_MANAGED_WABA_ID, phone_number_id: String(pn.id), business_id: null,
        display_name: pn.verified_name || displayName, name_status: pn.name_status || null,
        signup_state: verified ? "VERIFIED" : "CODE_NEEDED", last_error: null,
      });
    };

    /** Register the (verified) number for Cloud API and mark the account connected. */
    const managedFinish = async (account: Any) => {
      const pnid = account.phone_number_id as string;
      const { data: sec } = await admin.from("whatsapp_secrets").select("pin").eq("user_id", account.user_id).maybeSingle();
      const pin = sec?.pin;
      if (!pin) return save(account.user_id, { status: "failed", last_error: "Missing registration PIN. Remove and enable again." });
      await save(account.user_id, { signup_state: "REGISTER_PHONE_NUMBER" });
      const reg = await graph("POST", `/${pnid}/register`, META_MANAGED_TOKEN, { messaging_product: "whatsapp", pin });
      if (!reg.ok) {
        const msg = graphError(reg);
        const hint = /133005|two.?step|pin/i.test(msg)
          ? " The number already has a different two-step PIN. In WhatsApp Manager → Phone numbers → this number → Two-step verification, turn it off, then retry."
          : "";
        return save(account.user_id, { status: "failed", signup_state: "VERIFIED", last_error: `Could not register the number: ${msg}.${hint}` });
      }
      const [pn, prof] = await Promise.all([
        graph("GET", `/${pnid}?fields=${PHONE_FIELDS}`, META_MANAGED_TOKEN),
        graph("GET", `/${pnid}/whatsapp_business_profile?fields=${PROFILE_FIELDS}`, META_MANAGED_TOKEN),
      ]);
      const profile = prof.ok ? prof.data?.data?.[0] : null;
      return save(account.user_id, {
        status: "connected",
        connected_at: new Date().toISOString(),
        connected_phone_number: account.phone_number,
        display_name: pn.ok ? pn.data?.verified_name || account.display_name : account.display_name,
        name_status: pn.ok ? pn.data?.name_status || null : null,
        signup_state: "COMPLETE",
        last_error: null,
        ...(profile ? profileToRow(profile) : {}),
      });
    };

    // ── enable ────────────────────────────────────────────────────────────
    if (action === "enable") {
      const { userId, phoneNumber, mode, displayName } = body as { userId?: string; phoneNumber?: string; mode?: string; displayName?: string };
      if (!userId || !phoneNumber) return json({ error: "userId and phoneNumber are required" }, 400);
      const e164 = phoneNumber.replace(/[^\d+]/g, "");
      if (!/^\+\d{7,15}$/.test(e164)) return json({ error: "phoneNumber must be in E.164 format (e.g. +447700900123)" }, 400);
      if (mode && mode !== "customer" && mode !== "managed") return json({ error: "mode must be customer or managed" }, 400);
      const name = (displayName || "").trim();
      if (mode === "managed") {
        if (!managedReady()) return json({ error: "Managed WhatsApp is not configured: set META_MANAGED_WABA_ID and META_MANAGED_TOKEN, then run setup." }, 400);
        if (name.length < 2) return json({ error: "A display name (the business name customers will see) is required for managed WhatsApp." }, 400);
      }

      const existing = await loadAccount(userId);
      const numberChanged = existing && existing.phone_number && existing.phone_number !== e164;
      const modeChanged = existing && mode && existing.mode !== mode;
      const row: Record<string, unknown> = { user_id: userId, enabled: true, phone_number: e164 };
      if (mode) row.mode = mode;
      if (!existing || numberChanged || modeChanged) {
        Object.assign(row, {
          status: "not_connected", waba_id: null, phone_number_id: null, business_id: null,
          connected_phone_number: null, last_error: null, signup_state: null,
        });
      }
      const { error } = await admin.from("whatsapp_accounts").upsert(row, { onConflict: "user_id" });
      if (error) return json({ error: error.message }, 500);
      // A new number means a fresh token + PIN. A mode switch keeps the PIN: the number may still
      // carry the two-step PIN we set when it was first registered, and re-registering needs it.
      if (numberChanged) await admin.from("whatsapp_secrets").delete().eq("user_id", userId);

      const effectiveMode = mode || existing?.mode || "customer";
      if (effectiveMode === "managed" && (!existing || numberChanged || modeChanged || existing.status !== "connected")) {
        const account = await managedAddNumber(userId, e164, name || existing?.display_name || "");
        // Already verified at Meta (e.g. re-enabling) → finish straight away.
        const final = account?.signup_state === "VERIFIED" ? await managedFinish(account) : account;
        return json({ ok: true, account: publicAccount(final), warnings: [] });
      }
      return json({ ok: true, warnings: [] });
    }

    if (action === "managed_request_code" || action === "managed_code_hint" || action === "managed_verify" || action === "managed_register") {
      const { userId } = body as { userId?: string };
      if (!userId) return json({ error: "userId is required" }, 400);
      if (!managedReady()) return json({ error: "Managed WhatsApp is not configured." }, 400);
      const account = await loadAccount(userId);
      if (!account || account.mode !== "managed") return json({ error: "This user is not on managed WhatsApp." }, 400);
      if (!account.phone_number_id) return json({ error: "The number has not been added to Greencaller's WhatsApp account yet. Enable it again." }, 400);
      const pnid = account.phone_number_id as string;

      if (action === "managed_request_code") {
        const method = String(body.method || "SMS").toUpperCase() === "VOICE" ? "VOICE" : "SMS";
        const r = await graph("POST", `/${pnid}/request_code`, META_MANAGED_TOKEN, { code_method: method, language: "en_GB" });
        if (!r.ok) {
          const current = await save(userId, { last_error: `Meta could not send the code by ${method}: ${graphError(r)}` });
          return json({ error: graphError(r), account: publicAccount(current) }, 502);
        }
        const current = await save(userId, { status: "connecting", signup_state: `CODE_SENT_${method}`, last_error: null });
        return json({ ok: true, account: publicAccount(current) });
      }

      if (action === "managed_code_hint") {
        // If Telnyx delivers the SMS to our inbound-message webhook, the code is already in the DB.
        const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
        const digits = digitsOnly(account.phone_number);
        const { data: rows } = await admin.from("messages").select("message_body, created_at, to_number")
          .eq("direction", "inbound").gte("created_at", since).order("created_at", { ascending: false }).limit(50);
        const hit = (rows || []).find((m: Any) => digitsOnly(m.to_number).endsWith(digits.slice(-9)) && /whatsapp/i.test(m.message_body || "") && /\d{3}[- ]?\d{3}/.test(m.message_body || ""));
        const code = hit ? (hit.message_body.match(/(\d{3})[- ]?(\d{3})/) || []).slice(1).join("") : null;
        return json({ code });
      }

      if (action === "managed_verify") {
        const code = String(body.code || "").replace(/\D/g, "");
        if (code.length !== 6) return json({ error: "Enter the 6-digit code." }, 400);
        const r = await graph("POST", `/${pnid}/verify_code`, META_MANAGED_TOKEN, { code });
        if (!r.ok) {
          const current = await save(userId, { last_error: `Code rejected: ${graphError(r)}` });
          return json({ error: graphError(r), account: publicAccount(current) }, 400);
        }
        await save(userId, { signup_state: "VERIFIED", last_error: null });
        const final = await managedFinish({ ...account, signup_state: "VERIFIED" });
        return json({ ok: true, account: publicAccount(final) });
      }

      // managed_register
      const final = await managedFinish(account);
      return json({ ok: final?.status === "connected", account: publicAccount(final) });
    }

    if (action === "disable") {
      const { userId } = body as { userId?: string };
      if (!userId) return json({ error: "userId is required" }, 400);
      const { error } = await admin.from("whatsapp_accounts").update({ enabled: false }).eq("user_id", userId);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    if (action === "remove") {
      const { userId } = body as { userId?: string };
      if (!userId) return json({ error: "userId is required" }, 400);
      const { error } = await admin.from("whatsapp_accounts").delete().eq("user_id", userId); // secrets cascade
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (e) {
    console.error("admin-whatsapp error:", e);
    return json({ error: e instanceof Error ? e.message : "Unknown error" }, 500);
  }
});
