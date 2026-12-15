"""
הורדת מידע ציבורי על כרטיסי ישראכרט וההטבות שלהם (ללא התחברות) וסנכרון ל-Supabase.
שימוש:
  python isracard_cards.py                  # requests רגיל + שמירה ל-out/ + סנכרון ל-DB
  python isracard_cards.py --browser        # רינדור עם Playwright + שמירה + סנכרון ל-DB
  python isracard_cards.py --no-files       # סנכרון ישיר ל-DB בלבד ללא יצירת/כתיבת קבצים
  python isracard_cards.py --no-db          # הורדה לקבצים ב-out/ בלבד ללא כתיבה ל-DB
"""
import csv
import hashlib
import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib import robotparser

import requests
from bs4 import BeautifulSoup, Comment

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

BASE = "https://www.isracard.co.il"
CLUB_SOURCE = "isracard"
SLUGS = """flycard/private credit-cards/cashbackplus credit-cards/superfly credit-cards/lifestyle
credit-cards/w credit-cards/corporate credit-cards/hativat-golani credit-cards/mitnadvim
credit-cards/amdocs credit-cards/mezer credit-cards/hi-benefit credit-cards/veganfriendly
credit-cards/insurance credit-cards/extramembers credit-cards/ymas credit-cards/lahav
credit-cards/prepaidcard credit-cards/basic credit-cards/isracardtop credit-cards/isracardtop-mehadrin
credit-cards/basic-mehadrin credit-cards/ashmoret credit-cards/chever credit-cards/moadonhot
credit-cards/meshekard credit-cards/living credit-cards/isracardtop-vatik
credit-cards/world_elite_mastercard credit-cards/mami credit-cards/tov credit-cards/adif
credit-cards/nachon credit-cards/yoterhayalim credit-cards/yahad credit-cards/p100
credit-cards/yoter credit-cards/pextra credit-cards/business-card
pages/service/secured-credit-card/private""".split()
URLS = [f"{BASE}/{s}" for s in SLUGS]

SKIP_HEADINGS = {"רוצה שנחזור אלייך?", "רוצה לשמוע עוד?", "שנתקדם?"}
INVISIBLE_CHARS_RE = re.compile(r"[\u200b\u200c\u200d\u200e\u200f\ufeff]+")
OUT = Path(__file__).parent / "out"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36"
DB_BATCH_SIZE = 100
DEACTIVATE_BATCH_SIZE = 200
MIN_KEEP_RATIO = float(os.getenv("ISRACARD_MIN_KEEP_RATIO", "0.7"))


def clean_text(raw):
    s = str(raw or "")
    s = INVISIBLE_CHARS_RE.sub(" ", s)
    s = s.replace('""', '"')
    return re.sub(r"\s+", " ", s).strip()


def is_meaningful_title(title: str) -> bool:
    t = clean_text(title)
    if not t:
        return False
    if re.fullmatch(r"[-–—•·.,:;!?/\\|_*~`'\"]+", t):
        return False
    return True


def fetch_requests(url):
    r = requests.get(url, headers={"User-Agent": UA, "Accept-Language": "he-IL,he;q=0.9"}, timeout=30)
    r.raise_for_status()
    r.encoding = "utf-8"
    return r.text


def make_browser_fetcher():
    from playwright.sync_api import sync_playwright
    p = sync_playwright().start()
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(locale="he-IL", user_agent=UA)

    def fetch(url):
        page.goto(url, wait_until="networkidle", timeout=60000)
        return page.content()

    def close():
        try:
            browser.close()
        finally:
            p.stop()

    return fetch, close


def parse_card(url, html):
    soup = BeautifulSoup(html, "html.parser")
    for t in soup(["script", "style", "noscript", "header", "footer", "nav", "svg"]):
        t.decompose()
    for c in soup.find_all(string=lambda s: isinstance(s, Comment)):
        c.extract()

    blocks, last_h = [], None
    for s in soup.find_all(string=True):
        t = clean_text(s)
        if not t:
            continue
        h = s.find_parent(["h1", "h2", "h3", "h4"])
        if h is not None:
            if h is last_h:
                blocks[-1][2] += " " + t
            else:
                blocks.append(["h", int(h.name[1]), t])
                last_h = h
        else:
            last_h = None
            blocks.append(["p", 0, t])

    sections, cur = [], {"level": 0, "heading": "", "text": []}
    for kind, level, text in blocks:
        if kind == "h":
            sections.append(cur)
            cur = {"level": level, "heading": text, "text": []}
        else:
            cur["text"].append(text)
    sections.append(cur)
    sections = [
        {"level": s["level"], "heading": s["heading"], "text": "\n".join(s["text"]).strip()}
        for s in sections
        if s["heading"] or s["text"]
    ]

    h1 = next((s for s in sections if s["level"] == 1 and s["heading"] not in ("-",)), None)
    title = h1["heading"] if h1 else (clean_text(soup.title.string) if soup.title and soup.title.string else "")
    meta = soup.find("meta", attrs={"name": "description"})

    links = []
    for a in soup.find_all("a", href=True):
        txt = clean_text(a.get_text())
        if txt and a["href"].startswith("http"):
            links.append({"text": txt, "href": a["href"]})

    benefits, parent = [], ""
    for s in sections:
        if s["level"] == 2:
            parent = s["heading"]
        elif s["level"] == 3 and s["heading"] not in SKIP_HEADINGS and parent not in SKIP_HEADINGS:
            benefits.append({"group": parent, "title": s["heading"], "description": s["text"]})

    return {
        "url": url,
        "slug": url.replace(BASE + "/", ""),
        "title": title,
        "metaDescription": clean_text(meta["content"]) if meta and meta.get("content") else "",
        "tagline": h1["text"] if h1 else "",
        "benefits": benefits,
        "sections": sections,
        "links": links,
    }


def digest(card):
    return hashlib.sha1(
        json.dumps([card["tagline"], card["benefits"], card["sections"]], ensure_ascii=False, sort_keys=True).encode()
    ).hexdigest()


def save_outputs(cards, failed):
    OUT.mkdir(parents=True, exist_ok=True)
    data = {"fetchedAt": datetime.now().isoformat(timespec="seconds"), "failed": failed, "cards": cards}

    latest = OUT / "latest.json"
    prev = json.load(open(latest, encoding="utf-8")) if latest.exists() else None
    stamp = datetime.now().strftime("%Y%m%d_%H%M")
    json.dump(data, open(OUT / f"isracard_{stamp}.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    json.dump(data, open(latest, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    with open(OUT / "latest_benefits.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["כרטיס", "קבוצה", "הטבה", "תיאור", "קישור"])
        for c in cards:
            for b in c["benefits"]:
                w.writerow([c["title"], b["group"], b["title"], b["description"], c["url"]])

    with open(OUT / "latest_cards.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["כרטיס", "תיאור קצר", "מספר הטבות", "קישור"])
        for c in cards:
            w.writerow([c["title"], c["metaDescription"], len(c["benefits"]), c["url"]])

    if prev:
        old = {c["slug"]: c["hash"] for c in prev["cards"]}
        new = {c["slug"]: c["hash"] for c in cards}
        print("\nחדשים:", [s for s in new if s not in old])
        print("הוסרו:", [s for s in old if s not in new])
        print("שונו:", [s for s in new if s in old and new[s] != old[s]])
    print(f"\nסיום: {len(cards)} כרטיסים, {len(failed)} כשלים. הקבצים בתיקיית out/")


# ---------- סנכרון ל-Supabase ----------
def get_supabase_client():
    url = (os.getenv("SUPABASE_URL") or os.getenv("EXPO_PUBLIC_SUPABASE_URL") or "").strip()
    key = (
        os.getenv("SUPABASE_SERVICE_ROLE_KEY")
        or os.getenv("SUPABASE_ANON_KEY")
        or os.getenv("EXPO_PUBLIC_SUPABASE_ANON_KEY")
        or ""
    ).strip()
    if not url or not key:
        raise RuntimeError("חסרים משתני סביבה SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY")

    from supabase import create_client
    return create_client(url, key)


def load_global_clubs(client, log=print) -> dict[str, str]:
    """מחזיר מילון {club_key_lowercase: display_name} מתוך global_clubs."""
    clubs: dict[str, str] = {}
    try:
        res = client.table("global_clubs").select("club_key, display_name").execute()
        for row in (res.data or []):
            key = clean_text(row.get("club_key")).lower()
            if key:
                clubs[key] = clean_text(row.get("display_name"))
    except Exception as e:
        log(f"[WARN] לא ניתן לטעון global_clubs: {e}")
    return clubs


def load_existing_mappings(client, valid_clubs: dict[str, str], log=print) -> dict[str, str]:
    """טוען מיפויים קיימים מ-card_club_mappings ומאמת מול global_clubs."""
    mappings: dict[str, str] = {}
    try:
        res = (
            client.table("card_club_mappings")
            .select("card_slug, club_key")
            .eq("card_source", CLUB_SOURCE)
            .execute()
        )
        for row in (res.data or []):
            slug = clean_text(row.get("card_slug"))
            club_key = clean_text(row.get("club_key")).lower()
            if (
                slug
                and club_key
                and club_key != CLUB_SOURCE
                and (not valid_clubs or club_key in valid_clubs)
            ):
                mappings[slug] = club_key
    except Exception as e:
        log(f"[WARN] לא ניתן לטעון card_club_mappings: {e}")
    return mappings


def infer_club_key_for_card(card: dict, valid_clubs: dict[str, str]) -> str | None:
    """מנסה להתאים כרטיס ל-club_key חיצוני קיים ב-global_clubs ללא ערכים קשיחים."""
    if not valid_clubs:
        return None

    slug = clean_text(card.get("slug")).lower()
    title = clean_text(card.get("title")).lower()
    leaf = slug.split("/")[-1].replace("-", "_")

    candidates = [
        leaf,
        leaf.removeprefix("moadon"),
        leaf.removeprefix("club_"),
        leaf.removesuffix("_card"),
        leaf.removesuffix("hayalim"),
    ]
    if "fly" in leaf or "superfly" in leaf:
        candidates.append("fly_card")

    for cand in candidates:
        cand = cand.strip("_")
        if cand and cand != CLUB_SOURCE and cand in valid_clubs:
            return cand

    for club_key, display_name in valid_clubs.items():
        if club_key == CLUB_SOURCE:
            continue
        clean_display = re.sub(r"\([^)]*\)", "", display_name).strip().lower()
        if len(clean_display) >= 4 and clean_display in title:
            return club_key

    return None


def resolve_and_sync_mappings(client, cards: list[dict], log=print) -> dict[str, str]:
    """טוען מיפויים קיימים מה-DB, משלים התאמות ברורות מול global_clubs, ושומר מיפויים חדשים."""
    valid_clubs = load_global_clubs(client, log=log)
    mappings = load_existing_mappings(client, valid_clubs, log=log)
    newly_discovered: dict[str, str] = {}

    for card in cards:
        slug = clean_text(card.get("slug"))
        if not slug or slug in mappings:
            continue
        inferred = infer_club_key_for_card(card, valid_clubs)
        if inferred and inferred != CLUB_SOURCE:
            mappings[slug] = inferred
            newly_discovered[slug] = inferred

    if newly_discovered:
        new_rows = [
            {
                "card_source": CLUB_SOURCE,
                "card_slug": slug,
                "club_key": club_key,
            }
            for slug, club_key in newly_discovered.items()
        ]
        try:
            client.table("card_club_mappings").upsert(
                new_rows,
                on_conflict="card_source,card_slug,club_key",
            ).execute()
            log(f"[MAP] נוספו {len(new_rows)} מיפויים אוטומטיים ל-card_club_mappings: {newly_discovered}")
        except Exception as e:
            log(f"[WARN] לא ניתן לשמור מיפויים חדשים ל-card_club_mappings: {e}")

    return mappings


def map_cards_to_club_benefits(cards: list[dict], slug_to_club: dict[str, str] | None = None) -> list[dict]:
    slug_to_club = slug_to_club or {}
    rows = []
    seen_ids = set()

    for card in cards:
        slug = clean_text(card.get("slug"))
        card_title = clean_text(card.get("title")) or slug
        card_url = clean_text(card.get("url"))
        meta_desc = clean_text(card.get("metaDescription"))
        mapped_club = slug_to_club.get(slug)
        slug_key = re.sub(r"[^a-zA-Z0-9_-]+", "_", slug).strip("_") or "card"

        card_benefits = card.get("benefits") or []
        kept_any = False

        if card_benefits:
            for idx, b in enumerate(card_benefits, 1):
                b_title = clean_text(b.get("title"))
                group = clean_text(b.get("group"))
                desc = clean_text(b.get("description"))

                if not is_meaningful_title(b_title):
                    continue

                ext_id = f"{CLUB_SOURCE}_{slug_key}_{idx}"
                if ext_id in seen_ids:
                    continue
                seen_ids.add(ext_id)
                kept_any = True

                parts = [p for p in [card_title, group, b_title, slug, mapped_club] if p]
                keywords = " | ".join(dict.fromkeys(parts))
                full_desc = desc or meta_desc or None
                if full_desc and card_title and card_title not in full_desc:
                    full_desc = f"[{card_title}] {full_desc}"

                rows.append({
                    "external_id": ext_id,
                    "club_source": CLUB_SOURCE,
                    "benefit_type": "catalog",
                    "is_active": True,
                    "title": b_title,
                    "supplier_name": card_title or "ישראכרט",
                    "short_description": (group or meta_desc or None),
                    "description": full_desc,
                    "terms_of_use": None,
                    "search_keywords": (keywords or None),
                    "url": card_url,
                })

        if not kept_any and is_meaningful_title(card_title):
            ext_id = f"{CLUB_SOURCE}_{slug_key}_card"
            if ext_id not in seen_ids:
                seen_ids.add(ext_id)
                parts = [p for p in [card_title, slug, mapped_club] if p]
                keywords = " | ".join(dict.fromkeys(parts))
                rows.append({
                    "external_id": ext_id,
                    "club_source": CLUB_SOURCE,
                    "benefit_type": "catalog",
                    "is_active": True,
                    "title": card_title,
                    "supplier_name": "ישראכרט",
                    "short_description": (meta_desc or None),
                    "description": (clean_text(card.get("tagline")) or meta_desc or None),
                    "terms_of_use": None,
                    "search_keywords": (keywords or None),
                    "url": card_url,
                })

    return rows


def deactivate_stale_isracard(client, active_ids: set[str], has_errors: bool, log=print) -> int:
    if has_errors:
        log("[WARN] דילוג על כיבוי רשומות ישנות של isracard: היו שגיאות בשליפה.")
        return 0

    res = (
        client.table("club_benefits")
        .select("external_id")
        .eq("club_source", CLUB_SOURCE)
        .eq("is_active", True)
        .execute()
    )
    existing = [r.get("external_id") for r in (res.data or []) if r.get("external_id")]
    if not existing:
        return 0

    if len(active_ids) < len(existing) * MIN_KEEP_RATIO:
        log(
            f"[WARN] דילוג על כיבוי: נמצאו {len(active_ids)} רשומות לעומת {len(existing)} פעילות קיימות "
            f"(סף {int(MIN_KEEP_RATIO * 100)}%)."
        )
        return 0

    stale_ids = [eid for eid in existing if eid not in active_ids]
    if not stale_ids:
        return 0

    deactivated = 0
    for i in range(0, len(stale_ids), DEACTIVATE_BATCH_SIZE):
        chunk = stale_ids[i:i + DEACTIVATE_BATCH_SIZE]
        client.table("club_benefits").update({"is_active": False}).eq("club_source", CLUB_SOURCE).in_("external_id", chunk).execute()
        deactivated += len(chunk)

    if deactivated > 0:
        log(f"[INACTIVE] סומנו כלא אקטיביות (is_active = false): {deactivated} רשומות שהוסרו מ-isracard")
    return deactivated


def sync_isracard_to_supabase(cards: list[dict], has_errors: bool = False, log=print):
    client = get_supabase_client()
    slug_to_club = resolve_and_sync_mappings(client, cards, log=log)
    rows = map_cards_to_club_benefits(cards, slug_to_club=slug_to_club)
    if not rows:
        raise RuntimeError("לא נמצאו רשומות תקינות של isracard לסנכרון")

    for i in range(0, len(rows), DB_BATCH_SIZE):
        chunk = rows[i:i + DB_BATCH_SIZE]
        client.table("club_benefits").upsert(chunk, on_conflict="external_id").execute()

    active_ids = {r["external_id"] for r in rows}
    deactivated = deactivate_stale_isracard(client, active_ids, has_errors, log=log)
    active_count = sum(1 for r in rows if r["is_active"])

    now_iso = datetime.now(timezone.utc).isoformat()
    res = (
        client.table("global_clubs")
        .update({
            "synced_items_count": active_count,
            "last_synced_at": now_iso,
            "last_sync_status": "synced",
        })
        .eq("club_key", CLUB_SOURCE)
        .execute()
    )
    if not res.data:
        log(f"[INFO] לא נמצאה שורה עם club_key='{CLUB_SOURCE}' ב-global_clubs (דילוג על עדכון מונה מועדון).")

    log(f"[OK] סנכרון isracard הושלם: {active_count} רשומות פעילות ({len(rows)} סה\"כ עובדו, {deactivated} כובו).")


def main():
    use_browser = "--browser" in sys.argv
    write_files = "--no-files" not in sys.argv
    sync_db = "--no-db" not in sys.argv

    if use_browser:
        fetch, close = make_browser_fetcher()
    else:
        fetch, close = fetch_requests, lambda: None

    rp = robotparser.RobotFileParser()
    try:
        rp.parse(requests.get(BASE + "/robots.txt", headers={"User-Agent": UA}, timeout=15).text.splitlines())
    except Exception:
        rp = None

    cards, failed = [], []
    try:
        for i, url in enumerate(URLS, 1):
            if rp and not rp.can_fetch("*", url):
                print("robots.txt חוסם:", url)
                failed.append({"url": url, "error": "robots"})
                continue
            try:
                card = parse_card(url, fetch(url))
                card["hash"] = digest(card)
                if not card["benefits"] and len(card["sections"]) < 3:
                    print(f"[{i}/{len(URLS)}] {url}  אזהרה: מעט תוכן. אולי צריך --browser")
                else:
                    print("[{}/{}] {}  ({} הטבות)".format(i, len(URLS), card["title"][:40], len(card["benefits"])))
                cards.append(card)
            except Exception as e:
                print(f"[{i}/{len(URLS)}] נכשל {url}: {e}")
                failed.append({"url": url, "error": str(e)[:200]})
            time.sleep(1.0)
    finally:
        close()

    if write_files:
        save_outputs(cards, failed)

    if not cards:
        print("[WARN] לא נאספו כרטיסים כלל. מדלג על עדכון ה-DB.")
        return 2

    if sync_db:
        sync_isracard_to_supabase(cards, has_errors=bool(failed))

    return 0


if __name__ == "__main__":
    sys.exit(main())