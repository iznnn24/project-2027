import { getStore } from "@netlify/blobs";
import { createHash } from "node:crypto";

export const config = { path: "/api/*" };

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

// Verifies a Google ID token and returns the verified Gmail address (or null).
async function whoAmI(req) {
  const h = req.headers.get("authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  const cid = process.env.GOOGLE_CLIENT_ID;
  if (!token || !cid) return null;
  try {
    const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(token));
    if (!r.ok) return null;
    const p = await r.json();
    const ok =
      p.aud === cid &&
      String(p.email_verified) === "true" &&
      /@(gmail|googlemail)\.com$/i.test(p.email || "") &&
      Number(p.exp) * 1000 > Date.now();
    return ok ? p.email.toLowerCase() : null;
  } catch {
    return null;
  }
}

const keyFor = (email) => createHash("sha256").update(email).digest("hex").slice(0, 32);
const num = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));

export default async (req) => {
  const route = new URL(req.url).pathname.replace(/^\/api\/?/, "");
  const progress = getStore({ name: "progress", consistency: "strong" });
  const board = getStore({ name: "board", consistency: "strong" });

  if (route === "config") return json({ clientId: process.env.GOOGLE_CLIENT_ID || "" });

  // Public leaderboard (read). Emails are never exposed; "you" marks the caller's own row.
  if (route === "board" && req.method === "GET") {
    const email = await whoAmI(req);
    const mine = email ? keyFor(email) : null;
    const { blobs } = await board.list();
    const rows = await Promise.all(
      blobs.slice(0, 300).map(async (b) => {
        const v = await board.get(b.key, { type: "json" });
        return v ? { ...v, you: b.key === mine } : null;
      })
    );
    return json({ entries: rows.filter(Boolean).map(({ updated, ...x }) => x) });
  }

  // Everything below needs a verified Gmail.
  const email = await whoAmI(req);
  if (!email) return json({ error: "unauthorized" }, 401);
  const key = keyFor(email);

  if (route === "progress") {
    if (req.method === "GET") return json({ data: await progress.get(key, { type: "json" }) });
    if (req.method === "PUT") {
      const text = await req.text();
      if (text.length > 900000) return json({ error: "too large" }, 413);
      let d;
      try { d = JSON.parse(text); } catch { return json({ error: "bad json" }, 400); }
      if (!d || typeof d.profile !== "object" || typeof d.logs !== "object" || typeof d.foods !== "object")
        return json({ error: "bad shape" }, 400);
      await progress.setJSON(key, { profile: d.profile, logs: d.logs, foods: d.foods, updated: Date.now() });
      return json({ ok: true });
    }
    if (req.method === "DELETE") { await progress.delete(key); return json({ ok: true }); }
  }

  if (route === "board") {
    if (req.method === "PUT") {
      let d;
      try { d = await req.json(); } catch { return json({ error: "bad json" }, 400); }
      const name = String(d.name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 20);
      if (name.length < 2 || !/^\d{4}-\d\d-\d\d$/.test(String(d.week))) return json({ error: "bad input" }, 400);
      await board.setJSON(key, {
        name, week: d.week,
        streak: num(d.streak, 1000), eaten: num(d.eaten, 80000), burned: num(d.burned, 20000),
        updated: Date.now(),
      });
      return json({ ok: true });
    }
    if (req.method === "DELETE") { await board.delete(key); return json({ ok: true }); }
  }

  return json({ error: "not found" }, 404);
};
