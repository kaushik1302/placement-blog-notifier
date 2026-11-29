import html, json, os, re, urllib.error, urllib.request

API = "https://gymkhana.iitb.ac.in/instiapp/api/placement-blog?from=0&num=20"
SESSION = os.environ["INSTI_SESSION"].strip().strip('"\'').strip()
TOPIC = os.environ["NTFY_TOPIC"].strip().strip('"\'').strip()
STATE = "seen.json"
print(f"diag: session len={len(SESSION)} alnum={SESSION.isalnum()} | "
      f"topic len={len(TOPIC)} valid={bool(re.fullmatch(r'[A-Za-z0-9_-]{1,64}', TOPIC))}")


def load_state():
    try:
        with open(STATE) as f:
            return json.load(f)
    except FileNotFoundError:
        return {"seen": [], "auth_alerted": False, "seeded": False}


def save_state(s):
    with open(STATE, "w") as f:
        json.dump(s, f, indent=1)


def notify(title, message, click=None, priority=4):
    body = {"topic": TOPIC, "title": title[:250], "message": message[:1000], "priority": priority}
    if click:
        body["click"] = click
    req = urllib.request.Request(
        "https://ntfy.sh/", data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    try:
        urllib.request.urlopen(req, timeout=20).read()
    except urllib.error.HTTPError as e:
        print("ntfy error:", e.code, e.read()[:300])
        raise


def fetch_posts():
    req = urllib.request.Request(API, headers={
        "Cookie": f"sessionid={SESSION}",
        "User-Agent": "Mozilla/5.0",
        "Accept": "application/json",
    })
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.load(r)
    if isinstance(data, dict):
        data = data.get("results") or data.get("data") or []
    return data


def key(p):
    return str(p.get("id") or p.get("guid") or p.get("link"))


def plain(text, n=200):
    text = html.unescape(re.sub(r"<[^>]+>", " ", text or ""))
    return re.sub(r"\s+", " ", text).strip()[:n]


def main():
    s = load_state()
    try:
        posts = fetch_posts()
    except urllib.error.HTTPError as e:
        print("blog error:", e.code, e.read()[:300])
        if e.code in (401, 403) and not s["auth_alerted"]:
            notify("Placement notifier: login expired",
                   "Get a fresh session_id from insti.app and update the INSTI_SESSION secret.")
            s["auth_alerted"] = True
            save_state(s)
        raise
    s["auth_alerted"] = False

    seen = set(s["seen"])
    new = [p for p in posts if key(p) not in seen]

    if s["seeded"]:
        for p in reversed(new):  # oldest first
            notify(html.unescape(p.get("title") or "New placement blog post"),
                   plain(p.get("content")) or "(open to read)", p.get("link"))
    s["seeded"] = True

    s["seen"] = ([key(p) for p in new] + s["seen"])[:500]
    save_state(s)
    print(f"{len(posts)} fetched, {len(new)} new")


if __name__ == "__main__":
    main()
