// Cloudflare Worker: checks the IITB placement blog every minute and
// sends a Telegram message for each new post.
// Needs: secrets INSTI_SESSION, TELEGRAM_TOKEN; D1 binding DB; cron "* * * * *".
// Chat ID is found automatically (send your bot any message once).
// Optional: text variable WATCH = comma-separated terms (companies, roll no.) -> 🚨 MATCH alerts.
// Placement stats: counts unique roll numbers in "Day X(.Y) ... Selections" posts -> pinned live message.
// Bot: reply to "status" via webhook (visit /?webhook=1 once to enable).
// Optional: DEPTS text variable to name department codes (see DEFAULT_DEPTS).
// Optional: NTFY_TOPIC (+ NTFY_TOKEN) -> MATCH alerts also go to ntfy at max priority (best effort).

const API = (from = 0, num = 30) => `https://gymkhana.iitb.ac.in/instiapp/api/placement-blog?from=${from}&num=${num}`;
const FAIL_ALERT_AFTER = 10; // consecutive failed runs (~10 min) before a "notifier failing" alert

const clean = (s) => (s || "").trim().replace(/^["']|["']$/g, "").trim();
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function plain(text, n = 200) {
  const t = (text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&zwnj;/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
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

// D1 free plan: max 50 queries per invocation, so queries are kept few and batched.
let READY = false, META = null;
async function setup(db) {
  if (!READY) {
    await db.exec([
      "CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER);",
      "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);",
      "CREATE TABLE IF NOT EXISTS placed (h TEXT PRIMARY KEY, slot TEXT, post TEXT, at INTEGER, code TEXT);",
      "CREATE TABLE IF NOT EXISTS posthash (post TEXT PRIMARY KEY, h TEXT);",
    ].join("\n"));
    READY = true;
  }
  META = Object.fromEntries((await db.prepare("SELECT k, v FROM meta").all()).results.map((r) => [r.k, r.v]));
  if (META.schema !== "2") { // v2 adds department code: rebuild counts once from the blog
    await db.exec("DROP TABLE IF EXISTS placed;\nCREATE TABLE placed (h TEXT PRIMARY KEY, slot TEXT, post TEXT, at INTEGER, code TEXT);\nDELETE FROM posthash;");
    await setMeta(db, "schema", "2");
    if (META.backfilled) { delete META.backfilled; await db.prepare("DELETE FROM meta WHERE k = 'backfilled'").run(); }
  }
}
const getMeta = async (db, k) => META?.[k] ?? null;
const setMeta = (db, k, v) => { (META ||= {})[k] = String(v); return db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(k, String(v)).run(); };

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

async function fetchPosts(env, from = 0, num = 30) {
  const r = await fetch(API(from, num), {
    headers: { Cookie: `sessionid=${clean(env.INSTI_SESSION)}`, "User-Agent": "Mozilla/5.0", Accept: "application/json" },
  });
  if (!r.ok) throw Object.assign(new Error(`blog ${r.status}`), { status: r.status });
  let posts = await r.json();
  if (!Array.isArray(posts)) posts = posts.results || posts.data || [];
  return posts;
}

// ---------- placement stats ----------
// Department codes: roll YY + program letter + 2-digit dept code + serial (e.g. 23B0912 -> "B09").
// Verified defaults; extend/override with the DEPTS text variable, e.g. "B21,B22=Mechanical; M11=Electrical".
const DEFAULT_DEPTS = "B03=Chemical; B09,B10=CSE; B24,B25=MEMS; B27=Chemistry (BS); B30=Economics (BS); B42=Energy Science; M13=Energy Science; M15=IEOR";
const ELIG = {"B00":70,"B03":84,"B04":42,"B06":83,"B07":66,"B09":88,"B10":69,"B12":72,"B13":10,"B15":37,"B18":41,"B21":77,"B22":83,"B24":87,"B25":35,"B27":25,"B30":28,"B33":12,"B36":32,"B39":67,"B42":75,"B45":22,"D00":2,"D01":3,"D05":5,"D06":2,"D08":3,"D09":2,"D10":4,"D12":1,"D14":1,"D16":2,"D20":4,"M00":45,"M01":28,"M02":21,"M03":35,"M04":33,"M05":42,"M06":31,"M07":38,"M08":41,"M09":15,"M10":31,"M11":73,"M12":34,"M13":19,"M14":13,"M15":33,"M16":32,"M17":21,"M18":55,"M19":6,"M20":25,"M21":32,"M22":55,"M25":6,"N00":60,"N01":58,"N02":66,"N03":16,"N04":10,"N05":10}; // eligible/registered students per code (from the participants list; legacy 9-digit IDs excluded)
const PROGRAM = { B: "B.Tech", M: "M.Tech", N: "M.Sc", D: "PhD" };
const PROG_ORDER = ["B.Tech", "M.Tech", "M.Sc", "PhD", "Other"];
function deptMap(env) {
  const map = {};
  for (const part of `${DEFAULT_DEPTS};${env.DEPTS || ""}`.split(";")) {
    const [codes, name] = part.split("=").map((x) => (x || "").trim());
    if (codes && name) for (const c of codes.split(",")) map[c.trim().toUpperCase()] = name;
  }
  return map;
}
const ROLL = /\b\d{2}[A-Z]\d{4}\b/gi;
const isSelection = (p) => /selection/i.test(p.title || "");
const slotOf = (p) => ((p.title || "").match(/Day\s*(\d+(?:\.\d+)?)/i) || [])[1] || "other";

let SALT = null;
const WARN = {}; // postKey -> warning text for this run
async function rollHash(db, roll) { // keyed hash: roll numbers themselves are never stored
  if (!SALT) {
    SALT = await getMeta(db, "salt");
    if (!SALT) { SALT = crypto.randomUUID(); await setMeta(db, "salt", SALT); }
  }
  return sha(`${SALT}:${roll}`);
}

// Adds every roll number from selection posts (oldest first). Returns {postKey: newlyCounted}.
// Multi-row inserts (20 rows = 100 params per query) keep D1 query counts low.
async function sha(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

async function tally(db, posts) {
  const added = {};
  const sel = [...posts].reverse().filter(isSelection);
  if (!sel.length) return added;
  // Only (re)count posts that are new or were edited since last time.
  const known = {};
  for (let i = 0; i < sel.length; i += 90) {
    const ids = sel.slice(i, i + 90).map(key);
    const rows = (await db.prepare(`SELECT post, h FROM posthash WHERE post IN (${ids.map(() => "?").join(",")})`).bind(...ids).all()).results;
    for (const r of rows) known[r.post] = r.h;
  }
  const changed = [];
  for (const p of sel) { const h = await sha(p.content || ""); if (known[key(p)] !== h) changed.push([p, h]); }
  for (const [p] of changed) {
    const rolls = [...new Set(((p.content || "").match(ROLL) || []).map((r) => r.toUpperCase()))];
    // Sanity check: data rows in the post's table vs roll numbers actually read.
    const rows = ((p.content || "").match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || []).filter((r) => /<td/i.test(r)).length;
    if (rows > rolls.length || !rolls.length) WARN[key(p)] = `⚠️ Read ${rolls.length} roll number(s) but the post has ${rows || "no"} table row(s) — check this post manually; the count may be low.`;
    if (!rolls.length) continue;
    const slot = slotOf(p), k = key(p), now = Date.now();
    let n = 0;
    for (let i = 0; i < rolls.length; i += 20) {
      const chunk = rolls.slice(i, i + 20), args = [];
      for (const r of chunk) args.push(await rollHash(db, r), slot, k, now, r.slice(2, 5)); // code = program letter + dept digits, e.g. "B09"
      const sql = "INSERT OR IGNORE INTO placed (h, slot, post, at, code) VALUES " + chunk.map(() => "(?, ?, ?, ?, ?)").join(", ");
      n += (await db.prepare(sql).bind(...args).run()).meta.changes || 0;
    }
    added[k] = n;
  }
  for (let i = 0; i < changed.length; i += 50) { // remember content hashes (2 params per row)
    const c = changed.slice(i, i + 50);
    await db.prepare("INSERT OR REPLACE INTO posthash (post, h) VALUES " + c.map(() => "(?, ?)").join(", "))
      .bind(...c.flatMap(([p, h]) => [key(p), h])).run();
  }
  return added;
}

async function statsText(env) {
  const db = env.DB;
  const rows = (await db.prepare("SELECT slot, COUNT(*) AS n FROM placed GROUP BY slot").all()).results;
  const total = rows.reduce((n, r) => n + r.n, 0);
  const days = {};
  for (const r of rows) {
    const d = r.slot === "other" ? "Other" : `Day ${r.slot.split(".")[0]}`;
    (days[d] ||= { n: 0, slots: [] }).n += r.n;
    if (r.slot.includes(".")) days[d].slots.push(`${r.slot}: ${r.n}`);
  }
  const order = Object.keys(days).sort((a, b) => (parseFloat(a.slice(4)) || 99) - (parseFloat(b.slice(4)) || 99));
  const time = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const lines = order.map((d) => `${d}: <b>${days[d].n}</b>${days[d].slots.length ? ` (${days[d].slots.sort().join(" · ")})` : ""}`);
  // Department-wise: placed / eligible per department, per programme and overall.
  const map = deptMap(env);
  const codeRows = (await db.prepare("SELECT code, COUNT(*) AS n FROM placed GROUP BY code").all()).results;
  const placedBy = {};
  for (const r of codeRows) placedBy[(r.code || "").toUpperCase()] = r.n;
  const prog = {};
  for (const c of new Set([...Object.keys(ELIG), ...Object.keys(placedBy)])) {
    const p = PROGRAM[c[0]] || "Other";
    const name = map[c] || (c ? `${c} (unmapped)` : "Unknown");
    const e = ((prog[p] ||= { pl: 0, el: 0, d: {} }));
    const d = (e.d[name] ||= { pl: 0, el: 0, c, codes: [], mapped: !!map[c] }); if (c < d.c) d.c = c; d.codes.push(c);
    d.pl += placedBy[c] || 0; d.el += ELIG[c] || 0;
    e.pl += placedBy[c] || 0; e.el += ELIG[c] || 0;
  }
  const pct = (a, b) => (b ? ` (${(100 * a / b).toFixed(1)}%)` : "");
  const deptLines = Object.keys(prog).sort((a, b) => PROG_ORDER.indexOf(a) - PROG_ORDER.indexOf(b)).map((p) => {
    const e = prog[p];
    const items = Object.entries(e.d).sort((a, b) => a[1].c.localeCompare(b[1].c)).map(([n, d]) => `• ${esc(d.mapped ? `${n} (${d.codes.sort().join(", ")})` : n)}: <b>${d.pl}/${d.el}</b>${pct(d.pl, d.el)}`);
    return `<b>${p}: ${e.pl}/${e.el}</b>${pct(e.pl, e.el)}\n${items.join("\n")}`;
  });
  const allEl = Object.values(prog).reduce((a, e) => a + e.el, 0);
  const allPl = Object.values(prog).reduce((a, e) => a + e.pl, 0);
  const overall = `<b>Overall: ${allPl}/${allEl}</b>${pct(allPl, allEl)}`;
  return { total, text: `📊 <b>Students placed: ${total}</b>\n${overall}\n\n${lines.join("\n")}\n\n🏛 <b>By department</b>\n\n${deptLines.join("\n\n")}\n\n<i>Placed / registered · unique rolls from "Selections" posts · updated ${time}</i>` };
}

async function tgCall(env, method, body) {
  const r = await fetch(tg(env, method), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}

// Keeps one pinned message in the chat up to date with the counts.
async function updateStats(env) {
  const db = env.DB, chat_id = await chatId(env);
  const { total, text } = await statsText(env);
  const msgId = await getMeta(db, "stats_msg");
  if (msgId) {
    const j = await tgCall(env, "editMessageText", { chat_id, message_id: Number(msgId), text, parse_mode: "HTML" });
    if (j.ok || /not modified/i.test(j.description || "")) return total;
  }
  const j = await tgCall(env, "sendMessage", { chat_id, text, parse_mode: "HTML", disable_notification: true });
  if (!j.ok) throw new Error(`telegram stats: ${j.description}`);
  await setMeta(db, "stats_msg", j.result.message_id);
  await tgCall(env, "pinChatMessage", { chat_id, message_id: j.result.message_id, disable_notification: true });
  return total;
}

// First run: count the whole season so far (up to 400 posts back), without alerts.
async function backfill(env) {
  const all = [];
  for (let from = 0; from < 400; from += 100) {
    const page = await fetchPosts(env, from, 100);
    all.push(...page);
    if (page.length < 100) break;
  }
  await tally(env.DB, all);
}

async function check(env) {
  const db = env.DB;
  await setup(db);
  for (const k in WARN) delete WARN[k];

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
  if (await getMeta(db, "fails") !== "0") await setMeta(db, "fails", 0);

  // Placement stats (edited selection posts are re-counted, so added rows are picked up).
  let rebuilt = false;
  if (!(await getMeta(db, "backfilled"))) { await backfill(env); await setMeta(db, "backfilled", 1); rebuilt = true; }
  const added = await tally(db, posts);
  const newlyPlaced = Object.values(added).reduce((a, b) => a + b, 0);
  let total = null;
  if (newlyPlaced || rebuilt || !(await getMeta(db, "stats_msg"))) total = await updateStats(env).catch((e) => { console.error(e.message); return null; });

  const seeded = (await db.prepare("SELECT 1 FROM seen LIMIT 1").first()) != null;
  const ids = posts.map(key);
  const seenIds = new Set((await db.prepare(`SELECT id FROM seen WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all()).results.map((r) => r.id));
  let sent = 0;

  if (!seeded) { // first ever run: remember current posts without alerting
    for (let i = 0; i < ids.length; i += 50)
      await db.prepare("INSERT OR IGNORE INTO seen (id, at) VALUES " + ids.slice(i, i + 50).map(() => "(?, ?)").join(", "))
        .bind(...ids.slice(i, i + 50).flatMap((id) => [id, Date.now()])).run();
    return `${posts.length} fetched, 0 alerted (first run: saved existing posts)`;
  }

  for (const p of [...posts].reverse()) { // oldest first
    const k = key(p);
    if (seenIds.has(k)) continue;
    // Atomic claim: only one run can insert a given id, so each post alerts at most once.
    const res = await db.prepare("INSERT OR IGNORE INTO seen (id, at) VALUES (?, ?)").bind(k, Date.now()).run();
    if (res.meta.changes !== 1 || !seeded) continue;

    const hits = watchHits(env, p);
    const title = plain(p.title, 250) || "New placement blog post";
    let body = plain(p.content);
    if (added[k]) body = `+${added[k]} placed${total != null ? ` · total ${total}` : ""}\n\n${body}`;
    if (WARN[k]) body = `${WARN[k]}\n\n${body}`;
    try {
      await send(env, hits.length ? `MATCH (${hits.join(", ")}): ${title}` : title,
        body, p.link, hits.length > 0);
      sent++;
    } catch (e) {
      // Un-claim so the next run retries this post instead of silently dropping it.
      await db.prepare("DELETE FROM seen WHERE id = ?").bind(k).run();
      throw e;
    }
  }
  return `${posts.length} fetched, ${sent} alerted`;
}

// ---------- bot commands (Telegram webhook) ----------
const STATUS_RE = /^\/?(status|stats|count|placed|placements|update|kitne)\b/i;

async function onTelegram(req, env) {
  const db = env.DB;
  await setup(db);
  const secret = await getMeta(db, "webhook_secret");
  if (!secret || req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) return new Response("forbidden", { status: 403 });
  const u = await req.json().catch(() => ({}));
  const m = u.message;
  if (!m?.text || String(m.chat?.id) !== String(await getMeta(db, "chat_id"))) return new Response("ok"); // only your chat
  const chat_id = m.chat.id;
  if (STATUS_RE.test(m.text.trim())) {
    const { text } = await statsText(env);
    await tgCall(env, "sendMessage", { chat_id, text, parse_mode: "HTML" });
  } else {
    await tgCall(env, "sendMessage", { chat_id, text: "Send <b>status</b> for the current placement count.", parse_mode: "HTML" });
  }
  return new Response("ok");
}

// One-time: point the bot's webhook at this Worker (visit /?webhook=1).
async function setWebhook(req, env) {
  const db = env.DB;
  await setup(db);
  await chatId(env); // make sure chat_id is saved before getUpdates stops working
  let secret = await getMeta(db, "webhook_secret");
  if (!secret) { secret = crypto.randomUUID().replace(/-/g, ""); await setMeta(db, "webhook_secret", secret); }
  const url = `${new URL(req.url).origin}/tg`;
  const j = await tgCall(env, "setWebhook", { url, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: true });
  return new Response(j.ok ? `webhook set: ${url}` : `webhook error: ${j.description}`, { status: j.ok ? 200 : 500 });
}

export default {
  async scheduled(event, env, ctx) {
    try { console.log(await check(env)); }
    catch (e) { console.error(e.message); throw e; }
  },
  // Visiting the Worker URL runs one check. Add ?test=1 to send a test message.
  async fetch(req, env) {
    try {
      const url = new URL(req.url), q = url.searchParams;
      if (req.method === "POST" && url.pathname === "/tg") return await onTelegram(req, env);
      if (q.has("webhook")) return await setWebhook(req, env);
      if (q.has("stats")) {
        await setup(env.DB);
        return new Response(`placed: ${await updateStats(env)} (pinned message updated)`);
      }
      if (q.has("test")) {
        await setup(env.DB);
        await send(env, "Placement notifier connected", "You'll get new placement blog posts here.", null);
        return new Response("test message sent");
      }
      return new Response(await check(env));
    } catch (e) { return new Response(`error: ${e.message}`, { status: 500 }); }
  },
};
