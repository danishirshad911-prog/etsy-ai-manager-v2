import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
export const config = { path: "/api/*" };

let E = process.env; const API = "https://api.etsy.com/v3";
const db = () => getStore({ name: "app", consistency: "strong" });
const json = (d, status = 200, headers = {}) => Response.json(d, { status, headers });
const hash = s => crypto.createHash("sha256").update(s).digest("base64url");
const key = () => `${E.ETSY_KEYSTRING}:${E.ETSY_SHARED_SECRET}`;

async function call(url, opt = {}) {
  const r = await fetch(url, opt), d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error_description || d.error?.message || d.error || `Request failed (${r.status})`);
  return d;
}
async function token(body) {
  const t = await call(`${API}/public/oauth/token`, { method: "POST", body: new URLSearchParams({ client_id: E.ETSY_KEYSTRING, ...body }) });
  const uid = t.access_token.split(".")[0];
  const shop = await call(`${API}/application/users/${uid}/shops`, { headers: { "x-api-key": key(), authorization: `Bearer ${t.access_token}` } });
  const auth = { ...t, shop_id: shop.shop_id, expires: Date.now() + t.expires_in * 1000 };
  await db().setJSON("auth", auth);
  return auth;
}
async function etsy(path, opt = {}) {
  let a = await db().get("auth", { type: "json" });
  if (!a) throw new Error("Connect your Etsy shop first");
  if (a.expires < Date.now() + 60000) a = await token({ grant_type: "refresh_token", refresh_token: a.refresh_token });
  return call(`${API}/application${path.replace(":shop", a.shop_id)}`, { ...opt, headers: { "x-api-key": key(), authorization: `Bearer ${a.access_token}` } });
}
async function categories(words) {
  const tree = await call(`${API}/application/seller-taxonomy/nodes`, { headers: { "x-api-key": key() } });
  const terms = words.toLowerCase().split(/\W+/).filter(w => w.length > 2), out = [];
  const walk = (n, path) => {
    const p = [...path, n.name];
    if (n.children?.length) return n.children.forEach(c => walk(c, p));
    const score = terms.reduce((s, t) => s + (n.name.toLowerCase().includes(t) ? 3 : p.join(" ").toLowerCase().includes(t) ? 1 : 0), 0);
    if (score) out.push({ id: n.id, name: p.join(" > "), score });
  };
  tree.results.forEach(n => walk(n, []));
  return out.sort((a, b) => b.score - a.score).slice(0, 15);
}
async function ai(p, image) {
  const content = [{ type: "text", text: `Write an Etsy listing for a digital download. Seller notes: ${p.notes}. Files: ${p.assets.map(a => a.name).join(", ")}. Describe only what the notes, file names and image show. Reply with JSON only: {"title":"max 140 chars","description":"plain text","tags":["13 tags, each max 20 chars"],"price":4.99,"category":"2-4 category keywords"}` }];
  if (image) content.unshift({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } });
  return claude(content);
}
async function claude(content) {
  const d = await call("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": E.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: E.AI_MODEL || "claude-sonnet-5-6", max_tokens: 4000, messages: [{ role: "user", content }] })
  });
  const text = d.content.map(c => c.text || "").join("");
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}
// One small step per request, so timeouts are avoided and a retry never duplicates the listing.
async function publishStep(p) {
  const save = () => db().setJSON(`p/${p.id}`, p);
  if (!p.listing_id) {
    const l = await etsy("/shops/:shop/listings", { method: "POST", body: new URLSearchParams({
      type: "download", quantity: "999", who_made: "i_did", when_made: E.ETSY_WHEN_MADE || "2020_2026", is_supply: "false",
      title: p.title, description: p.description, price: String(p.price), taxonomy_id: String(p.category_id), tags: p.tags.join(",") }) });
    p.listing_id = l.listing_id; await save();
    return { step: "Draft created" };
  }
  const i = p.assets.findIndex(a => !a.sent);
  if (i >= 0) {
    const a = p.assets[i], parts = [];
    for (let n = 0; n < a.chunks; n++) parts.push(await db().get(`c/${p.id}/${i}/${n}`, { type: "arrayBuffer" }));
    const f = new FormData(),  k = a.kind;
    f.append(k, new Blob(parts, { type: a.type }), a.name);
    if (k !== "image") f.append("name", a.name);
    if (k !== "video") f.append("rank", String(p.assets.slice(0, i + 1).filter(x => x.kind === k).length));
    await etsy(`/shops/:shop/listings/${p.listing_id}/${k}s`, { method: "POST", body: f });
    a.sent = true; await save();
    for (let n = 0; n < a.chunks; n++) await db().delete(`c/${p.id}/${i}/${n}`);
    return { step: `Uploaded ${a.name}` };
  }
  await etsy(`/shops/:shop/listings/${p.listing_id}`, { method: "PATCH", body: new URLSearchParams({ state: "active" }) });
  p.status = "published"; p.thumbs = []; await save();
  return { step: "Published", done: true };
}

export default async req => {
  const u = new URL(req.url), route = u.pathname.slice(5), redirect = `${u.origin}/api/callback`;
  try {
    E = { ...process.env, ...(await db().get("config", { type: "json" })) };
    let pass = await db().get("pass", { type: "json" });
    const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString("base64url");
    if (route === "login") {
      const { password = "" } = await req.json();
      if (!pass) {
        if (password.length < 10) throw new Error("Choose a password of at least 10 characters");
        const salt = crypto.randomUUID();
        pass = { salt, hash: scrypt(password, salt), session: crypto.randomBytes(32).toString("base64url") };
        await db().setJSON("pass", pass);
      } else if (scrypt(password, pass.salt) !== pass.hash) return json({ error: "Wrong password" }, 401);
      return json({ ok: true }, 200, { "set-cookie": `s=${pass.session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` });
    }
    if (route === "callback") {
      const saved = await db().get("oauth", { type: "json" });
      if (!saved || saved.state !== u.searchParams.get("state") || !u.searchParams.get("code")) throw new Error("Etsy connection was cancelled or expired. Try again.");
      await token({ grant_type: "authorization_code", redirect_uri: redirect, code: u.searchParams.get("code"), code_verifier: saved.verifier });
      await db().delete("oauth");
      return Response.redirect(u.origin, 302);
    }
    if (!pass || !(req.headers.get("cookie") || "").includes(`s=${pass.session}`)) return json({ error: "Log in", firstRun: !pass }, 401);
    if (route === "settings") {
      const b = await req.json(), saved = (await db().get("config", { type: "json" })) || {};
      for (const k of ["ETSY_KEYSTRING", "ETSY_SHARED_SECRET", "ANTHROPIC_API_KEY"]) if (b[k]?.trim()) saved[k] = b[k].trim();
      await db().setJSON("config", saved);
      return json({ ok: true });
    }

    if (route === "connect") {
      if (!E.ETSY_KEYSTRING || !E.ETSY_SHARED_SECRET) throw new Error("Save your Etsy keys in Settings first");
      const verifier = crypto.randomBytes(48).toString("base64url"), state = crypto.randomUUID();
      await db().setJSON("oauth", { verifier, state });
      return Response.redirect("https://www.etsy.com/oauth/connect?" + new URLSearchParams({ response_type: "code", client_id: E.ETSY_KEYSTRING, redirect_uri: redirect, scope: "listings_r listings_w shops_r transactions_r", state, code_challenge: hash(verifier), code_challenge_method: "S256" }), 302);
    }
    if (route === "state") {
      const { blobs } = await db().list({ prefix: "p/" });
      const products = await Promise.all(blobs.map(b => db().get(b.key, { type: "json" })));
      let shop = null, orders = null, listings = [], recent = [], warning = null;
      const connected = !!(await db().get("auth"));
      const money = m => m ? `${(m.amount / m.divisor).toFixed(2)} ${m.currency_code}` : "";
      if (connected) try {
        const x = await etsy("/shops/:shop");
        shop = { name: x.shop_name, url: x.url, icon: x.icon_url_fullxfull, currency: x.currency_code, listings: x.listing_active_count, sales: x.transaction_sold_count, fans: x.num_favorers };
        const l = await etsy("/shops/:shop/listings?state=active&limit=24&includes=Images");
        listings = l.results.map(i => ({ id: i.listing_id, image: i.images?.[0]?.url_570xN, title: i.title, price: money(i.price), views: i.views, fans: i.num_favorers, url: i.url }));
        const r = await etsy("/shops/:shop/receipts?limit=8");
        orders = r.count;
        recent = r.results.map(i => ({ buyer: i.name, total: money(i.grandtotal), date: i.created_timestamp * 1000 }));
      } catch (e) { warning = e.message; }
      return json({ products, connected, shop, orders, listings, recent, warning, callback: redirect, etsyKeys: !!(E.ETSY_KEYSTRING && E.ETSY_SHARED_SECRET), aiKey: !!E.ANTHROPIC_API_KEY });
    }
    if (route === "disconnect" && req.method === "POST") {
      await db().delete("auth");
      return json({ ok: true });
    }
    if (route === "chunk") {
      const q = k => u.searchParams.get(k);
      await db().set(`c/${q("id")}/${+q("a")}/${+q("n")}`, await req.arrayBuffer());
      return json({ ok: true });
    }
    const b = await req.json();
    if (route === "create") {
      const p = { id: crypto.randomUUID(), notes: b.notes, assets: b.assets, thumbs: b.thumbs, status: "uploaded", title: "", description: "", tags: [], price: 4.99, categories: [] };
      await db().setJSON(`p/${p.id}`, p);
      return json(p);
    }
    if (route === "promote" || route === "seo") {
      const l = await etsy(`/listings/${+b.listing_id}`);
      const info = `Title: ${l.title}\nTags: ${l.tags}\nDescription: ${l.description.slice(0, 1500)}`;
      return json(await claude([{ type: "text", text: (route === "seo"
        ? `Improve this Etsy listing for search. Stay truthful. Reply JSON only: {"title":"max 140 chars","tags":["13 tags, max 20 chars"],"tips":"short advice"}\n`
        : `Write honest social posts for this Etsy product, no invented discounts or reviews. Reply JSON only: {"pinterest":"","instagram":"with hashtags","facebook":""}\n`) + info }]));
    }
    if (route === "apply") {
      await etsy(`/shops/:shop/listings/${+b.listing_id}`, { method: "PATCH", body: new URLSearchParams({ title: b.title, tags: b.tags.join(",") }) });
      return json({ ok: true });
    }
    const p = await db().get(`p/${b.id}`, { type: "json" });
    if (!p) throw new Error("Product not found");
    if (route === "generate") {
      const r = await ai(p, b.image);
      const cats = await categories(r.category);
      Object.assign(p, { title: r.title.slice(0, 140), description: r.description, price: r.price, categories: cats, category_id: cats[0]?.id, status: "review",
        tags: r.tags.map(t => t.replace(/[^\p{L}\p{N} '\-]/gu, "").slice(0, 20).trim()).filter(Boolean).slice(0, 13) });
    } else if (route === "save") {
      const { title, description, tags, price, category_id } = b;
      Object.assign(p, { title, description, tags, price, category_id });
    } else if (route === "publish") {
      if (!p.title || !p.category_id || !(p.price > 0)) throw new Error("Add a title, category and price first");
      return json(await publishStep(p));
    } else if (route === "delete") {
      for (const x of (await db().list({ prefix: `c/${p.id}/` })).blobs) await db().delete(x.key);
      await db().delete(`p/${p.id}`);
      return json({ ok: true });
    }
    await db().setJSON(`p/${p.id}`, p);
    return json(p);
  } catch (e) { return json({ error: e.message }, 400); }
};
