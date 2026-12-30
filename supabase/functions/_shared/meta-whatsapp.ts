// Shared helpers for the WhatsApp (Meta Cloud API) edge functions.
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.81.1?target=deno";

export const GRAPH_VERSION = "v21.0";
export const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

export const META_APP_ID = Deno.env.get("META_APP_ID") || "";
export const META_APP_SECRET = Deno.env.get("META_APP_SECRET") || "";
export const META_CONFIG_ID = Deno.env.get("META_CONFIG_ID") || "";
export const META_WEBHOOK_VERIFY_TOKEN = Deno.env.get("META_WEBHOOK_VERIFY_TOKEN") || "";
// Managed mode: Greencaller-owned WhatsApp Business Account + a permanent system-user token
// (Business settings → System users → generate token with whatsapp_business_messaging and
// whatsapp_business_management, assets: that WABA). Customer numbers are added to this WABA.
export const META_MANAGED_WABA_ID = Deno.env.get("META_MANAGED_WABA_ID") || "";
export const META_MANAGED_TOKEN = Deno.env.get("META_MANAGED_TOKEN") || "";
/** Stored in whatsapp_secrets.access_token for managed rows; resolved to META_MANAGED_TOKEN at call time. */
export const MANAGED_TOKEN_MARKER = "managed";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-token",
};
export const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...corsHeaders, "Content-Type": "application/json" } });

export const serviceClient = (): SupabaseClient =>
  createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// deno-lint-ignore no-explicit-any
export type Any = any;
export interface GraphResult { ok: boolean; status: number; data: Any }

/** Call the Graph API. `token` is a business token (per customer) or an app token (`id|secret`). */
export async function graph(method: string, path: string, token: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<GraphResult> {
  const r = await fetch(`${GRAPH}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body && !(body instanceof FormData) && !(body instanceof Uint8Array) ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : body instanceof FormData || body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
  });
  const text = await r.text();
  let data: Any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { ok: r.ok, status: r.status, data };
}

/** Human-readable Graph error. */
export const graphError = (res: GraphResult): string => {
  const e = res.data?.error;
  if (!e) return `Meta HTTP ${res.status}`;
  const details = e.error_data?.details ? ` ${e.error_data.details}` : "";
  const user = e.error_user_msg ? ` ${e.error_user_msg}` : "";
  return `${e.message || "Meta error"}${details}${user}${e.code ? ` (code ${e.code})` : ""}`;
};

/** Meta's token-invalid family (190 / 102) → the customer must reconnect. */
export const isAuthError = (res: GraphResult) => {
  const c = res.data?.error?.code;
  return res.status === 401 || c === 190 || c === 102;
};

/** Phone numbers from Meta arrive as digits without "+"; normalise to E.164. */
export const toE164 = (raw: unknown): string | null => {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let s = raw.replace(/[^\d+]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (!s.startsWith("+")) s = "+" + s;
  return /^\+\d{7,15}$/.test(s) ? s : null;
};
export const digitsOnly = (s: string | null | undefined) => (s || "").replace(/\D/g, "");

// Country calling codes Meta needs split out when adding a number to a WABA (longest match wins).
const CALLING_CODES = new Set([
  "1", "7", "20", "27", "30", "31", "32", "33", "34", "36", "39", "40", "41", "43", "44", "45", "46", "47", "48", "49",
  "51", "52", "53", "54", "55", "56", "57", "58", "60", "61", "62", "63", "64", "65", "66", "81", "82", "84", "86", "90", "91", "92", "93", "94", "95", "98",
  "212", "213", "216", "218", "220", "221", "233", "234", "251", "254", "255", "256", "260", "263", "264", "265", "267",
  "351", "352", "353", "354", "355", "356", "357", "358", "359", "370", "371", "372", "373", "374", "375", "376", "377", "378", "380", "381", "382", "385", "386", "387", "389",
  "420", "421", "423", "852", "853", "855", "856", "880", "886", "960", "961", "962", "963", "964", "965", "966", "967", "968", "970", "971", "972", "973", "974", "975", "976", "977", "992", "993", "994", "995", "996", "998",
]);
/** "+443301900213" → { cc: "44", national: "3301900213" }; null if the prefix is unknown. */
export const splitE164 = (e164: string): { cc: string; national: string } | null => {
  const d = digitsOnly(e164);
  for (const len of [3, 2, 1]) {
    const cc = d.slice(0, len);
    if (CALLING_CODES.has(cc) && d.length > len) return { cc, national: d.slice(len) };
  }
  return null;
};

export interface AccountRow {
  user_id: string;
  enabled: boolean;
  phone_number: string | null;
  status: string;
  waba_id: string | null;
  phone_number_id: string | null;
  business_id: string | null;
  connected_phone_number: string | null;
  display_name: string | null;
  [k: string]: unknown;
}

export async function loadSecrets(admin: SupabaseClient, userId: string): Promise<{ access_token: string | null; pin: string | null }> {
  const { data } = await admin.from("whatsapp_secrets").select("access_token, pin").eq("user_id", userId).maybeSingle();
  const stored = data?.access_token ?? null;
  // Managed numbers share Greencaller's system-user token, which lives only in the secrets store.
  const access_token = stored === MANAGED_TOKEN_MARKER ? (META_MANAGED_TOKEN || null) : stored;
  return { access_token, pin: data?.pin ?? null };
}

/** Map Meta's business profile object onto our whatsapp_accounts columns. */
export const profileToRow = (p: Any) => ({
  profile_photo_url: p?.profile_picture_url ?? null,
  about: p?.about ?? null,
  description: p?.description ?? null,
  category: p?.vertical ?? null,
  email: p?.email ?? null,
  website: Array.isArray(p?.websites) && p.websites.length ? String(p.websites[0]) : null,
  address: p?.address ?? null,
});

export const PROFILE_FIELDS = "about,address,description,email,profile_picture_url,websites,vertical";
export const PHONE_FIELDS = "verified_name,display_phone_number,quality_rating,code_verification_status,name_status,new_display_name,new_name_status,status";

/**
 * Download a Meta media id into the private storage bucket. Returns the storage path or null.
 * Meta's media URLs expire after 5 minutes, so we copy the bytes while the webhook is fresh.
 */
export async function copyMediaToStorage(
  admin: SupabaseClient, token: string, userId: string, mediaId: string, phoneNumberId: string, mime: string | null, fileHint: string,
): Promise<string | null> {
  try {
    const meta = await graph("GET", `/${encodeURIComponent(mediaId)}?phone_number_id=${encodeURIComponent(phoneNumberId)}`, token);
    const url: string | undefined = meta.ok ? meta.data?.url : undefined;
    if (!url) { console.warn("media url lookup failed", graphError(meta)); return null; }
    const bin = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!bin.ok) { console.warn("media download failed", bin.status); return null; }
    const bytes = new Uint8Array(await bin.arrayBuffer());
    const contentType = mime || bin.headers.get("content-type") || "application/octet-stream";
    const ext = extFromMime(contentType) || "bin";
    const path = `${userId}/${fileHint.replace(/[^A-Za-z0-9_.-]/g, "_")}.${ext}`;
    const { error } = await admin.storage.from("whatsapp-media").upload(path, bytes, { contentType, upsert: true });
    if (error) { console.warn("storage upload failed", error.message); return null; }
    return path;
  } catch (e) {
    console.warn("copyMediaToStorage error", e);
    return null;
  }
}

export const extFromMime = (mime: string): string | null => {
  const m = mime.split(";")[0].trim().toLowerCase();
  const map: Record<string, string> = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "video/mp4": "mp4", "video/3gpp": "3gp", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr",
    "application/pdf": "pdf", "text/plain": "txt",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/msword": "doc", "application/vnd.ms-excel": "xls",
  };
  return map[m] || null;
};
