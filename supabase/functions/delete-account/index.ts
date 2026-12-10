// Deletes the signed-in person's account. Every table's rows go with it
// (on delete cascade). The caller is identified by their own access token;
// the deletion itself needs the service role, which only this function holds.
import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const ALLOWED = /^(https:\/\/eladnizri\.github\.io|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;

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

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) return reply(401, { error: "bad token" });

  const { error: delErr } = await admin.auth.admin.deleteUser(data.user.id);
  if (delErr) {
    console.error("delete-account: failed", delErr.status ?? "");
    return reply(500, { error: "delete failed" });
  }
  console.log("delete-account: one account deleted");
  return reply(200, { ok: true });
});
