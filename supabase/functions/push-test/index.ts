// "Send a test notification" from settings: one message to the signed-in
// person's devices (or only the device that asked), through the same sender
// the alert run uses. Answers how each device's push service replied, so the
// app can say whether it worked.
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
import { loadVapid, sendToUser } from "./push.js";

const ALLOWED = /^(https:\/\/eladnizri\.github\.io|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
const CONTACT = "https://eladnizri.github.io/Trader/";

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": ALLOWED.test(origin) ? origin : "https://eladnizri.github.io",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

Deno.serve(async (req) => {
  const headers = cors(req);
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json" } });

  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return reply(405, { error: "method" });

  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return reply(401, { error: "no token" });
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) return reply(401, { error: "bad token" });

  let body: any = {};
  try { body = await req.json(); } catch (_e) { body = {}; }
  const endpoint = typeof body.endpoint === "string" ? body.endpoint : undefined;
  // A symbol makes the test open that chart when tapped, as a real alert does.
  const sym = typeof body.symbol === "string" && /^[A-Z0-9.\-]{1,12}$/.test(body.symbol) ? body.symbol : "";

  const vapid = await loadVapid(db, CONTACT);
  const out = await sendToUser(db, data.user.id, {
    title: "סווינג פלוס",
    body: sym ? `התראת בדיקה: ההתראות מגיעות למכשיר הזה. לחיצה כאן פותחת את הגרף של ${sym}.`
      : "התראת בדיקה: ההתראות מגיעות למכשיר הזה.",
    tag: "test",
    url: sym ? "./?s=" + sym : "./",
  }, vapid, endpoint);
  console.log("push-test", JSON.stringify({ devices: out.devices, sent: out.sent, failed: out.failed, gone: out.gone,
    statuses: out.results.map((r: any) => r.status) }));
  return reply(200, { devices: out.devices, sent: out.sent, failed: out.failed, gone: out.gone,
    results: out.results.map((r: any) => ({ status: r.status, ok: r.ok, gone: r.gone })) });
});
