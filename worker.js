// Cloudflare Worker: checks the IITB placement blog every minute and
// sends an ntfy push for each new post.
// Needs: secrets INSTI_SESSION, NTFY_TOPIC; KV binding SEEN; cron "* * * * *".
// Optional: variable WATCH = comma-separated terms (companies, roll no.) for urgent alerts.

const API = "https://gymkhana.iitb.ac.in/instiapp/api/placement-blog?from=0&num=20";

const clean = (s) => (s || "").trim().replace(/^["']|["']$/g, "").trim();

function plain(text, n = 200) {
  const t = (text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/\s+/g, " ").trim();
  return t.slice(0, n);
}

const unescape = (s) => plain(s, 250);
const key = (p) => String(p.id ?? p.guid ?? p.link);

function watchHits(env, p) {
  const terms = (env.WATCH || "").split(",").map((t) => t.trim()).filter(Boolean);
  const text = plain(`${p.title} ${p.content}`, 1e6).toLowerCase();
  return terms.filter((t) => {
    const esc = t.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(text);
  });
}

async function notify(env, title, message, click, urgent = false) {
  const body = { topic: clean(env.NTFY_TOPIC), title: title.slice(0, 250), message: message.slice(0, 1000), priority: urgent ? 5 : 4 };
  if (urgent) body.tags = ["rotating_light"];
  if (click) body.click = click;
  const r = await fetch("https://ntfy.sh/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`ntfy ${r.status}: ${await r.text()}`);
}

async function check(env) {
  const raw = await env.SEEN.get("state");
  const s = raw ? JSON.parse(raw) : { seen: [], seeded: false, auth_alerted: false };

  const r = await fetch(API, {
    headers: {
      Cookie: `sessionid=${clean(env.INSTI_SESSION)}`,
      "User-Agent": "Mozilla/5.0",
      Accept: "application/json",
    },
  });

  if (r.status === 401 || r.status === 403) {
    if (!s.auth_alerted) {
      await notify(env, "Placement notifier: login expired",
        "Get a fresh session_id from insti.app and update the INSTI_SESSION secret in Cloudflare.");
      s.auth_alerted = true;
      await env.SEEN.put("state", JSON.stringify(s));
    }
    throw new Error(`blog ${r.status}`);
  }
  if (!r.ok) throw new Error(`blog ${r.status}`);

  let posts = await r.json();
  if (!Array.isArray(posts)) posts = posts.results || posts.data || [];

  const seen = new Set(s.seen);
  const fresh = posts.filter((p) => !seen.has(key(p)));
  const changed = fresh.length > 0 || !s.seeded || s.auth_alerted;

  if (s.seeded) {
    for (const p of [...fresh].reverse()) { // oldest first
      const hits = watchHits(env, p);
      const title = unescape(p.title) || "New placement blog post";
      await notify(env, hits.length ? `MATCH (${hits.join(", ")}): ${title}` : title,
        plain(p.content) || "(open to read)", p.link, hits.length > 0);
    }
  }
  s.seeded = true;
  s.auth_alerted = false;
  s.seen = [...fresh.map(key), ...s.seen].slice(0, 500);

  if (changed) await env.SEEN.put("state", JSON.stringify(s)); // KV writes only on change
  return `${posts.length} fetched, ${fresh.length} new`;
}

export default {
  async scheduled(event, env, ctx) {
    console.log(await check(env));
  },
  // Visiting the Worker URL runs one check and shows the result (handy for testing).
  async fetch(req, env) {
    try {
      return new Response(await check(env));
    } catch (e) {
      return new Response(`error: ${e.message}`, { status: 500 });
    }
  },
};
