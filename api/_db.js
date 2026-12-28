// Talks to your SQL gateway. The URL and key come ONLY from environment variables.
const crypto = require("crypto");

const URL_ = (process.env.DB_URL || "").replace(/\/+$/, "");
const KEY = process.env.DB_KEY || "";
let found = null; // remembers which path and body field worked

function headers() {
  return { "Content-Type": "application/json", Authorization: "Bearer " + KEY, "x-api-key": KEY, apikey: KEY };
}

async function tryOne(path, field, sql) {
  const r = await fetch(URL_ + path, { method: "POST", headers: headers(), body: JSON.stringify({ [field]: sql }) });
  let j = null;
  try { j = await r.json(); } catch (e) { /* not json */ }
  return { ok: r.ok, status: r.status, json: j };
}

async function discover() {
  const paths = process.env.DB_SQL_PATH !== undefined ? [process.env.DB_SQL_PATH] : ["", "/sql", "/query", "/exec", "/execute", "/run"];
  const fields = process.env.DB_BODY_FIELD ? [process.env.DB_BODY_FIELD] : ["sql", "query", "statement"];
  for (const p of paths) {
    for (const f of fields) {
      try {
        const t = await tryOne(p, f, "select 1 as ok");
        if (t.ok && t.json && Array.isArray(t.json.rows)) return { p, f };
      } catch (e) { /* try next */ }
    }
  }
  return null;
}

// Runs ONE statement and returns the rows.
async function run(sql) {
  if (!URL_ || !KEY) throw new Error("DB_URL and DB_KEY are not set in Vercel");
  if (!found) {
    found = await discover();
    if (!found) throw new Error("Could not reach the database. Check DB_URL and DB_KEY (and DB_SQL_PATH / DB_BODY_FIELD if your gateway needs them).");
  }
  const t = await tryOne(found.p, found.f, sql);
  if (!t.ok || !t.json || t.json.error) throw new Error((t.json && t.json.error) || ("Database returned " + t.status));
  return t.json.rows || [];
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
  max = max || 60000;
  const out = []; let cur = [], n = 0;
  for (const r of rows) {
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

module.exports = { run, lit, int, arr, chunks, sign, verify, same, discoverState: () => found };
