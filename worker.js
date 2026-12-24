// Fruit Grades server: Plus checkout, subscription management and Stripe webhooks.
// Secrets live in Cloudflare, never here: STRIPE_KEY, STRIPE_WEBHOOK_SECRET, SUPABASE_SECRET.
// Plain settings: PRICE_MONTH and PRICE_YEAR (live price IDs).
// Free Plus code, also set in Cloudflare: FREE_CODE (8 or more letters and numbers; remove it to stop new uses).
// Optional: FREE_DAYS (how long it lasts, 90 if not set) and FREE_MAX (how many people can use it, 25 if not set).
const SB_URL = "https://coafghwyhdhtefzmldbb.supabase.co";
const SB_PUBLIC = "sb_publishable_NJ0V1gJIO5j8AwfZ5h-wmA__NPxqQso";
const PLANS = { month: { cents: 550, env: "PRICE_MONTH" }, year: { cents: 3600, env: "PRICE_YEAR" } };
const TAX_CODE = "txcd_10103000"; // software as a service, personal use
const DAY = 86400;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const isTest = env => /^(sk|rk)_test_/.test(env.STRIPE_KEY || "");
function mode(env) {
  
if (!env.STRIPE_KEY || !env.STRIPE_WEBHOOK_SECRET || !env.SUPABASE_SECRET) return "off";
  
if (isTest(env)) return "test";
  
return env.PRICE_MONTH && env.PRICE_YEAR ? "live" : "off";
}
async function stripe(env, method, path, params) {
  
const r = await fetch((env.STRIPE_API || "https://api.stripe.com") + "/v1/" + path, {
    
method,
    
headers: { authorization: "Bearer " + env.STRIPE_KEY, "stripe-version": "2025-03-31.basil", ...(params ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    
body: params ? new URLSearchParams(params).toString() : undefined
  
});
  
const body = await r.json().catch(() => ({}));
  
if (!r.ok) {
    
const e = new Error("stripe " + r.status + " " + ((body.error && body.error.message) || ""));
    
e.param = body.error && body.error.param;
    
e.code = body.error && body.error.code;
    
throw e;
  
}
  
return body;
}
async function db(env, method, query, body, table = "plus") {
  
const key = env.SUPABASE_SECRET;
  
const r = await fetch((env.SUPABASE_URL || SB_URL) + "/rest/v1/" + table + query, {
    
method,
    
headers: { apikey: key, ...(key.startsWith("eyJ") ? { authorization: "Bearer " + key } : {}), "content-type": "application/json", prefer: "resolution=merge-duplicates,return=minimal" },
    
body: body ? JSON.stringify(body) : undefined
  
});
  
if (!r.ok) throw new Error("database " + r.status + " " + (await r.text()).slice(0, 200));
  
return method === "GET" ? r.json() : null;
}
const getPlus = async (env, uid) => (await db(env, "GET", "?select=*&user_id=eq." + encodeURIComponent(uid)))[0] || null;
const hasPlus = row => !!row && (row.status === "active" || row.status === "canceling") && (!row.renews_at || Date.parse(row.renews_at) > Date.now());
// The signed-in person, checked with Supabase
async function whoIs(req, env) {
  
const auth = req.headers.get("authorization") || "";
  
if (!/^Bearer ./.test(auth)) return null;
  
const r = await fetch((env.SUPABASE_URL || SB_URL) + "/auth/v1/user", { headers: { apikey: SB_PUBLIC, authorization: auth } });
  
if (!r.ok) return null;
  
const u = await r.json();
  
return u && u.id ? u : null;
}
async function checkout(req, env, origin) {
  
if (mode(env) === "off") return json(503, { error: "off" });
  
const user = await whoIs(req, env);
  
if (!user) return json(401, { error: "signin" });
  
const plan = ((await req.json().catch(() => null)) || {}).plan;
  
if (!Object.hasOwn(PLANS, plan)) return json(400, { error: "plan" });
  
const row = await getPlus(env, user.id);
  
if (hasPlus(row) && row.provider !== "code") return json(409, { error: "already" }); // free code users can still subscribe
  
const P = PLANS[plan];
  
const p = {
    
mode: "subscription",
    
"managed_payments[enabled]": "true",
    
"line_items[0][quantity]": "1",
    
client_reference_id: user.id,
    
"subscription_data[metadata][user_id]": user.id,
    
success_url: origin + "/?plus=done",
    
cancel_url: origin + "/?plus=cancel"
  
};
  
if (isTest(env)) {
    
// the sandbox has its own catalog, so test payments describe the plan here
    
p["line_items[0][price_data][currency]"] = "usd";
    
p["line_items[0][price_data][unit_amount]"] = String(P.cents);
    
p["line_items[0][price_data][tax_behavior]"] = "exclusive";
    
p["line_items[0][price_data][recurring][interval]"] = plan;
    
p["line_items[0][price_data][product_data][name]"] = "Fruit Grades Plus";
    
p["line_items[0][price_data][product_data][tax_code]"] = TAX_CODE;
  
} else p["line_items[0][price]"] = env[P.env];
  
const fresh = user.email ? { customer_email: user.email } : {};
  
let s;
  
if (row && row.customer_id) {
    
try { s = await stripe(env, "POST", "checkout/sessions", { ...p, customer: row.customer_id }); }
    
catch (e) { if (e.param !== "customer") throw e; } // customer was deleted, or came from the sandbox
  
}
  
if (!s) s = await stripe(env, "POST", "checkout/sessions", { ...p, ...fresh });
  
return json(200, { url: s.url });
}
const tidy = x => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const freeCode = env => { const c = tidy(env.FREE_CODE); return env.SUPABASE_SECRET && c.length >= 8 ? c : null; };
const setting = (x, fallback) => { const n = Math.floor(Number(x)); return n > 0 ? n : fallback; };
// Turns on Plus for free, for a set time, once per account. No Stripe involved, so nothing can be charged.
async function redeem(req, env) {
  
const user = await whoIs(req, env);
  
if (!user) return json(401, { error: "signin" });
  
const code = freeCode(env), typed = tidy(((await req.json().catch(() => null)) || {}).code);
  
if (!code || typed !== code) return json(400, { error: "code" });
  
const row = await getPlus(env, user.id);
  
if (hasPlus(row)) return json(409, { error: "already" });
  
if (row && row.provider === "code") return json(409, { error: "used" });
  
if ((await db(env, "GET", "?select=user_id&provider=eq.code")).length >= setting(env.FREE_MAX, 25)) return json(409, { error: "full" });
  
const until = new Date(Date.now() + setting(env.FREE_DAYS, 90) * DAY * 1000).toISOString();
  
await db(env, "POST", "?on_conflict=user_id", { user_id: user.id, status: "canceling", plan: "free", renews_at: until, provider: "code", updated_at: new Date().toISOString() });
  
return json(200, { ok: true, until });
}
async function portal(req, env, origin) {
  
if (mode(env) === "off") return json(503, { error: "off" });
  
const user = await whoIs(req, env);
  
if (!user) return json(401, { error: "signin" });
  
const row = await getPlus(env, user.id);
  
if (!row || !row.customer_id) return json(404, { error: "none" });
  
const s = await stripe(env, "POST", "billing_portal/sessions", { customer: row.customer_id, return_url: origin + "/" });
  
return json(200, { url: s.url });
}
// Ends any subscription, then removes everything we hold about this person
async function removeAccount(req, env) {
  
if (!env.SUPABASE_SECRET) return json(503, { error: "off" });
  
const user = await whoIs(req, env);
  
if (!user) return json(401, { error: "signin" });
  
const row = await getPlus(env, user.id);
  
if (row && row.customer_id) {
    
let subs = [];
    
try { subs = (await stripe(env, "GET", "subscriptions?status=all&limit=100&customer=" + encodeURIComponent(row.customer_id))).data; }
    
catch (e) { if (e.code !== "resource_missing") throw e; } // customer no longer exists in Stripe
    
for (const x of subs)
      
if (x.metadata && x.metadata.user_id === user.id && !["canceled", "incomplete_expired"].includes(x.status)) await stripe(env, "DELETE", "subscriptions/" + encodeURIComponent(x.id));
  
}
  
const mine = "?user_id=eq." + encodeURIComponent(user.id);
  
await db(env, "DELETE", mine, null, "user_data");
  
await db(env, "DELETE", mine);
  
const key = env.SUPABASE_SECRET;
  
const r = await fetch((env.SUPABASE_URL || SB_URL) + "/auth/v1/admin/users/" + encodeURIComponent(user.id), { method: "DELETE", headers: { apikey: key, authorization: "Bearer " + key } });
  
if (!r.ok && r.status !== 404) throw new Error("delete user " + r.status);
  
return json(200, { ok: true });
}
async function signedByStripe(raw, header, secret) {
  
const parts = (header || "").split(",").map(x => x.split("="));
  
const t = (parts.find(x => x[0] === "t") || [])[1];
  
if (!t || !(Math.abs(Date.now() / 1000 - Number(t)) <= 300)) return false;
  
const enc = new TextEncoder();
  
const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  
for (const [k, v] of parts) {
    
if (k !== "v1" || !/^[0-9a-f]{64}$/.test(v || "")) continue;
    
const sig = Uint8Array.from(v.match(/../g), h => parseInt(h, 16));
    
if (await crypto.subtle.verify("HMAC", key, sig, enc.encode(t + "." + raw))) return true;
  
}
  
return false;
}
// What one Stripe subscription means for Plus
function toRecord(sub) {
  
const item = (sub.items && sub.items.data && sub.items.data[0]) || {};
  
const start = item.current_period_start || sub.current_period_start, end = item.current_period_end || sub.current_period_end;
  
const plan = item.price && item.price.recurring ? item.price.recurring.interval : null;
  
let status = "inactive", until = end;
  
if (sub.status === "active" || sub.status === "trialing") status = sub.cancel_at_period_end || sub.cancel_at ? "canceling" : "active";
  
else if (sub.status === "past_due") { status = "active"; until = Math.min(end, start + 4 * DAY); } // short grace while the card is retried
  
return { status, plan, renews_at: until ? new Date(until * 1000).toISOString() : null };
}
async function webhook(req, env) {
  
if (mode(env) === "off") return json(503, { error: "off" });
  
const raw = await req.text();
  
if (!(await signedByStripe(raw, req.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET))) return json(400, { error: "signature" });
  
const ev = JSON.parse(raw), o = ev.data.object;
  
const subId = ev.type.startsWith("checkout.session.") ? o.subscription : ev.type.startsWith("customer.subscription.") ? o.id : null;
  
if (!subId) return json(200, { ok: true });
  
// Read the current state from Stripe, so events that arrive late or twice can't undo newer ones
  
const sub = await stripe(env, "GET", "subscriptions/" + encodeURIComponent(subId));
  
const uid = sub.metadata && sub.metadata.user_id;
  
if (!uid) return json(200, { ok: true });
  
let rec = toRecord(sub);
  
if (rec.status === "inactive") {
    
const all = await stripe(env, "GET", "subscriptions?status=all&limit=20&customer=" + encodeURIComponent(sub.customer));
    
const other = all.data.filter(x => x.id !== sub.id && x.metadata && x.metadata.user_id === uid).map(toRecord).find(x => x.status !== "inactive");
    
if (other) rec = other;
    
else {
      
const row = await getPlus(env, uid);
      
if (!row) return json(200, { ok: true }); // nothing to turn off, or the account was deleted
      
if (row.provider === "code" && hasPlus(row)) return json(200, { ok: true }); // an old subscription ending doesn't end a free code
      
if (row.customer_id && row.customer_id !== sub.customer && hasPlus(row)) return json(200, { ok: true });
    
}
  
}
  
await db(env, "POST", "?on_conflict=user_id", { user_id: uid, ...rec, provider: "stripe", customer_id: sub.customer, updated_at: new Date().toISOString() });
  
return json(200, { ok: true });
}
export default {
  
async fetch(req, env) {
    
const url = new URL(req.url), path = url.pathname;
    
if (!path.startsWith("/api/")) return new Response("Not found", { status: 404 });
    
try {
      
if (path === "/api/plus" && req.method === "GET") return json(200, { mode: mode(env), codes: !!freeCode(env) });
      
if (req.method === "POST") {
        
if (path === "/api/stripe") return await webhook(req, env);
        
if (path === "/api/checkout") return await checkout(req, env, url.origin);
        
if (path === "/api/redeem") return await redeem(req, env);
        
if (path === "/api/delete") return await removeAccount(req, env);
        
if (path === "/api/portal") return await portal(req, env, url.origin);
      
}
      
return json(404, { error: "notfound" });
    
} catch (e) {
      
console.error(path, e && e.message);
      
return json(500, { error: "server" });
    
}
  
}
};
