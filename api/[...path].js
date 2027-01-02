// Oin API in ONE file (no other local file is needed). Runs on the server, so the database key never reaches the browser.
// Talks to your SQL gateway. The URL and key come ONLY from environment variables.
const crypto = require("crypto");

// Jtech gateway: one URL, one key, JSON body like {"op":"sql","sql":"..."}.
// Strip spaces, quotes and the < > brackets that sometimes get pasted along with a value.
const clean = (v) => String(v || "").replace(/^[\s"'<]+|[\s"'>]+$/g, "");
const URL_ = clean(process.env.JTECH_URL || process.env.DB_URL).replace(/\/+$/, "");
const KEY = clean(process.env.JTECH_KEY || process.env.DB_KEY);
const TIMEOUT = Math.max(2000, Number(process.env.DB_TIMEOUT_MS) || 9000);

// One raw call to the gateway. Never throws; used by run() and by the health check.
async function rawCall(body) {
  const t0 = Date.now();
  try {
    const r = await fetch(URL_, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; OinServer/1.0)", "x-jtech-key": KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT) });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) { /* not json */ }
    return { status: r.status, ms: Date.now() - t0, text, json: j };
  } catch (e) {
    const slow = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { status: 0, ms: Date.now() - t0, text: slow ? "no answer within " + Math.round(TIMEOUT / 1000) + " seconds" : String(e && e.message ? e.message : e), json: null, failed: true };
  }
}

// Runs ONE SQL statement and returns the rows (the gateway allows one statement, up to 20000 characters).
async function run(sql) {
  if (!URL_ || !KEY) throw new Error("JTECH_URL and JTECH_KEY (or DB_URL and DB_KEY) are not set in Vercel");
  if (sql.length > 19500) throw new Error("A database statement was too long (" + sql.length + " characters). A photo may be too large.");
  const isRead = /^\s*select\b/i.test(sql) && !/create_user|reset_user_password|register_for_event/i.test(sql);
  let a = await rawCall({ op: "sql", sql });
  if (isRead && (a.failed || a.status >= 500)) { await new Promise((r) => setTimeout(r, 700)); a = await rawCall({ op: "sql", sql }); }
  if (a.failed) throw new Error(a.status === 0 && /no answer/.test(a.text) ? "The database did not answer within " + Math.round(TIMEOUT / 1000) + " seconds" : "Could not reach the database: " + a.text);
  if (a.status < 200 || a.status >= 300 || !a.json || a.json.error) throw new Error(a.status + " " + ((a.json && a.json.error) || a.text.slice(0, 120)));
  return a.json.rows || [];
}

// SQL literal helpers. No semicolons ever appear inside a statement (the gateway allows one statement only).
function lit(v) {
  if (v === null || v === undefined) return "null";
  const s = String(v).replace(/\u0000/g, "").replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/;/g, "'||chr(59)||E'");
  return "E'" + s + "'";
}
function int(v, d) {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : (d || 0);
}
function arr(list) { return "array[" + list.map(lit).join(",") + "]::text[]"; }
function chunks(rows, max) {
  max = max || 17000;
  const out = []; let cur = [], n = 0;
  for (const r of rows) {
    if (r.length > 19000) throw new Error("One row is too big for the database (" + r.length + " characters). A photo may be too large.");
    if (cur.length && n + r.length > max) { out.push(cur); cur = []; n = 0; }
    cur.push(r); n += r.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

// Admin session tokens (signed with SESSION_SECRET).
const SECRET = process.env.SESSION_SECRET || "";
function sign(payload) {
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const h = crypto.createHmac("sha256", SECRET).update(b).digest("base64url");
  return b + "." + h;
}
function verify(token) {
  if (!SECRET || !token) return null;
  const [b, h] = String(token).split(".");
  if (!b || !h) return null;
  const e = crypto.createHmac("sha256", SECRET).update(b).digest("base64url");
  if (h.length !== e.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(e))) return null;
  try {
    const p = JSON.parse(Buffer.from(b, "base64url").toString());
    return p.exp > Date.now() ? p : null;
  } catch (e2) { return null; }
}
function same(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const loadErr = null;

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = (m) => new HttpError(400, m);

const STATUS = ["New", "Preparing", "Out for delivery", "Delivered", "Cancelled"];
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const clip = (s, n) => String(s == null ? "" : s).trim().slice(0, n);
const code5 = () => String(Math.floor(10000 + Math.random() * 90000));
const TZ = "Asia/Kathmandu";

/* ------------------------------ public ------------------------------ */

async function getMenu() {
  const [st, icons, cats, dishes, cd, sweets, events, rates] = await Promise.all([
    run("select delivery_fee, free_delivery_above from app_settings where id = 1"),
    run("select slot, symbol, photo from login_icons order by slot"),
    run("select name, symbol, photo from categories order by sort_order, id"),
    run("select d.name, c.name as cat, d.half_price, d.full_price, d.is_veg, d.is_available, d.stock, d.discount_percent, d.time_from_min, d.time_to_min, d.tag, d.rating_seed, d.photo from dishes d left join categories c on c.id = d.main_category_id order by d.id"),
    run("select c.name as cat, d.name as dish from category_dishes x join categories c on c.id = x.category_id join dishes d on d.id = x.dish_id"),
    run("select id, name, label, photo, quantity, price, is_available from sweets order by id"),
    run("select id, title, to_char(event_date, 'YYYY-MM-DD') as date, event_time, venue, description, price, thumb_size, photo from events order by event_date, id"),
    run("select d.name, string_agg(r.stars::text, ',') as stars from dish_ratings r join dishes d on d.id = r.dish_id group by d.name"),
  ]);
  const m = { cats: [], caticon: {}, catimg: {}, dishes: [], veg: {}, unav: {}, stock: {}, tags: {}, dimg: {}, catdish: {}, sweets: [], events: [], ratings: {}, authi: [] };
  cats.forEach((c) => { m.cats.push([c.name, ""]); m.caticon[c.name] = c.symbol; if (c.photo) m.catimg[c.name] = c.photo; });
  dishes.forEach((d) => {
    m.dishes.push([d.name, "", d.cat || "", Number(d.half_price), Number(d.full_price), Number(d.discount_percent) > 0 ? d.discount_percent + "% OFF" : "", String(d.rating_seed), d.time_from_min + "-" + d.time_to_min]);
    if (d.is_veg) m.veg[d.name] = 1;
    if (!d.is_available) m.unav[d.name] = 1;
    if (d.stock !== null && d.stock !== undefined) m.stock[d.name] = Number(d.stock);
    if (d.tag) m.tags[d.name] = d.tag;
    if (d.photo) m.dimg[d.name] = d.photo;
  });
  cd.forEach((r) => { (m.catdish[r.cat] = m.catdish[r.cat] || []).push(r.dish); });
  sweets.forEach((w) => m.sweets.push({ id: "w" + w.id, name: w.name, label: w.label, img: w.photo || "", qty: Number(w.quantity), price: Number(w.price), unav: !w.is_available }));
  events.forEach((e) => m.events.push({ id: "e" + e.id, title: e.title, date: e.date, time: e.event_time || "", venue: e.venue, price: Number(e.price) > 0 ? "₹" + e.price : "Free entry", desc: e.description || "", img: e.photo || "", size: e.thumb_size }));
  rates.forEach((r) => { m.ratings[r.name] = String(r.stars).split(",").map(Number); });
  if (st[0]) m.settings = { fee: Number(st[0].delivery_fee), freeAbove: Number(st[0].free_delivery_above) };
  icons.forEach((i) => { m.authi[i.slot - 1] = { icon: i.symbol, img: i.photo || "" }; });
  m.authi = m.authi.filter(Boolean);
  return m;
}

async function login(b) {
  const id = clip(b.id, 80).toLowerCase(), pw = String(b.password || "");
  if (!id || !pw) throw bad("Enter your email or mobile number and password");
  const rows = await run("select * from login_user(" + lit(id) + ", " + lit(pw) + ")");
  if (!rows.length) { await new Promise((r) => setTimeout(r, 500)); throw bad("Incorrect email, mobile number or password"); }
  const u = rows[0];
  return { name: u.full_name, mobile: u.mobile, email: u.email, photo: u.photo || "", token: sign({ u: String(u.email).toLowerCase(), r: "user", exp: Date.now() + 7 * 24 * 3600 * 1000 }) };
}

async function me(b, ctx) {
  if (!ctx || !ctx.user) throw new HttpError(401, "Please log in");
  const rows = await run("select full_name, mobile, email, photo from app_users where email = " + lit(ctx.user.u) + " and is_active");
  if (!rows.length) throw new HttpError(401, "Please log in again");
  const u = rows[0];
  return { name: u.full_name, mobile: u.mobile, email: u.email, photo: u.photo || "" };
}

async function redeem(b) {
  const c = clip(b.code, 12).toUpperCase();
  if (!/^[A-Z0-9]{3,12}$/.test(c)) throw bad("This code is not valid");
  const rows = await run("select * from redeem_code_dishes(" + lit(c) + ")");
  if (!rows.length) throw bad("This code is not valid");
  return { items: rows.map((r) => ({ name: r.dish_name, pt: r.portion })) };
}

async function placeOrder(b, ctx) {
  if (!ctx || !ctx.user) throw new HttpError(401, "Please log in to place your order");
  const mode = b.mode === "Self Pickup" ? "Self Pickup" : "Delivery";
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map((i) => ({
    type: i.type === "sweet" ? "sweet" : "dish", name: clip(i.name, 80), portion: i.portion === "Half" ? "Half" : "Full",
    qty: Math.min(50, Math.max(1, int(i.qty, 1))), free: !!i.free, code: clip(i.code, 12).toUpperCase(),
  }));
  if (!items.length) throw bad("The cart is empty");
  const dn = [...new Set(items.filter((i) => i.type === "dish").map((i) => i.name))];
  const sn = [...new Set(items.filter((i) => i.type === "sweet").map((i) => i.name))];
  const codes = [...new Set(items.filter((i) => i.free).map((i) => i.code))];
  const [dr, sr, cr, st] = await Promise.all([
    dn.length ? run("select id, name, half_price, full_price, discount_percent, is_available, stock from dishes where name = any (" + arr(dn) + ")") : [],
    sn.length ? run("select id, name, price, quantity, is_available from sweets where name = any (" + arr(sn) + ")") : [],
    codes.length ? run("select i.code, d.name, i.portion from redeem_code_items i join redeem_codes c on c.code = i.code and c.active join dishes d on d.id = i.dish_id where i.code = any (" + arr(codes) + ")") : [],
    run("select delivery_fee, free_delivery_above, tax_percent from app_settings where id = 1"),
  ]);
  const dmap = {}; dr.forEach((d) => (dmap[d.name] = d));
  const smap = {}; sr.forEach((s) => (smap[s.name] = s));
  const ok = new Set(cr.map((r) => r.code + "|" + r.name + "|" + r.portion));

  let sub = 0; const lines = []; const needD = {}, needS = {};
  for (const it of items) {
    if (it.type === "dish") {
      const d = dmap[it.name];
      if (!d || !d.is_available) throw bad(it.name + " is unavailable right now");
      let price;
      if (it.free) {
        if (!ok.has(it.code + "|" + it.name + "|" + it.portion)) throw bad("This redeem code is not valid");
        price = 0;
      } else {
        price = Math.round((it.portion === "Half" ? Number(d.half_price) : Number(d.full_price)) * (100 - Number(d.discount_percent)) / 100);
      }
      needD[d.id] = (needD[d.id] || 0) + it.qty;
      lines.push({ type: "dish", dish: d.id, sweet: null, name: d.name, portion: it.portion, price, qty: it.qty, free: it.free, code: it.free ? it.code : null });
      sub += price * it.qty;
    } else {
      const s = smap[it.name];
      if (!s || !s.is_available) throw bad(it.name + " is unavailable right now");
      needS[s.id] = (needS[s.id] || 0) + it.qty;
      lines.push({ type: "sweet", dish: null, sweet: s.id, name: s.name, portion: "Sweet", price: Number(s.price), qty: it.qty, free: Number(s.price) === 0, code: null });
      sub += Number(s.price) * it.qty;
    }
  }
  // Take the stock first, one safe step per item. If anything fails, give it back.
  const taken = [];
  const giveBack = async () => {
    for (const t of taken) {
      await run(t.k === "d" ? "update dishes set stock = stock + " + t.q + " where id = " + t.id : "update sweets set quantity = quantity + " + t.q + " where id = " + t.id).catch(() => {});
    }
  };
  try {
    for (const id of Object.keys(needD)) {
      const d = dr.find((x) => String(x.id) === id);
      if (d.stock === null || d.stock === undefined) continue;
      const r = await run("update dishes set stock = stock - " + needD[id] + " where id = " + int(id) + " and stock is not null and stock >= " + needD[id] + " returning id");
      if (!r.length) throw bad("Only " + Math.max(0, Number(d.stock)) + " left of " + d.name);
      taken.push({ k: "d", id: int(id), q: needD[id] });
    }
    for (const id of Object.keys(needS)) {
      const s = sr.find((x) => String(x.id) === id);
      const r = await run("update sweets set quantity = quantity - " + needS[id] + " where id = " + int(id) + " and is_available and quantity >= " + needS[id] + " returning id");
      if (!r.length) throw bad("Only " + Math.max(0, Number(s.quantity)) + " left of " + s.name);
      taken.push({ k: "s", id: int(id), q: needS[id] });
    }
    const set = st[0] || { delivery_fee: 35, free_delivery_above: 399, tax_percent: 5 };
    const fee = mode === "Delivery" && !(Number(set.free_delivery_above) > 0 && sub >= Number(set.free_delivery_above)) ? Number(set.delivery_fee) : 0;
    const tax = Math.round(sub * Number(set.tax_percent) / 100);
    const total = sub + fee + tax;
    const email = ctx.user.u;
    let orderId = null, code = null;
    for (let tries = 0; tries < 4 && !orderId; tries++) {
      code = "OIN" + code5();
      try {
        const r = await run("insert into orders (order_code, user_id, customer_name, mode, status, subtotal, delivery_fee, tax, total) values (" + lit(code) + ", " + (email ? "(select id from app_users where email = " + lit(email) + ")" : "null") + ", " + lit(clip(b.customer, 60) || "Guest") + ", " + lit(mode) + ", 'New', " + sub + ", " + fee + ", " + tax + ", " + total + ") returning id");
        orderId = r[0].id;
      } catch (e) { if (!/duplicate|unique/i.test(e.message)) throw e; }
    }
    if (!orderId) throw new Error("Could not create the order. Please try again.");
    const rows = lines.map((l) => "(" + lit(orderId) + "::uuid, " + lit(l.type) + ", " + (l.dish === null ? "null" : l.dish) + ", " + (l.sweet === null ? "null" : l.sweet) + ", " + lit(l.name) + ", " + lit(l.portion) + ", " + l.price + ", " + l.qty + ", " + (l.free ? "true" : "false") + ", " + lit(l.code) + ")");
    await run("insert into order_items (order_id, item_type, dish_id, sweet_id, name, portion, unit_price, quantity, is_free, redeem_code) values " + rows.join(", "));
    return { code, subtotal: sub, fee, tax, total };
  } catch (e) { await giveBack(); throw e; }
}

async function rate(b, ctx) {
  if (!ctx || !ctx.user) throw new HttpError(401, "Please log in to rate");
  const stars = int(b.stars, 0);
  if (stars < 1 || stars > 5) throw bad("Pick 1 to 5 stars");
  const r = await run("insert into dish_ratings (dish_id, rater, order_id, stars) select d.id, " + lit(ctx.user.u) + ", o.id, " + stars + " from dishes d join orders o on o.order_code = " + lit(clip(b.order, 20)) + " where d.name = " + lit(clip(b.dish, 80)) + " on conflict (dish_id, rater, order_id) do update set stars = excluded.stars returning id");
  return { saved: r.length > 0 };
}

async function register(b) {
  const name = clip(b.name, 80), email = clip(b.email, 120).toLowerCase(), phone = clip(b.phone, 10), pass = clip(b.passport, 9).toUpperCase();
  if (name.length < 2) throw bad("Enter your full name");
  if (!/^\S+@\S+\.\S+$/.test(email)) throw bad("Enter a valid email address");
  if (!/^[6-9]\d{9}$/.test(phone)) throw bad("Enter a valid 10 digit phone number");
  if (!/^[A-Z0-9]{6,9}$/.test(pass)) throw bad("Enter a valid passport number");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) throw bad("Event not found");
  const r = await run("select register_for_event(e.id, null, " + lit(name) + ", " + lit(email) + ", " + lit(phone) + ", " + lit(pass) + ") as ticket, e.price as fee from events e where e.title = " + lit(clip(b.title, 120)) + " and e.event_date = " + lit(b.date) + "::date");
  if (!r.length) throw bad("Event not found");
  return { ticket: r[0].ticket, fee: Number(r[0].fee) };
}

/* ------------------------------ admin ------------------------------ */

async function adminLogin(b) {
  const u = process.env.ADMIN_USERNAME || "admin", p = process.env.ADMIN_PASSWORD || "";
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 16) throw new HttpError(500, "SESSION_SECRET is not set in Vercel");
  if (!p) throw new HttpError(500, "ADMIN_PASSWORD is not set in Vercel");
  if (!same(clip(b.username, 60).toLowerCase(), u.toLowerCase()) || !same(String(b.password || ""), p)) {
    await new Promise((r) => setTimeout(r, 600));
    throw new HttpError(401, "Incorrect admin username or password");
  }
  return { token: sign({ u, r: "admin", exp: Date.now() + 8 * 3600 * 1000 }) };
}

async function adminData() {
  const [orders, regs, users, offers] = await Promise.all([
    run("select o.order_code, o.customer_name, o.mode, o.status, o.total, coalesce(n.items_text, (select string_agg(i.quantity || ' x ' || i.name || ' (' || i.portion || ')' || case when i.is_free then ' Free' else '' end, ', ') from order_items i where i.order_id = o.id), '') as items, to_char(o.created_at at time zone '" + TZ + "', 'DD Mon, HH12:MI AM') as t from orders o left join order_notes n on n.order_id = o.id order by o.created_at desc limit 300"),
    run("select r.ticket_code, coalesce(e.title, '') as title, r.full_name, r.email, r.phone, r.passport_last3, r.fee, to_char(r.created_at at time zone '" + TZ + "', 'DD Mon, HH12:MI AM') as t from event_registrations r left join events e on e.id = r.event_id order by r.created_at desc limit 300"),
    run("select full_name, mobile, email, age, passport_last3, photo from app_users order by created_at desc"),
    run("select c.code, c.title, d.name as dish, i.portion from redeem_codes c left join redeem_code_items i on i.code = c.code left join dishes d on d.id = i.dish_id where c.active order by c.code"),
  ]);
  const map = {};
  offers.forEach((r) => { const o = (map[r.code] = map[r.code] || { code: r.code, title: r.title, items: [] }); if (r.dish) o.items.push({ name: r.dish, pt: r.portion }); });
  return {
    orders: orders.map((o) => ({ id: o.order_code, customer: o.customer_name, items: o.items, total: Number(o.total), mode: o.mode, status: o.status, rider: "", time: o.t })),
    regs: regs.map((r) => ({ id: r.ticket_code, ev: "", title: r.title, name: r.full_name, email: r.email, phone: r.phone, pass: "•••••" + r.passport_last3, fee: Number(r.fee), ticket: r.ticket_code, who: "", time: r.t })),
    users: users.map((u) => ({ name: u.full_name, mobile: u.mobile, email: u.email, age: Number(u.age), pass: "•••••" + (u.passport_last3 || ""), photo: u.photo || "" })),
    offers: Object.values(map),
  };
}

async function adminOrder(b) {
  const code = clip(b.code, 20);
  if (b.action === "status") {
    if (!STATUS.includes(b.status)) throw bad("Invalid status");
    await run("update orders set status = " + lit(b.status) + " where order_code = " + lit(code));
  } else if (b.action === "delete") {
    await run("delete from orders where order_code = " + lit(code));
  } else if (b.action === "add") {
    const total = int(b.total, 0);
    if (!/^OIN\d{5}$/.test(code) || total < 1) throw bad("Invalid order");
    const o = await run("insert into orders (order_code, customer_name, mode, status, subtotal, total) values (" + lit(code) + ", " + lit(clip(b.customer, 60) || "Walk-in") + ", " + lit(b.mode === "Self Pickup" ? "Self Pickup" : "Delivery") + ", 'New', " + total + ", " + total + ") returning id");
    await run("insert into order_notes (order_id, items_text) values (" + lit(o[0].id) + "::uuid, " + lit(clip(b.items, 300)) + ")");
  } else throw bad("Unknown action");
  return { ok: true };
}

async function adminReg(b) {
  await run("delete from event_registrations where ticket_code = " + lit(clip(b.ticket, 20)));
  return { ok: true };
}

async function adminUser(b) {
  const email = clip(b.email, 120).toLowerCase();
  if (b.action === "create") {
    const name = clip(b.name, 80), mobile = clip(b.mobile, 10), pass = clip(b.passport, 9).toUpperCase(), pw = String(b.password || ""), age = int(b.age, 0);
    if (name.length < 2) throw bad("Enter the full name");
    if (!/^[6-9]\d{9}$/.test(mobile)) throw bad("Enter a valid 10 digit mobile number");
    if (!/^\S+@\S+\.\S+$/.test(email)) throw bad("Enter a valid email address");
    if (age < 1 || age > 120) throw bad("Enter a valid age (1 to 120)");
    if (!/^[A-Z0-9]{6,9}$/.test(pass)) throw bad("Enter a valid passport number");
    if (pw.length < 6) throw bad("Password must be at least 6 characters");
    try {
      await run("select create_user(" + lit(name) + ", " + lit(mobile) + ", " + lit(email) + ", " + age + ", " + lit(pass) + ", " + lit(pw) + ", " + lit(b.photo ? String(b.photo) : null) + ") as id");
    } catch (e) { if (/duplicate|unique/i.test(e.message)) throw bad("A user with this email or mobile already exists"); throw e; }
  } else if (b.action === "reset") {
    const pw = String(b.password || "");
    if (pw.length < 6) throw bad("Password must be at least 6 characters");
    await run("select reset_user_password((select id from app_users where email = " + lit(email) + "), " + lit(pw) + ")");
  } else if (b.action === "photo") {
    await run("update app_users set photo = " + lit(b.photo ? String(b.photo) : null) + " where email = " + lit(email));
  } else if (b.action === "delete") {
    await run("delete from app_users where email = " + lit(email));
  } else throw bad("Unknown action");
  return { ok: true };
}

// Replaces the menu tables with what the admin panel sends.
const md5 = (v) => crypto.createHash("md5").update(String(v)).digest("hex");
const photoDirty = (photo, h) => (photo ? h !== md5(photo) : !!h); // new, changed or removed

async function syncMenu(m) {
  if (!m || !Array.isArray(m.cats) || !Array.isArray(m.dishes)) throw bad("Invalid menu");
  const seen = new Set();
  const cats = [];
  m.cats.forEach((c) => { const n = clip(c[0], 40); if (n && !seen.has(n.toLowerCase())) { seen.add(n.toLowerCase()); cats.push(n); } });
  const caticon = m.caticon || {}, catimg = m.catimg || {};
  const doCats = async () => {
  if (cats.length) {
    const ch = {};
    (await run("select name, md5(photo) as h from categories where photo is not null")).forEach((r) => (ch[r.name] = r.h));
    const withP = [], noP = [];
    cats.forEach((n, i) => {
      const ph = catimg[n] || null, sym = lit(clip(caticon[n] || n, 30));
      if (photoDirty(ph, ch[n])) withP.push("(" + lit(n) + ", " + sym + ", " + lit(ph) + ", " + (i + 1) + ")");
      else noP.push("(" + lit(n) + ", " + sym + ", " + (i + 1) + ")");
    });
    for (const c of chunks(withP)) await run("insert into categories (name, symbol, photo, sort_order) values " + c.join(", ") + " on conflict (name) do update set symbol = excluded.symbol, photo = excluded.photo, sort_order = excluded.sort_order");
    for (const c of chunks(noP)) await run("insert into categories (name, symbol, sort_order) values " + c.join(", ") + " on conflict (name) do update set symbol = excluded.symbol, sort_order = excluded.sort_order");
    await run("delete from categories where name <> all (" + arr(cats) + ")");
  } else await run("delete from categories");
  };

  const dseen = new Set(), dishes = [];
  m.dishes.forEach((d) => { const n = clip(d[0], 80); if (n && !dseen.has(n.toLowerCase())) { dseen.add(n.toLowerCase()); dishes.push(d); } });
  const veg = m.veg || {}, unav = m.unav || {}, stock = m.stock || {}, tags = m.tags || {}, dimg = m.dimg || {};
  const doDishes = async () => {
  if (dishes.length) {
    const dh = {};
    (await run("select name, md5(photo) as h from dishes where photo is not null")).forEach((r) => (dh[r.name] = r.h));
    const withP = [], noP = [];
    dishes.forEach((d) => {
      const n = clip(d[0], 80), half = Math.max(1, int(d[3], 1)), full = Math.max(1, int(d[4], 1));
      const disc = Math.min(90, Math.max(0, parseInt(d[5], 10) || 0));
      const tm = String(d[7] || "20-25").split("-"), t1 = Math.max(1, parseInt(tm[0], 10) || 20), t2 = Math.max(t1, parseInt(tm[1], 10) || 25);
      const rating = Math.min(9.9, Math.max(0, parseFloat(d[6]) || 4.5)).toFixed(1);
      let tag = clip(tags[n], 30); if (tag && tag.split(/\s+/).length > 2) tag = "";
      const st = stock[n] === undefined ? "null" : Math.max(0, int(stock[n], 0));
      const cat = clip(d[2], 40), ph = dimg[n] || null;
      const core = lit(n) + ", " + (cat ? "(select id from categories where name = " + lit(cat) + ")" : "null") + ", " + half + ", " + full + ", " + (veg[n] ? "true" : "false") + ", " + (unav[n] ? "false" : "true") + ", " + st + ", " + disc + ", " + t1 + ", " + t2 + ", " + (tag ? lit(tag) : "null") + ", " + rating;
      if (photoDirty(ph, dh[n])) withP.push("(" + core + ", " + lit(ph) + ")");
      else noP.push("(" + core + ")");
    });
    const COLS = "name, main_category_id, half_price, full_price, is_veg, is_available, stock, discount_percent, time_from_min, time_to_min, tag, rating_seed";
    const SET = "main_category_id = excluded.main_category_id, half_price = excluded.half_price, full_price = excluded.full_price, is_veg = excluded.is_veg, is_available = excluded.is_available, stock = excluded.stock, discount_percent = excluded.discount_percent, time_from_min = excluded.time_from_min, time_to_min = excluded.time_to_min, tag = excluded.tag, rating_seed = excluded.rating_seed";
    for (const c of chunks(withP)) await run("insert into dishes (" + COLS + ", photo) values " + c.join(", ") + " on conflict (name) do update set " + SET + ", photo = excluded.photo");
    for (const c of chunks(noP)) await run("insert into dishes (" + COLS + ") values " + c.join(", ") + " on conflict (name) do update set " + SET);
    await run("delete from dishes where name <> all (" + arr(dishes.map((d) => clip(d[0], 80))) + ")");
  } else await run("delete from dishes");
  };
  const doCatDish = async () => {
  await run("delete from category_dishes");
  const pairs = [];
  Object.keys(m.catdish || {}).forEach((c) => (m.catdish[c] || []).forEach((d) => pairs.push("(" + lit(c) + ", " + lit(d) + ")")));
  for (const c of chunks(pairs)) await run("insert into category_dishes (category_id, dish_id) select c.id, d.id from (values " + c.join(", ") + ") as v(cn, dn) join categories c on c.name = v.cn join dishes d on d.name = v.dn on conflict do nothing");
  };
  const doSweets = async () => {
  await run("delete from sweets");
  const sw = (m.sweets || []).slice(0, 100).map((w) => "(" + lit(clip(w.name, 60)) + ", " + lit(clip(w.label, 30) || "Complimentary") + ", " + lit(w.img || null) + ", " + Math.max(0, int(w.qty, 0)) + ", " + Math.max(0, int(w.price, 0)) + ", " + (w.unav ? "false" : "true") + ")");
  for (const c of chunks(sw)) await run("insert into sweets (name, label, photo, quantity, price, is_available) values " + c.join(", "));
  };
  const doEvents = async () => {
  const evs = (m.events || []).filter((e) => e && clip(e.title, 120) && /^\d{4}-\d{2}-\d{2}$/.test(String(e.date)));
  if (evs.length) {
    const eh = {};
    (await run("select title, to_char(event_date, 'YYYY-MM-DD') as d, md5(photo) as h from events where photo is not null")).forEach((r) => (eh[r.title + "|" + r.d] = r.h));
    const withP = [], noP = [];
    evs.forEach((e) => {
      const ph = e.img || null;
      const core = lit(clip(e.title, 120)) + ", " + lit(e.date) + "::date, " + lit(clip(e.time, 30)) + ", " + lit(clip(e.venue, 80) || "Oin Kitchen") + ", " + lit(clip(e.desc, 400)) + ", " + int((String(e.price || "").match(/\d[\d,]*/) || ["0"])[0].replace(/,/g, ""), 0) + ", " + lit(["s", "m", "l"].includes(e.size) ? e.size : "m");
      if (photoDirty(ph, eh[clip(e.title, 120) + "|" + e.date])) withP.push("(" + core + ", " + lit(ph) + ")");
      else noP.push("(" + core + ")");
    });
    const ECOLS = "title, event_date, event_time, venue, description, price, thumb_size";
    const ESET = "event_time = excluded.event_time, venue = excluded.venue, description = excluded.description, price = excluded.price, thumb_size = excluded.thumb_size";
    for (const c of chunks(withP)) await run("insert into events (" + ECOLS + ", photo) values " + c.join(", ") + " on conflict (title, event_date) do update set " + ESET + ", photo = excluded.photo");
    for (const c of chunks(noP)) await run("insert into events (" + ECOLS + ") values " + c.join(", ") + " on conflict (title, event_date) do update set " + ESET);
    await run("delete from events where (title, event_date) not in (values " + evs.map((e) => "(" + lit(clip(e.title, 120)) + ", " + lit(e.date) + "::date)").join(", ") + ")");
  } else await run("delete from events");
  };
  const doOffers = async () => {
  if (Array.isArray(m.offers)) {
    const offs = m.offers.filter((o) => o && /^[A-Z0-9]{3,12}$/.test(String(o.code)));
    if (offs.length) {
      await run("insert into redeem_codes (code, title, active) values " + offs.map((o) => "(" + lit(o.code) + ", " + lit(clip(o.title, 60) || "Free food") + ", true)").join(", ") + " on conflict (code) do update set title = excluded.title, active = true");
      await run("delete from redeem_codes where code <> all (" + arr(offs.map((o) => o.code)) + ")");
    } else await run("delete from redeem_codes");
    await run("delete from redeem_code_items");
    const items = [];
    offs.forEach((o) => (o.items || []).forEach((i) => { if (i.pt === "Half" || i.pt === "Full") items.push("(" + lit(o.code) + ", " + lit(i.name) + ", " + lit(i.pt) + ")"); }));
    for (const c of chunks(items)) await run("insert into redeem_code_items (code, dish_id, portion) select v.code, d.id, v.portion from (values " + c.join(", ") + ") as v(code, dname, portion) join dishes d on d.name = v.dname on conflict do nothing");
  }
  };
  const doSettings = async () => {
  const s = m.settings || {};
  await run("update app_settings set delivery_fee = " + Math.max(0, int(s.fee, 35)) + ", free_delivery_above = " + Math.max(0, int(s.freeAbove, 399)) + ", updated_at = now() where id = 1");
  const icons = (m.authi || []).slice(0, 3).map((a, i) => "(" + (i + 1) + ", " + lit(clip(a.icon, 30) || "Pizza") + ", " + lit(a.img || null) + ")");
  for (const c of chunks(icons)) await run("insert into login_icons (slot, symbol, photo) values " + c.join(", ") + " on conflict (slot) do update set symbol = excluded.symbol, photo = excluded.photo");
  };
  await Promise.all([doCats(), doSweets(), doEvents(), doSettings()]);
  await doDishes();
  await Promise.all([doCatDish(), doOffers()]);
  return { ok: true };
}

/* ------------------------------ router ------------------------------ */

const PUBLIC = {
  "GET menu": () => getMenu(),
  "POST login": login,
  "GET me": me,
  "POST redeem": redeem,
  "POST order": placeOrder,
  "POST rate": rate,
  "POST register": register,
  "POST admin-login": adminLogin,
};
const ADMIN = {
  "GET admin-data": () => adminData(),
  "PUT admin-menu": syncMenu,
  "POST admin-order": adminOrder,
  "POST admin-reg": adminReg,
  "POST admin-user": adminUser,
};

function send(res, code, obj, cache) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", cache || "no-store");
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") return req.body ? JSON.parse(req.body) : {};
    if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString() || "{}");
    return req.body;
  }
  const parts = [];
  for await (const c of req) parts.push(c);
  const t = Buffer.concat(parts).toString();
  return t ? JSON.parse(t) : {};
}

module.exports = async (req, res) => {
  try {
    if (loadErr) return send(res, 200, { ok: false, step: "loading _db.js", reason: String(loadErr && loadErr.message || loadErr) });
    const path = new URL(req.url, "http://x").pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "").replace(/\//g, "-");
    if (path === "health") {
      const out = { ok: false, database: "not connected" };
      // Safe facts about the two settings (never the key itself), to spot a bad paste.
      let host = "", pathLen = 0;
      try { const u = new URL(URL_); host = u.host; pathLen = u.pathname.length; } catch (e) { host = "NOT A VALID URL"; }
      out.settingsCheck = { urlHost: host, urlPathLength: pathLen, keyLength: KEY.length, keyStartsWith_jt_live_: KEY.startsWith("jt_live_") };
      const g0 = Date.now();
      try { const g = await fetch(URL_, { method: "GET", signal: AbortSignal.timeout(6000) }); out.reach = "gateway answered HTTP " + g.status + " in " + (Date.now() - g0) + " ms"; }
      catch (e) { out.reach = "gateway not reachable: " + (e && e.message ? e.message : e); }
      const t = await rawCall({ op: "table.list" });
      out.tableList = { status: t.status, ms: t.ms, reply: t.text.replace(/\s+/g, " ").slice(0, 160) };
      const q = await rawCall({ op: "sql", sql: "select 1 as ok" });
      out.sql = { status: q.status, ms: q.ms, reply: q.text.replace(/\s+/g, " ").slice(0, 160) };
      if (q.status === 200 && q.json && Array.isArray(q.json.rows)) { out.ok = true; out.database = "connected"; }
      return send(res, 200, out);
    }
    const key = req.method + " " + path;
    let fn = PUBLIC[key];
    if (!fn) {
      fn = ADMIN[key];
      if (!fn) throw new HttpError(404, "Not found");
      const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const ap = verify(auth);
      if (!ap || ap.r !== "admin") throw new HttpError(401, "Please log in as admin again");
    }
    const body = req.method === "GET" ? {} : await readBody(req);
    const ut = verify(String(req.headers["x-user-token"] || ""));
    const out = await fn(body, { user: ut && ut.r === "user" ? ut : null });
    const fresh = new URL(req.url, "http://x").searchParams.has("fresh");
    // The menu is the same for everyone, so let Vercel keep it for a few seconds (saves slow database calls).
    return send(res, 200, out, key === "GET menu" && !fresh ? "public, s-maxage=20, stale-while-revalidate=60" : null);
  } catch (e) {
    console.error(e);
    const code = e instanceof HttpError ? e.code : 500;
    try { return send(res, code, { error: code === 500 ? "Server error: " + (e && e.message) : e.message }); }
    catch (e2) { res.statusCode = 500; res.end("error"); }
  }
};
