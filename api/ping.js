// Quick self-check. Open /api/ping in the browser. It never shows keys or passwords.
module.exports = (req, res) => {
  const out = { ok: true, node: process.version, settings: {} };
  ["DB_URL", "DB_KEY", "ADMIN_USERNAME", "ADMIN_PASSWORD", "SESSION_SECRET"].forEach((k) => {
    out.settings[k] = process.env[k] ? "set" : "MISSING";
  });
  try { require("./[...path].js"); out.main = "api/[...path].js loads fine"; }
  catch (e) { out.main = "PROBLEM: " + String(e.message).split("\n")[0]; out.ok = false; }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(out));
};
