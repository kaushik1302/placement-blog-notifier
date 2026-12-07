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
      "CREATE TABLE IF NOT EXISTS excluded (h TEXT PRIMARY KEY, at INTEGER);", // rolls a correction post says to disregard
    ].join("\n"));
    READY = true;
  }
  META = Object.fromEntries((await db.prepare("SELECT k, v FROM meta").all()).results.map((r) => [r.k, r.v]));
  if (META.schema !== "7") { // v6 also moves students named in "Correction | Day N ..." posts to that day: rebuild counts once
    await db.exec("DROP TABLE IF EXISTS placed;\nCREATE TABLE placed (h TEXT PRIMARY KEY, slot TEXT, post TEXT, at INTEGER, code TEXT);\nDELETE FROM posthash;\nDELETE FROM excluded;");
    await setMeta(db, "schema", "7");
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
// Departments: roll YY + programme letter + 4 digits. B.Tech: first 2 digits = dept code (23B0912 -> "B09").
// M.Tech/M.Sc numbers come in blocks that don't always line up with codes, so DEPTS also accepts
// year-specific ranges, which win over codes: "25M1581-1588=Materials, Manufacturing & Modelling".
// Ranges are matched to the nearest 10 (only the block, never the full roll number, is stored). "?" = unknown.
// Verified defaults; extend/override with the DEPTS text variable.
const DEFAULT_DEPTS = "B03=Chemical; B09,B10=CSE; B24,B25=MEMS; B27=Chemistry (BS); B30=Economics (BS); B42=Energy Science; M13=Energy Science; M15=IEOR";
const ELIG = {"17310":1,"17I17":1,"18005":1,"18410":1,"18423":1,"18I18":1,"19402":1,"19404":1,"19407":1,"19411":2,"19I17":1,"20306":1,"20402":3,"20403":1,"20407":2,"20410":3,"20411":3,"20417":2,"20423":1,"20427":1,"20430":1,"20436":2,"20446":1,"20U13":1,"21005":1,"21010":1,"21331":1,"21401":3,"21402":9,"21403":4,"21404":1,"21407":6,"21408":1,"21409":2,"21410":12,"21411":7,"21412":3,"21417":1,"21418":2,"21423":2,"21427":1,"21435":1,"21436":5,"21440":3,"21446":1,"21D07":3,"21D18":2,"22B000":3,"22B001":1,"22B003":3,"22B004":1,"22B005":3,"22B007":1,"22B030":1,"22B032":1,"22B033":1,"22B041":1,"22B043":1,"22B060":1,"22B062":2,"22B063":1,"22B072":2,"22B074":1,"22B102":1,"22B103":1,"22B105":1,"22B121":2,"22B125":1,"22B150":1,"22B151":1,"22B180":1,"22B181":3,"22B182":1,"22B183":2,"22B185":1,"22B210":1,"22B211":1,"22B213":1,"22B217":1,"22B220":3,"22B222":2,"22B223":1,"22B240":1,"22B241":1,"22B242":2,"22B244":2,"22B246":1,"22B250":3,"22B252":1,"22B272":2,"22B301":1,"22B360":3,"22B361":3,"22B362":4,"22B363":1,"22B390":6,"22B391":8,"22B392":7,"22B393":6,"22B394":8,"22B395":6,"22B396":9,"22B397":9,"22B398":8,"22B420":8,"22B421":8,"22B422":8,"22B423":7,"22B424":7,"22B450":7,"22B451":8,"22B452":7,"22D012":2,"22D013":1,"22D051":2,"22D052":1,"22D053":2,"22D063":2,"22D088":1,"22D096":1,"22D097":1,"22D105":1,"22D106":3,"22D126":1,"22D144":1,"22D162":2,"22D201":4,"23B000":7,"23B001":8,"23B002":5,"23B003":6,"23B004":6,"23B005":10,"23B006":7,"23B007":7,"23B008":2,"23B030":8,"23B031":7,"23B032":5,"23B033":8,"23B034":9,"23B035":7,"23B036":10,"23B037":8,"23B038":9,"23B039":10,"23B040":7,"23B041":9,"23B042":8,"23B043":9,"23B044":7,"23B060":7,"23B061":6,"23B062":8,"23B063":8,"23B064":9,"23B065":9,"23B066":7,"23B067":8,"23B068":10,"23B069":7,"23B070":9,"23B071":6,"23B072":10,"23B073":10,"23B074":10,"23B075":9,"23B076":7,"23B077":2,"23B090":8,"23B091":10,"23B092":9,"23B093":9,"23B094":8,"23B095":7,"23B096":10,"23B097":10,"23B098":9,"23B099":8,"23B100":8,"23B101":7,"23B102":8,"23B103":6,"23B104":9,"23B105":6,"23B106":9,"23B107":9,"23B108":4,"23B120":6,"23B121":8,"23B122":9,"23B123":8,"23B124":6,"23B125":6,"23B126":9,"23B127":4,"23B128":5,"23B129":8,"23B130":6,"23B131":4,"23B150":8,"23B151":8,"23B152":7,"23B153":7,"23B154":5,"23B180":5,"23B181":6,"23B182":6,"23B183":4,"23B184":5,"23B185":5,"23B186":2,"23B210":8,"23B211":8,"23B212":7,"23B213":9,"23B214":7,"23B215":8,"23B216":5,"23B217":8,"23B218":7,"23B219":6,"23B220":10,"23B221":6,"23B222":8,"23B223":8,"23B224":7,"23B225":8,"23B226":9,"23B227":8,"23B228":6,"23B229":7,"23B240":8,"23B241":8,"23B242":8,"23B243":8,"23B244":9,"23B245":8,"23B246":5,"23B247":8,"23B248":9,"23B249":9,"23B250":8,"23B251":9,"23B252":10,"23B253":4,"23B270":9,"23B271":8,"23B272":5,"23B273":1,"23B300":7,"23B301":8,"23B302":8,"23B303":4,"23B330":5,"23B331":6,"23B332":1,"23B360":6,"23B361":5,"23B362":5,"23B363":5,"23B420":9,"23B421":7,"23B422":7,"23B423":8,"23B424":6,"23D000":1,"23D087":2,"23M116":1,"24D000":1,"24M013":1,"24M014":1,"24M020":1,"24M021":1,"24M079":2,"24M081":1,"24M082":2,"24M083":9,"24M084":10,"24M085":1,"24M107":2,"24M109":7,"24M111":6,"24M113":3,"24M114":8,"24M116":2,"24M117":9,"24M118":7,"24M120":1,"24M121":1,"24M122":5,"24M142":1,"24M152":3,"24M153":2,"24M171":3,"24M172":2,"24M201":2,"24M202":1,"24M210":4,"24M211":5,"24M212":6,"24M213":6,"24M215":7,"24M216":4,"24M257":2,"25M000":5,"25M001":10,"25M002":9,"25M003":9,"25M004":8,"25M005":4,"25M012":8,"25M013":8,"25M014":8,"25M015":2,"25M020":8,"25M021":9,"25M022":2,"25M030":7,"25M031":7,"25M032":8,"25M033":5,"25M038":2,"25M039":6,"25M040":5,"25M041":3,"25M042":6,"25M043":7,"25M044":5,"25M045":7,"25M054":6,"25M055":6,"25M056":9,"25M057":10,"25M058":4,"25M059":7,"25M060":10,"25M061":5,"25M062":8,"25M063":5,"25M064":3,"25M074":3,"25M075":5,"25M076":9,"25M077":6,"25M078":6,"25M079":7,"25M080":6,"25M081":3,"25M083":5,"25M084":4,"25M092":6,"25M093":4,"25M094":5,"25M102":8,"25M103":2,"25M106":6,"25M107":4,"25M108":1,"25M109":1,"25M110":5,"25M111":3,"25M113":2,"25M114":1,"25M115":7,"25M116":6,"25M117":1,"25M118":3,"25M119":9,"25M120":1,"25M121":1,"25M122":2,"25M123":3,"25M124":8,"25M125":6,"25M126":3,"25M127":3,"25M134":7,"25M135":7,"25M136":3,"25M137":2,"25M142":5,"25M143":4,"25M144":3,"25M150":3,"25M151":8,"25M152":3,"25M153":5,"25M154":2,"25M158":7,"25M162":3,"25M163":5,"25M164":7,"25M165":3,"25M166":3,"25M167":7,"25M168":3,"25M169":1,"25M170":10,"25M171":3,"25M172":1,"25M173":2,"25M182":8,"25M183":7,"25M184":8,"25M185":9,"25M186":8,"25M187":9,"25M188":6,"25M190":6,"25M200":7,"25M201":4,"25M202":5,"25M203":1,"25M206":5,"25M220":7,"25M221":2,"25M222":8,"25M223":6,"25M224":8,"25M225":2,"25M226":9,"25M227":3,"25M228":8,"25M229":2,"25M252":4,"25N000":8,"25N001":8,"25N002":1,"25N004":9,"25N005":6,"25N006":10,"25N007":7,"25N008":6,"25N009":5,"25N010":7,"25N011":5,"25N012":2,"25N013":6,"25N014":8,"25N015":8,"25N016":4,"25N017":7,"25N018":4,"25N019":7,"25N020":7,"25N021":9,"25N022":9,"25N023":5,"25N024":3,"25N025":7,"25N026":6,"25N027":8,"25N028":6,"25N029":6,"25N030":5,"25N031":7,"25N032":3,"25N033":1,"25N045":5,"25N046":5,"25N052":7,"25N053":3}; // registered students per block (yy + letter + first 3 digits), from the participants list (old 9-character IDs keyed yy + programme + dept)
const PROGRAM = { B: "B.Tech", M: "M.Tech", N: "M.Sc", D: "PhD" };
// Old 9-character rolls (2017-2021 batches): YY + programme + 2-digit dept + 4 digits, e.g. 214010008 = 2021 PhD, dept 01.
const OLD_PROGRAM = { 0: "B.Tech", U: "B.Tech", D: "Dual Degree", I: "Dual Degree", 3: "M.Tech", 4: "PhD" };
const PROG_ORDER = ["B.Tech", "M.Tech", "M.Sc", "PhD", "Dual Degree", "Other"];
const progOf = (u) => (u.length === 5 ? OLD_PROGRAM[u[2]] : PROGRAM[u[2]]) || "Other";
function deptMap(env) { // returns unit -> { name (null if unknown), label shown in brackets }
  const codes = {}, ranges = [];
  for (const part of `${DEFAULT_DEPTS};${env.DEPTS || ""}`.split(";")) {
    const [keys, name] = part.split("=").map((x) => (x || "").trim());
    if (!keys || !name) continue;
    for (const k0 of keys.split(",")) {
      const k = k0.trim().toUpperCase(), m = k.match(/^(\d{2}[A-Z])(\d{4})\s*-\s*(?:\d{2}[A-Z])?(\d{4})$/);
      if (m) ranges.push({ yl: m[1], lo: Math.floor(+m[2] / 10), hi: Math.floor(+m[3] / 10), name: name === "?" ? null : name, label: `${m[1]}${m[2]}–${m[3]}` });
      else codes[k] = name === "?" ? null : name;
    }
  }
  return (u) => {
    for (let i = ranges.length - 1; i >= 0; i--) { const r = ranges[i]; if (u.slice(0, 3) === r.yl && +u.slice(3) >= r.lo && +u.slice(3) <= r.hi) return r; }
    const c = u.length === 5 ? `L${u.slice(3, 5)}` : u.slice(2, 5); // old rolls: "L" + dept, e.g. "L01"
    return { name: codes[c] ?? null, label: c };
  };
}
const NEG = /\bnot\s+(?:be\s+)?considered|disregard|withdrawn|revoked|cancell?ed|removed\s+from/i;
const ROLL = /\b(?:\d{2}[A-Z]\d{4}|\d{2}[0-9DIU]\d{6})\b/gi; // new (23B1021) and old (214010008, 21D070019) formats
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
  if (!changed.length) return added;
  const EXCL = new Map((await db.prepare("SELECT h, at FROM excluded").all()).results.map((x) => [x.h, x.at])); // small table, read once
  for (const [p] of changed) {
    const rolls = [...new Set(((p.content || "").match(ROLL) || []).map((r) => r.toUpperCase()))]
      .filter((r) => r.length === 7 || (+r.slice(0, 2) >= 15 && +r.slice(0, 2) <= 23)); // old 9-char rolls: 2015-2023 batches only
    // Sanity check: data rows in the post's table vs roll numbers actually read.
    const rows = ((p.content || "").match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || []).filter((r) => /<td/i.test(r)).length;
    if (rows > rolls.length || !rolls.length) WARN[key(p)] = `⚠️ Read ${rolls.length} roll number(s) but the post has ${rows || "no"} table row(s) — check this post manually; the count may be low.`;
    if (!rolls.length) continue;
    const slot = slotOf(p), k = key(p), now = Date.now(), pub = Date.parse(p.published) || now;
    // Corrections: a roll number in a sentence like "X (23B2723) should not be considered as selected" is removed, not added.
    const neg = new Set();
    for (const sent of (p.content || "").replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/gi, " ").split(/(?<=[.!?])\s+|\n/))
      if (NEG.test(sent)) for (const r of sent.match(ROLL) || []) neg.add(r.toUpperCase());
    let n = 0;
    if (neg.size) {
      const hs = []; for (const r of neg) hs.push(await rollHash(db, r));
      await db.prepare("INSERT OR REPLACE INTO excluded (h, at) VALUES " + hs.map(() => "(?, ?)").join(", ")).bind(...hs.flatMap((h) => [h, pub])).run();
      for (const h of hs) EXCL.set(h, pub);
      n -= (await db.prepare(`DELETE FROM placed WHERE h IN (${hs.map(() => "?").join(",")})`).bind(...hs).run()).meta.changes || 0;
    }
    const pos = rolls.filter((r) => !neg.has(r)), rows2 = [];
    for (const r of pos) {
      const h = await rollHash(db, r);
      if (!(EXCL.get(h) > pub)) rows2.push([h, r.length === 9 ? r.slice(0, 5) : r.slice(0, 6)]); // skip rolls a later correction disregarded
    }
    // One query per post: rows go in as a JSON array (block: "25M158" = year + letter + 3 digits; old rolls "21401" = year + programme + dept).
    if (rows2.length) n += (await db.prepare("INSERT OR IGNORE INTO placed (h, slot, post, at, code) SELECT json_extract(value, '$[0]'), ?, ?, ?, json_extract(value, '$[1]') FROM json_each(?)")
      .bind(slot, k, now, JSON.stringify(rows2)).run()).meta.changes || 0;
    // "Correction | Day 6 Interim Selections": students listed here belong to this day, even if an earlier post put them elsewhere.
    if (rows2.length && /correct/i.test(p.title || "") && slot !== "other")
      await db.prepare("UPDATE placed SET slot = ? WHERE h IN (SELECT json_extract(value, '$[0]') FROM json_each(?))").bind(slot, JSON.stringify(rows2)).run();
    added[k] = n;
  }
  for (let i = 0; i < changed.length; i += 50) { // remember content hashes (2 params per row)
    const c = changed.slice(i, i + 50);
    await db.prepare("INSERT OR REPLACE INTO posthash (post, h) VALUES " + c.map(() => "(?, ?)").join(", "))
      .bind(...c.flatMap(([p, h]) => [key(p), h])).run();
  }
  return added;
}

// mode 2 = everyone; mode 1 = B.Tech/M.Tech/M.Sc only (no PhD, no old 9-character IDs).
const keepUnit = (u, mode) => mode === 2 || (u.length === 6 && !["PhD", "Other"].includes(progOf(u)));
async function statsText(env, mode = 2) {
  const db = env.DB;
  const all = (await db.prepare("SELECT slot, code, COUNT(*) AS n FROM placed GROUP BY slot, code").all()).results;
  const bySlot = {};
  for (const r of all) if (keepUnit((r.code || "").toUpperCase(), mode)) bySlot[r.slot] = (bySlot[r.slot] || 0) + r.n;
  const rows = Object.entries(bySlot).map(([slot, n]) => ({ slot, n }));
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
  for (const u of new Set([...Object.keys(ELIG), ...Object.keys(placedBy)])) {
    if (!/^\d{2}[A-Z]\d{3}$/.test(u) && !/^\d{2}[0-9DIU]\d{2}$/.test(u)) continue;
    if (!keepUnit(u, mode)) continue;
    const p = progOf(u), r = map(u);
    const name = r.name || `${r.label} (unmapped)`, sk = u.slice(2);
    const e = (prog[p] ||= { pl: 0, el: 0, d: {} });
    const d = (e.d[name] ||= { pl: 0, el: 0, c: sk, labels: new Set(), mapped: !!r.name });
    if (sk < d.c) d.c = sk; d.labels.add(r.label);
    d.pl += placedBy[u] || 0; d.el += ELIG[u] || 0;
    e.pl += placedBy[u] || 0; e.el += ELIG[u] || 0;
  }
  const lk = (l) => (/^\d/.test(l) ? l.slice(2) : l); // "25M1581–1588" sorts as "M1581…", "M04" as is
  const pct = (a, b) => (b ? ` (${(100 * a / b).toFixed(1)}%)` : "");
  const deptLines = Object.keys(prog).sort((a, b) => PROG_ORDER.indexOf(a) - PROG_ORDER.indexOf(b)).map((p) => {
    const e = prog[p];
    const items = Object.entries(e.d).sort((a, b) => a[1].c.localeCompare(b[1].c)).map(([n, d]) => `• ${esc(d.mapped ? `${n} (${[...d.labels].sort((x, y) => lk(x).localeCompare(lk(y))).join(", ")})` : n)}: <b>${d.pl}/${d.el}</b>${pct(d.pl, d.el)}`);
    return `<b>${p}: ${e.pl}/${e.el}</b>${pct(e.pl, e.el)}\n${items.join("\n")}`;
  });
  const allEl = Object.values(prog).reduce((a, e) => a + e.el, 0);
  const allPl = Object.values(prog).reduce((a, e) => a + e.pl, 0);
  const ppo = Math.max(0, parseInt(env.PPO, 10) || 0); // pre-placement offers (text variable PPO), counted on top of the blog selections
  if (ppo) lines.unshift(`PPOs: <b>${ppo}</b>`); // shown above the day-wise list
  const overall = `<b>Overall: ${allPl + ppo}/${allEl}</b>${pct(allPl + ppo, allEl)}`; // PPO holders are already in the registered list
  const head = mode === 1 ? "📊 <b>Status 1</b> · B.Tech, M.Tech, M.Sc (excl. PhD &amp; old IDs)" : "📊 <b>Status 2</b> · all students";
  const hint = mode === 1 ? "Send <b>status 2</b> for everyone incl. PhD &amp; old IDs." : "Send <b>status 1</b> for B.Tech, M.Tech, M.Sc only.";
  return { total: total + ppo, text: `${head}\n<b>Students placed: ${total + ppo}</b>${ppo ? ` (incl. ${ppo} PPOs)` : ""}\n${overall}\n\n${lines.join("\n")}\n\n🏛 <b>By department</b>\n\n${deptLines.join("\n\n")}\n\n<i>Placed / registered · unique rolls from "Selections" posts${ppo ? " + PPOs" : ""} · updated ${time}</i>\n${hint}` };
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
  for (let from = 0; from < 1500; from += 100) { // whole season: the blog had 800+ posts by Day 6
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
  const newlyPlaced = Object.values(added).some((v) => v !== 0);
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
    if (added[k]) body = `${added[k] > 0 ? `+${added[k]}` : `−${-added[k]}`} placed${added[k] < 0 ? " (correction)" : ""}${total != null ? ` · total ${total}` : ""}\n\n${body}`;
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
    const { text } = await statsText(env, /\b2\b/.test(m.text) ? 2 : 1); // "status" / "status 1" -> 1, "status 2" -> 2
    await tgCall(env, "sendMessage", { chat_id, text, parse_mode: "HTML" });
  } else {
    await tgCall(env, "sendMessage", { chat_id, text: "Send <b>status 1</b> (B.Tech, M.Tech, M.Sc) or <b>status 2</b> (everyone) for the current placement count.", parse_mode: "HTML" });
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
