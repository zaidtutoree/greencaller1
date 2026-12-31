import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { CheckCircle2, Copy, KeyRound, Loader2, MessageCircle, Phone, Power, RefreshCw, Smartphone, Trash2, Wrench, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

interface Readiness {
  ready: boolean;
  app_id: string | null;
  app_secret: boolean;
  config_id: string | null;
  verify_token: boolean;
  app_name: string | null;
  webhook_subscribed: boolean;
  webhook_fields: string[];
  webhook_callback?: string | null;
  webhook_url: string;
  errors: string[];
  // Managed mode (Greencaller's own WABA)
  managed_ready?: boolean;
  managed_waba_id?: string | null;
  managed_token?: boolean;
  managed_waba_name?: string | null;
  managed_subscribed?: boolean;
  managed_numbers?: number;
  managed_errors?: string[];
}
interface UserOpt { id: string; full_name: string | null; email: string | null; company_name: string | null; account_type: string; }
interface NumberRow { phone_number: string; assigned_to: string | null; provider: string; is_active: boolean | null; company_name?: string | null; }
type Mode = "customer" | "managed";
interface Account {
  user_id: string;
  enabled: boolean;
  mode: Mode;
  phone_number: string | null;
  phone_number_id: string | null;
  status: "not_connected" | "connecting" | "connected" | "failed";
  connected_phone_number: string | null;
  waba_id: string | null;
  display_name: string | null;
  name_status: string | null;
  signup_state: string | null;
  last_error: string | null;
  connected_at: string | null;
  profiles?: { id: string; full_name: string | null; email: string | null; company_name: string | null; account_type: string } | null;
}

const STATUS_STYLE: Record<Account["status"], string> = {
  not_connected: "bg-muted text-muted-foreground",
  connecting: "bg-amber-100 text-amber-800",
  connected: "bg-emerald-100 text-emerald-800",
  failed: "bg-destructive/10 text-destructive",
};

const MANAGED_STEP: Record<string, string> = {
  CODE_NEEDED: "Number added to Greencaller's WhatsApp account. Send the verification code.",
  CODE_SENT_SMS: "Code sent by SMS. Enter it to finish.",
  CODE_SENT_VOICE: "Code sent by phone call. Enter it to finish.",
  VERIFIED: "Number verified. Registration pending.",
  REGISTER_PHONE_NUMBER: "Registering with WhatsApp…",
  COMPLETE: "Live",
};

export const WhatsAppAdmin = () => {
  const { toast } = useToast();
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [checking, setChecking] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [users, setUsers] = useState<UserOpt[]>([]);
  const [numbers, setNumbers] = useState<NumberRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyUser, setBusyUser] = useState<string | null>(null);
  const [selUser, setSelUser] = useState("");
  const [selNumber, setSelNumber] = useState("");
  const [customNumber, setCustomNumber] = useState("");
  const [mode, setMode] = useState<Mode>("managed");
  const [displayName, setDisplayName] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<Account | null>(null);

  // Managed verification dialog
  const [verifyFor, setVerifyFor] = useState<Account | null>(null);
  const [code, setCode] = useState("");
  const [verifyBusy, setVerifyBusy] = useState<"sms" | "voice" | "verify" | "hint" | "register" | null>(null);

  const token = () => localStorage.getItem("admin_session_token") || "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = useCallback(async (body: Record<string, unknown>): Promise<any> => {
    const { data, error } = await supabase.functions.invoke("admin-whatsapp", { body, headers: { "x-admin-token": token() } });
    if (error) {
      let msg = error.message;
      try { const j = await (error as { context?: Response }).context?.json(); if (j?.error) msg = j.error; } catch { /* ignore */ }
      throw new Error(msg);
    }
    if (data?.error) throw new Error(data.error);
    return data;
  }, []);

  const load = useCallback(async () => {
    try {
      const d = await call({ action: "list" });
      setAccounts(d.accounts || []);
      setUsers(d.users || []);
      setNumbers(d.numbers || []);
    } catch (e: unknown) {
      toast({ title: "Could not load WhatsApp accounts", description: (e as Error).message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [call, toast]);

  const check = useCallback(async (setup = false) => {
    if (setup) setSettingUp(true);
    else setChecking(true);
    try {
      setReadiness(await call({ action: setup ? "setup" : "readiness" }));
      if (setup) toast({ title: "Setup finished", description: "Webhook subscriptions registered with Meta." });
    } catch (e: unknown) {
      toast({ title: setup ? "Setup failed" : "Readiness check failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setChecking(false);
      setSettingUp(false);
    }
  }, [call, toast]);

  useEffect(() => { load(); check(); }, [load, check]);

  // Keep the verification dialog in step with the latest row after a reload.
  useEffect(() => {
    if (!verifyFor) return;
    const fresh = accounts.find((a) => a.user_id === verifyFor.user_id);
    if (fresh && fresh !== verifyFor) setVerifyFor(fresh);
  }, [accounts, verifyFor]);

  // The user's numbers: assigned directly to them, or shared company numbers (matched by
  // company_name, which is how enterprise accounts get their numbers). Everything else that is
  // active is offered as "other Greencaller numbers" so a spare number can be used for WhatsApp.
  const selUserRow = users.find((u) => u.id === selUser);
  const userNumbers = useMemo(() => {
    if (!selUser) return [] as NumberRow[];
    const company = (selUserRow?.company_name || "").trim().toLowerCase();
    return numbers.filter((n) =>
      n.is_active !== false &&
      (n.assigned_to === selUser || (!!company && (n.company_name || "").trim().toLowerCase() === company)),
    );
  }, [numbers, selUser, selUserRow]);
  const otherNumbers = useMemo(() => {
    if (!selUser) return [] as NumberRow[];
    const inUse = new Set(accounts.map((a) => a.phone_number).filter(Boolean));
    return numbers.filter((n) => n.is_active !== false && !userNumbers.includes(n) && !inUse.has(n.phone_number));
  }, [numbers, selUser, userNumbers, accounts]);
  useEffect(() => {
    setSelNumber(userNumbers[0]?.phone_number || "");
    setCustomNumber("");
    setDisplayName((selUserRow?.company_name || selUserRow?.full_name || "").trim());
  }, [selUser, userNumbers, selUserRow]);

  const enable = async () => {
    const phone = (selNumber === "__custom" ? customNumber : selNumber).trim();
    if (!selUser || !phone) return;
    if (mode === "managed" && displayName.trim().length < 2) {
      toast({ title: "Display name needed", description: "Enter the business name customers will see on WhatsApp.", variant: "destructive" });
      return;
    }
    setBusyUser(selUser);
    try {
      const d = await call({ action: "enable", userId: selUser, phoneNumber: phone, mode, displayName: displayName.trim() });
      const acc = d.account as Account | undefined;
      if (mode === "managed") {
        if (acc?.status === "connected") toast({ title: "WhatsApp is live", description: `${phone} is registered and ready to use.` });
        else if (acc?.status === "failed") toast({ title: "Setup problem", description: acc.last_error || "See the accounts list.", variant: "destructive" });
        else toast({ title: "Number added", description: "Now send the verification code and enter it." });
      } else {
        toast({ title: "WhatsApp enabled", description: d.warnings?.length ? d.warnings.join(" ") : "The user now has a WhatsApp tab and can connect their own Meta business." });
      }
      setSelUser("");
      await load();
      if (mode === "managed" && acc && acc.status !== "connected") { setCode(""); setVerifyFor({ ...acc, profiles: selUserRow ? { ...selUserRow } : null }); }
    } catch (e: unknown) {
      toast({ title: "Could not enable", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusyUser(null);
    }
  };

  // Customer-mode row → managed: same user, same number, keeps the stored PIN and conversations.
  const switchToManaged = async (a: Account) => {
    if (!a.phone_number) return;
    const name = window.prompt("Display name customers will see on WhatsApp", a.display_name || a.profiles?.company_name || "");
    if (name === null) return;
    setBusyUser(a.user_id);
    try {
      const d = await call({ action: "enable", userId: a.user_id, phoneNumber: a.phone_number, mode: "managed", displayName: name.trim() });
      const acc = d.account as Account | undefined;
      await load();
      if (acc?.status === "connected") toast({ title: "Now managed", description: `${a.phone_number} is live in Greencaller's WhatsApp account.` });
      else if (acc?.status === "failed") toast({ title: "Setup problem", description: acc.last_error || "See the accounts list.", variant: "destructive" });
      else if (acc) { toast({ title: "Number added", description: "Now send the verification code and enter it." }); setCode(""); setVerifyFor({ ...acc, profiles: a.profiles }); }
    } catch (e: unknown) {
      toast({ title: "Could not switch", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusyUser(null);
    }
  };

  const toggle = async (a: Account) => {
    setBusyUser(a.user_id);
    try {
      if (a.enabled) await call({ action: "disable", userId: a.user_id });
      else await call({ action: "enable", userId: a.user_id, phoneNumber: a.phone_number, displayName: a.display_name || "" });
      await load();
    } catch (e: unknown) {
      toast({ title: "Update failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusyUser(null);
    }
  };

  const remove = async (a: Account) => {
    setBusyUser(a.user_id);
    try {
      await call({ action: "remove", userId: a.user_id });
      toast({
        title: "Removed",
        description: a.mode === "managed"
          ? "WhatsApp access removed. The number is still in Greencaller's WhatsApp account; delete it in WhatsApp Manager if it won't be reused."
          : "WhatsApp access removed. The number stays registered in the customer's own Meta account.",
      });
      await load();
    } catch (e: unknown) {
      toast({ title: "Remove failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusyUser(null);
    }
  };

  // ── Managed verification steps ─────────────────────────────────────────
  const managedAction = async (kind: "sms" | "voice" | "verify" | "hint" | "register") => {
    if (!verifyFor) return;
    setVerifyBusy(kind);
    try {
      if (kind === "sms" || kind === "voice") {
        await call({ action: "managed_request_code", userId: verifyFor.user_id, method: kind.toUpperCase() });
        toast({ title: "Code sent", description: kind === "sms" ? "Meta has texted the number. Check the user's SMS inbox." : "Meta is calling the number now. Whoever answers hears the code." });
      } else if (kind === "hint") {
        const d = await call({ action: "managed_code_hint", userId: verifyFor.user_id });
        if (d.code) { setCode(d.code); toast({ title: "Code found", description: `Found ${d.code} in a recent SMS to that number.` }); }
        else toast({ title: "No code yet", description: "No SMS with a WhatsApp code has reached Greencaller in the last 15 minutes." });
      } else if (kind === "verify") {
        const d = await call({ action: "managed_verify", userId: verifyFor.user_id, code });
        if (d.account?.status === "connected") { toast({ title: "WhatsApp is live", description: `${verifyFor.phone_number} is ready to use.` }); setVerifyFor(null); }
        else toast({ title: "Verified, but registration failed", description: d.account?.last_error || "Retry registration.", variant: "destructive" });
      } else {
        const d = await call({ action: "managed_register", userId: verifyFor.user_id });
        if (d.ok) { toast({ title: "WhatsApp is live" }); setVerifyFor(null); }
        else toast({ title: "Registration failed", description: d.account?.last_error || "See details.", variant: "destructive" });
      }
      await load();
    } catch (e: unknown) {
      toast({ title: "Failed", description: (e as Error).message, variant: "destructive" });
      await load();
    } finally {
      setVerifyBusy(null);
    }
  };

  const Check = ({ ok, label, detail }: { ok: boolean; label: string; detail?: string | null }) => (
    <div className="flex items-start gap-2 text-sm">
      {ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />}
      <div>
        <div className={cn(!ok && "text-destructive")}>{label}</div>
        {detail && <div className="break-all font-mono text-xs text-muted-foreground">{detail}</div>}
      </div>
    </div>
  );

  const grantable = users.filter((u) => !accounts.some((a) => a.user_id === u.id));
  const managedConfigured = !!readiness?.managed_ready;
  const needsVerification = (a: Account) => a.mode === "managed" && a.enabled && a.status !== "connected" && !!a.phone_number_id;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-100">
          <MessageCircle className="h-5 w-5 text-emerald-700" />
        </div>
        <div>
          <h1 className="text-2xl font-semibold">WhatsApp Business</h1>
          <p className="text-sm text-muted-foreground">
            Grant users a WhatsApp tab on one of their numbers. <strong>Managed</strong> numbers live in Greencaller&apos;s own WhatsApp account (we verify them here, Meta bills Greencaller, the user just pays their subscription).
            <strong> Customer</strong> numbers are connected by the user to their own Meta business; Meta bills them.
          </p>
        </div>
      </div>

      {/* Readiness */}
      <Card>
        <CardContent className="p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-semibold">Meta app readiness</h2>
              <p className="text-xs text-muted-foreground">Everything below must be green before users can connect. Secrets are set in Supabase → Edge Functions → Secrets.</p>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => check(false)} disabled={checking}>
                {checking ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-1.5 h-4 w-4" />} Re-check
              </Button>
              <Button size="sm" onClick={() => check(true)} disabled={settingUp || !readiness?.app_id || !readiness?.app_secret || !readiness?.verify_token}>
                {settingUp ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Wrench className="mr-1.5 h-4 w-4" />} Run setup
              </Button>
            </div>
          </div>
          {!readiness ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Checking…</div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              <Check ok={!!readiness.app_id} label="META_APP_ID secret set" detail={readiness.app_id} />
              <Check ok={readiness.app_secret} label="META_APP_SECRET secret set" />
              <Check ok={!!readiness.config_id} label="META_CONFIG_ID secret set (Embedded Signup configuration)" detail={readiness.config_id} />
              <Check ok={readiness.verify_token} label="META_WEBHOOK_VERIFY_TOKEN secret set" />
              <Check ok={!!readiness.app_name} label="Meta accepts the app credentials" detail={readiness.app_name ? `app "${readiness.app_name}"` : null} />
              <Check ok={readiness.webhook_subscribed} label="Webhook subscribed for WhatsApp messages" detail={readiness.webhook_fields.length ? readiness.webhook_fields.join(", ") : null} />
              <div className="flex items-start gap-2 text-sm md:col-span-2">
                <Copy className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer text-muted-foreground" onClick={() => navigator.clipboard.writeText(readiness.webhook_url)} />
                <div>
                  <div>Webhook URL (Run setup registers it; or paste it in the Meta app under WhatsApp → Configuration)</div>
                  <div className="break-all font-mono text-xs text-muted-foreground">{readiness.webhook_url}</div>
                </div>
              </div>
              {readiness.errors.length > 0 && (
                <ul className="md:col-span-2 list-disc space-y-1 rounded-md bg-destructive/5 p-3 pl-7 text-xs text-destructive">
                  {readiness.errors.map((e, i) => <li key={i}>{e}</li>)}
                </ul>
              )}

              <div className="md:col-span-2 mt-2 border-t pt-3">
                <div className="mb-2 text-sm font-medium">Managed WhatsApp (Greencaller&apos;s own WhatsApp Business Account)</div>
                <div className="grid gap-3 md:grid-cols-2">
                  <Check ok={!!readiness.managed_waba_id} label="META_MANAGED_WABA_ID secret set" detail={readiness.managed_waba_id} />
                  <Check ok={!!readiness.managed_token} label="META_MANAGED_TOKEN secret set (system user token)" />
                  <Check ok={!!readiness.managed_waba_name} label="Meta accepts the managed token" detail={readiness.managed_waba_name ? `WABA "${readiness.managed_waba_name}" · ${readiness.managed_numbers ?? 0} number(s)` : null} />
                  <Check ok={!!readiness.managed_subscribed} label="App subscribed to the managed WABA's webhooks" />
                  {(readiness.managed_errors || []).length > 0 && (
                    <ul className="md:col-span-2 list-disc space-y-1 rounded-md bg-amber-50 p-3 pl-7 text-xs text-amber-900">
                      {readiness.managed_errors!.map((e, i) => <li key={i}>{e}</li>)}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Grant */}
      <Card>
        <CardContent className="p-5">
          <h2 className="mb-3 font-semibold">Give a user WhatsApp</h2>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label>User</Label>
              <Select value={selUser} onValueChange={setSelUser}>
                <SelectTrigger><SelectValue placeholder="Choose a user" /></SelectTrigger>
                <SelectContent>
                  {grantable.map((u) => (
                    <SelectItem key={u.id} value={u.id}>
                      {u.full_name || u.email} <span className="text-muted-foreground">· {u.company_name || u.account_type}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Number to use for WhatsApp</Label>
              <Select value={selNumber} onValueChange={setSelNumber} disabled={!selUser}>
                <SelectTrigger><SelectValue placeholder={selUser ? "Choose a number" : "Pick a user first"} /></SelectTrigger>
                <SelectContent>
                  {userNumbers.length > 0 && (
                    <SelectGroup>
                      <SelectLabel>{selUserRow?.full_name || selUserRow?.email || "User"}'s numbers</SelectLabel>
                      {userNumbers.map((n) => (
                        <SelectItem key={n.phone_number} value={n.phone_number}>
                          {n.phone_number} <span className="text-muted-foreground">· {n.assigned_to === selUser ? "assigned" : "company"}</span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  )}
                  {otherNumbers.length > 0 && (
                    <SelectGroup>
                      <SelectLabel>Other Greencaller numbers</SelectLabel>
                      {otherNumbers.map((n) => (
                        <SelectItem key={n.phone_number} value={n.phone_number}>
                          {n.phone_number} <span className="text-muted-foreground">· {n.assigned_to ? "assigned to someone else" : n.company_name ? n.company_name : "unassigned"}</span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  )}
                  <SelectItem value="__custom">Other number (not in Greencaller)…</SelectItem>
                </SelectContent>
              </Select>
              {selNumber === "__custom" && (
                <Input value={customNumber} onChange={(e) => setCustomNumber(e.target.value)} placeholder="+447700900123" />
              )}
            </div>
            <div className="space-y-1.5">
              <Label>Setup</Label>
              <Select value={mode} onValueChange={(v) => setMode(v as Mode)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="managed">Managed by Greencaller{managedConfigured ? "" : " (not configured yet)"}</SelectItem>
                  <SelectItem value="customer">Customer connects their own Meta business</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {mode === "managed"
                  ? "Number goes into Greencaller's WhatsApp account. You verify it here with the SMS or voice code; the user sees it as ready."
                  : "The user opens the WhatsApp tab and signs in to their own Facebook business. Meta bills them."}
              </p>
            </div>
            {mode === "managed" && (
              <div className="space-y-1.5">
                <Label>Display name (what customers see on WhatsApp)</Label>
                <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="e.g. Chiro One Clinic" maxLength={75} />
                <p className="text-xs text-muted-foreground">Meta reviews display names; use the business&apos;s real name as it appears on its website.</p>
              </div>
            )}
          </div>
          <div className="mt-3 flex items-center gap-3">
            <Button onClick={enable} disabled={!selUser || !(selNumber === "__custom" ? customNumber : selNumber) || busyUser === selUser || (mode === "managed" && !managedConfigured)}>
              {busyUser === selUser ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <MessageCircle className="mr-1.5 h-4 w-4" />} {mode === "managed" ? "Add number & enable" : "Enable"}
            </Button>
            <p className="text-xs text-muted-foreground">The number must not already be on a personal WhatsApp or WhatsApp Business app.</p>
          </div>
        </CardContent>
      </Card>

      {/* Accounts */}
      <Card>
        <CardContent className="p-0">
          <div className="flex items-center justify-between border-b px-5 py-3">
            <h2 className="font-semibold">WhatsApp accounts</h2>
            <Button size="sm" variant="ghost" onClick={load}><RefreshCw className="h-4 w-4" /></Button>
          </div>
          {loading ? (
            <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
          ) : accounts.length === 0 ? (
            <p className="px-5 py-10 text-center text-sm text-muted-foreground">No users have WhatsApp yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-5 py-2 font-medium">User</th>
                  <th className="px-3 py-2 font-medium">Number</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Details</th>
                  <th className="px-3 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.user_id} className={cn("border-t", !a.enabled && "opacity-60")}>
                    <td className="px-5 py-3">
                      <div className="font-medium">{a.profiles?.full_name || a.profiles?.email || a.user_id}</div>
                      <div className="text-xs text-muted-foreground">{a.profiles?.email}{a.profiles?.company_name ? ` · ${a.profiles.company_name}` : ""}</div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="font-mono text-xs">{a.phone_number}</div>
                      <Badge variant="outline" className="mt-1 font-normal text-[10px]">{a.mode === "managed" ? "managed" : "customer's Meta"}</Badge>
                    </td>
                    <td className="px-3 py-3">
                      <Badge className={cn("font-normal", STATUS_STYLE[a.status])} variant="secondary">
                        {a.enabled ? a.status.replace("_", " ") : "disabled"}
                      </Badge>
                    </td>
                    <td className="max-w-xs px-3 py-3 text-xs text-muted-foreground">
                      {a.status === "connected" && <div>{a.display_name ? `${a.display_name} · ` : ""}{a.mode === "managed" ? `name ${(a.name_status || "pending").toLowerCase().replace(/_/g, " ")}` : `WABA ${a.waba_id}`}</div>}
                      {a.status === "connecting" && <div>{a.mode === "managed" ? MANAGED_STEP[a.signup_state || ""] || a.signup_state : `Step: ${a.signup_state || "waiting for Meta"}`}</div>}
                      {a.last_error && <div className="text-destructive">{a.last_error}</div>}
                    </td>
                    <td className="px-3 py-3 text-right whitespace-nowrap">
                      {a.mode !== "managed" && a.enabled && managedConfigured && (
                        <Button size="sm" variant="outline" className="mr-1" onClick={() => switchToManaged(a)} disabled={busyUser === a.user_id} title="Move this number into Greencaller's WhatsApp account">
                          Switch to managed
                        </Button>
                      )}
                      {needsVerification(a) && (
                        <Button size="sm" variant="outline" className="mr-1" onClick={() => { setCode(""); setVerifyFor(a); }} disabled={busyUser === a.user_id}>
                          <KeyRound className="mr-1.5 h-4 w-4" /> Verify
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => toggle(a)} disabled={busyUser === a.user_id} title={a.enabled ? "Disable (hide tab)" : "Enable"}>
                        {busyUser === a.user_id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Power className={cn("h-4 w-4", a.enabled ? "text-emerald-600" : "text-muted-foreground")} />}
                      </Button>
                      <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setConfirmRemove(a)} disabled={busyUser === a.user_id}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      {/* Managed verification */}
      <Dialog open={!!verifyFor} onOpenChange={(o) => { if (!o) setVerifyFor(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Verify {verifyFor?.phone_number} with WhatsApp</DialogTitle>
            <DialogDescription>
              Meta sends a 6-digit code to the number. By SMS it lands in the user&apos;s Greencaller inbox (if the number receives texts); by call it rings the number and reads the code out, so the user needs to answer it in Greencaller.
            </DialogDescription>
          </DialogHeader>
          {verifyFor && (
            <div className="space-y-4">
              <div className="rounded-md bg-muted/50 p-3 text-xs">
                <div><span className="text-muted-foreground">Display name:</span> {verifyFor.display_name || "—"}</div>
                <div><span className="text-muted-foreground">Step:</span> {MANAGED_STEP[verifyFor.signup_state || ""] || verifyFor.signup_state || "—"}</div>
                {verifyFor.last_error && <div className="mt-1 text-destructive">{verifyFor.last_error}</div>}
              </div>

              {verifyFor.signup_state === "VERIFIED" || verifyFor.signup_state === "REGISTER_PHONE_NUMBER" ? (
                <Button onClick={() => managedAction("register")} disabled={!!verifyBusy} className="w-full">
                  {verifyBusy === "register" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-1.5 h-4 w-4" />} Retry registration
                </Button>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <Button variant="outline" onClick={() => managedAction("sms")} disabled={!!verifyBusy}>
                      {verifyBusy === "sms" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Smartphone className="mr-1.5 h-4 w-4" />} Send code by SMS
                    </Button>
                    <Button variant="outline" onClick={() => managedAction("voice")} disabled={!!verifyBusy}>
                      {verifyBusy === "voice" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Phone className="mr-1.5 h-4 w-4" />} Send code by call
                    </Button>
                  </div>
                  <div className="space-y-1.5">
                    <Label>Verification code</Label>
                    <div className="flex gap-2">
                      <Input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="123456" inputMode="numeric" className="font-mono text-lg tracking-widest" />
                      <Button variant="ghost" onClick={() => managedAction("hint")} disabled={!!verifyBusy} title="Look for the code in SMS received by Greencaller">
                        {verifyBusy === "hint" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">Meta allows a few attempts; request a new code if it expires (about 10 minutes).</p>
                  </div>
                </>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setVerifyFor(null)}>Later</Button>
            {verifyFor && verifyFor.signup_state !== "VERIFIED" && verifyFor.signup_state !== "REGISTER_PHONE_NUMBER" && (
              <Button onClick={() => managedAction("verify")} disabled={code.length !== 6 || !!verifyBusy} className="bg-emerald-600 hover:bg-emerald-700">
                {verifyBusy === "verify" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-1.5 h-4 w-4" />} Verify & go live
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmRemove} onOpenChange={(o) => !o && setConfirmRemove(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove WhatsApp access?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmRemove?.profiles?.full_name || confirmRemove?.profiles?.email} will lose the WhatsApp tab and their connection record here.
              Their conversations stay in the database. {confirmRemove?.mode === "managed" ? "The number stays in Greencaller's WhatsApp account." : "The number is not deregistered from Meta."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={() => { if (confirmRemove) remove(confirmRemove); setConfirmRemove(null); }}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
