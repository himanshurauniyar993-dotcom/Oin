// Quick self-check. Open /api/ping in the browser. It never shows keys or passwords.
module.exports = (req, res) => {
  const has = (a, b) => (process.env[a] || process.env[b] ? "set" : "MISSING");
  const out = { ok: true, node: process.version, settings: {
    JTECH_URL_or_DB_URL: has("JTECH_URL", "DB_URL"),
    JTECH_KEY_or_DB_KEY: has("JTECH_KEY", "DB_KEY"),
    ADMIN_USERNAME: has("ADMIN_USERNAME"),
    ADMIN_PASSWORD: has("ADMIN_PASSWORD"),
    SESSION_SECRET: has("SESSION_SECRET"),
  } };
  try { require("./[...path].js"); out.main = "api/[...path].js loads fine"; }
  catch (e) { out.main = "PROBLEM: " + String(e.message).split("\n")[0]; out.ok = false; }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(out));
};
