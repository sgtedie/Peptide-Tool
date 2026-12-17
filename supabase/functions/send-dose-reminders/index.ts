// Freedom Vial: dose reminder push notifications
//  GET            -> { publicKey }  (creates the web-push keys on first run)
//  POST + x-cron-secret            -> send any reminders that are due (called every 5 min by pg_cron)
//  POST + user JWT, {"test": true} -> send a test notification to that user's devices
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const supa = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function getKeys() {
  const { data } = await supa.from("push_config").select("key,value").in("key", ["vapid_public", "vapid_private"]);
  let pub = data?.find((r) => r.key === "vapid_public")?.value;
  let priv = data?.find((r) => r.key === "vapid_private")?.value;
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    // ignoreDuplicates so two first-time calls can't end up with different keys
    await supa.from("push_config").upsert(
      [{ key: "vapid_public", value: k.publicKey }, { key: "vapid_private", value: k.privateKey }],
      { onConflict: "key", ignoreDuplicates: true },
    );
    const again = await supa.from("push_config").select("key,value").in("key", ["vapid_public", "vapid_private"]);
    pub = again.data!.find((r) => r.key === "vapid_public")!.value;
    priv = again.data!.find((r) => r.key === "vapid_private")!.value;
  }
  webpush.setVapidDetails("https://freedomvial.com", pub!, priv!);
  return pub!;
}

// ── schedule logic (mirrors the app) ──
type Peptide = {
  id: number; name: string; dose: number; units?: number | null; timing: "AM" | "PM" | "BOTH";
  cycle: { type: string; on?: number; off?: number; days?: number[] }; displayUnit?: string; cycleStart?: string | null;
};
const toDate = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const daysBetween = (a: string, b: string) => Math.round((toDate(b).getTime() - toDate(a).getTime()) / 86400000);

function isDue(p: Peptide, dateStr: string, slot: "AM" | "PM") {
  if (!(p.timing === slot || p.timing === "BOTH")) return false;
  const c = p.cycle || { type: "always" };
  let idx = 0;
  if (p.cycleStart) { idx = daysBetween(p.cycleStart, dateStr); if (idx < 0) return false; }
  const dow = toDate(dateStr).getUTCDay();
  switch (c.type) {
    case "always": return true;
    case "5on2off": return idx % 7 < 5;
    case "monfri": return dow >= 1 && dow <= 5;
    case "custom": { const per = (c.on || 0) + (c.off || 0); return per > 0 ? idx % per < (c.on || 0) : true; }
    case "weekly": return (c.days || []).includes(dow);
    default: return false;
  }
}
function fmtDose(p: Peptide) {
  const mcg = p.displayUnit === "mcg";
  const v = mcg ? Math.round(p.dose * 1000) : parseFloat(p.dose.toFixed(3));
  const u = p.units != null ? ` (${parseFloat(Number(p.units).toFixed(1))} units)` : "";
  return `${v} ${mcg ? "mcg" : "mg"}${u}`;
}
function localNow(tz: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}
const toMin = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };

async function send(sub: { id: string; endpoint: string; p256dh: string; auth: string }, payload: unknown) {
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), { TTL: 3600 });
    return "sent";
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code === 404 || code === 410) { await supa.from("push_subscriptions").delete().eq("id", sub.id); return "expired"; }
    console.error("push error", code, (e as Error).message);
    return "error";
  }
}

async function sweep() {
  const { data: subs } = await supa.from("push_subscriptions").select("*");
  const stats = { checked: 0, sent: 0, nothingDue: 0, expired: 0, errors: 0 };
  const userCache = new Map<string, { profiles: { id: string; name: string; is_default: boolean }[]; stacks: Map<string, Peptide[]> }>();

  for (const sub of subs || []) {
    let now;
    try { now = localNow(sub.tz); } catch { now = localNow("America/Denver"); }
    for (const slot of ["AM", "PM"] as const) {
      const start = toMin(slot === "AM" ? sub.am_time : sub.pm_time);
      if (now.minutes < start || now.minutes >= start + 60) continue;   // within an hour after the chosen time
      stats.checked++;
      // Claim this reminder first so overlapping runs never double-send
      const { error: claimErr } = await supa.from("push_sent").insert({ subscription_id: sub.id, local_date: now.date, slot });
      if (claimErr) continue;   // already handled

      if (!userCache.has(sub.user_id)) {
        const [{ data: profiles }, { data: stacks }] = await Promise.all([
          supa.from("profiles").select("id,name,is_default").eq("user_id", sub.user_id).order("created_at"),
          supa.from("peptide_stacks").select("profile_id,peptides").eq("user_id", sub.user_id),
        ]);
        userCache.set(sub.user_id, { profiles: profiles || [], stacks: new Map((stacks || []).map((s) => [s.profile_id, s.peptides || []])) });
      }
      const u = userCache.get(sub.user_id)!;
      const { data: logs } = await supa.from("dose_log").select("profile_id,peptide_id,slot")
        .eq("user_id", sub.user_id).eq("dose_date", now.date).eq("slot", slot);
      const taken = new Set((logs || []).map((l) => `${l.profile_id}|${l.peptide_id}`));

      const lines: string[] = [];
      for (const prof of u.profiles) {
        const due = (u.stacks.get(prof.id) || []).filter((p) => isDue(p, now.date, slot) && !taken.has(`${prof.id}|${p.id}`));
        const prefix = u.profiles.length > 1 && !prof.is_default ? `${prof.name}: ` : "";
        due.forEach((p) => lines.push(`${prefix}${p.name} · ${fmtDose(p)}`));
      }
      if (!lines.length) { stats.nothingDue++; continue; }

      const r = await send(sub, {
        title: slot === "AM" ? "☀️ Morning dose" : "🌙 Evening dose",
        body: lines.join("\n"),
        tag: `fv-${now.date}-${slot}`,
        url: "/?tab=today",
      });
      if (r === "sent") stats.sent++; else if (r === "expired") stats.expired++; else stats.errors++;
    }
  }
  return stats;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const publicKey = await getKeys();
    if (req.method === "GET") return json({ publicKey });

    const cronSecret = req.headers.get("x-cron-secret");
    if (cronSecret) {
      const { data: expected } = await supa.rpc("get_push_cron_secret");
      if (!expected || cronSecret !== expected) return json({ error: "forbidden" }, 403);
      return json(await sweep());
    }

    // Test notification for the signed-in user
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: { user } } = await supa.auth.getUser(token);
    if (!user) return json({ error: "sign in required" }, 401);
    const { data: subs } = await supa.from("push_subscriptions").select("*").eq("user_id", user.id);
    if (!subs?.length) return json({ error: "no devices registered" }, 404);
    const results = [];
    for (const s of subs) {
      results.push(await send(s, { title: "✅ Notifications are on", body: "Freedom Vial will remind you when doses are due.", tag: "fv-test", url: "/?tab=today" }));
    }
    return json({ devices: subs.length, results });
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message }, 500);
  }
});
