// Cloudflare Worker: checks the IITB placement blog every minute and
// sends a Telegram message for each new post.
// Needs: secrets INSTI_SESSION, TELEGRAM_TOKEN; D1 binding DB; cron "* * * * *".
// Chat ID is found automatically (send your bot any message once).
// Optional: text variable WATCH = comma-separated terms (companies, roll no.) -> 🚨 MATCH alerts.
// Optional: NTFY_TOPIC (+ NTFY_TOKEN) -> MATCH alerts also go to ntfy at max priority (best effort).

const API = "https://gymkhana.iitb.ac.in/instiapp/api/placement-blog?from=0&num=10";
const FAIL_ALERT_AFTER = 10; // consecutive failed runs (~10 min) before a "notifier failing" alert

const clean = (s) => (s || "").trim().replace(/^["']|["']$/g, "").trim();
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function plain(text, n = 200) {
  const t = (text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/\s+/g, " ").trim();
  return t.slice(0, n);
}

const key = (p) => String(p.id ?? p.guid ?? p.link);

function watchHits(env, p) {
  const terms = (env.WATCH || "").split(",").map((t) => t.trim()).filter(Boolean);
  const text = plain(`${p.title} ${p.content}`, 1e6).toLowerCase();
  return terms.filter((t) => {
    const e = t.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${e}([^a-z0-9]|$)`).test(text);
  });
}

async function setup(db) {
  await db.exec("CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER)");
  await db.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
}
const getMeta = async (db, k) => (await db.prepare("SELECT v FROM meta WHERE k = ?").bind(k).first())?.v ?? null;
const setMeta = (db, k, v) => db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(k, String(v)).run();

const tg = (env, method) => `https://api.telegram.org/bot${clean(env.TELEGRAM_TOKEN)}/${method}`;

async function chatId(env) {
  let id = await getMeta(env.DB, "chat_id");
  if (id) return id;
  const r = await fetch(tg(env, "getUpdates"));
  const j = await r.json();
  if (!j.ok) throw new Error(`telegram getUpdates: ${j.description}`);
  const msgs = j.result.map((u) => u.message || u.my_chat_member).filter((m) => m?.chat?.type === "private");
  if (!msgs.length) throw new Error("telegram: no chat yet - send your bot any message");
  id = String(msgs[msgs.length - 1].chat.id);
  await setMeta(env.DB, "chat_id", id);
  return id;
}

async function send(env, title, body, link, urgent = false) {
  let text = `${urgent ? "🚨 " : ""}<b>${esc(title)}</b>`;
  if (body) text += `\n\n${esc(body)}`;
  if (link) text += `\n\n<a href="${esc(link)}">Open post</a>`;
  const r = await fetch(tg(env, "sendMessage"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: await chatId(env), text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`telegram ${r.status}: ${j.description}`);

  if (urgent && env.NTFY_TOPIC) { // optional loud backup for matches; never blocks
    const headers = { "Content-Type": "application/json" };
    if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${clean(env.NTFY_TOKEN)}`;
    await fetch("https://ntfy.sh/", { method: "POST", headers, body: JSON.stringify({
      topic: clean(env.NTFY_TOPIC), title: title.slice(0, 250), message: (body || "").slice(0, 1000),
      priority: 5, tags: ["rotating_light"], ...(link ? { click: link } : {}) }) }).catch(() => {});
  }
}

async function fetchPosts(env) {
  const r = await fetch(API, {
    headers: { Cookie: `sessionid=${clean(env.INSTI_SESSION)}`, "User-Agent": "Mozilla/5.0", Accept: "application/json" },
  });
  if (!r.ok) throw Object.assign(new Error(`blog ${r.status}`), { status: r.status });
  let posts = await r.json();
  if (!Array.isArray(posts)) posts = posts.results || posts.data || [];
  return posts;
}

async function check(env) {
  const db = env.DB;
  await setup(db);

  let posts;
  try {
    posts = await fetchPosts(env);
  } catch (e) {
    const fails = Number(await getMeta(db, "fails") || 0) + 1;
    await setMeta(db, "fails", fails);
    const auth = e.status === 401 || e.status === 403;
    if ((auth && fails === 1) || fails === FAIL_ALERT_AFTER) {
      await send(env, auth ? "Placement notifier: login expired" : "Placement notifier: failing",
        auth ? "Get a fresh session_id from insti.app and update INSTI_SESSION in Cloudflare."
             : `Blog checks failing for ${fails} min: ${e.message}`).catch(() => {});
    }
    throw e;
  }
  await setMeta(db, "fails", 0);

  const seeded = (await db.prepare("SELECT COUNT(*) AS n FROM seen").first()).n > 0;
  let sent = 0;

  for (const p of [...posts].reverse()) { // oldest first
    const k = key(p);
    // Atomic claim: only one run can insert a given id, so each post alerts at most once.
    const res = await db.prepare("INSERT OR IGNORE INTO seen (id, at) VALUES (?, ?)").bind(k, Date.now()).run();
    if (res.meta.changes !== 1 || !seeded) continue;

    const hits = watchHits(env, p);
    const title = plain(p.title, 250) || "New placement blog post";
    try {
      await send(env, hits.length ? `MATCH (${hits.join(", ")}): ${title}` : title,
        plain(p.content), p.link, hits.length > 0);
      sent++;
    } catch (e) {
      // Un-claim so the next run retries this post instead of silently dropping it.
      await db.prepare("DELETE FROM seen WHERE id = ?").bind(k).run();
      throw e;
    }
  }
  return `${posts.length} fetched, ${sent} alerted${seeded ? "" : " (first run: saved existing posts)"}`;
}

export default {
  async scheduled(event, env, ctx) {
    try { console.log(await check(env)); }
    catch (e) { console.error(e.message); throw e; }
  },
  // Visiting the Worker URL runs one check. Add ?test=1 to send a test message.
  async fetch(req, env) {
    try {
      if (new URL(req.url).searchParams.has("test")) {
        await setup(env.DB);
        await send(env, "Placement notifier connected", "You'll get new placement blog posts here.", null);
        return new Response("test message sent");
      }
      return new Response(await check(env));
    } catch (e) { return new Response(`error: ${e.message}`, { status: 500 }); }
  },
};
