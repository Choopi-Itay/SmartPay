"""
הורדת וסנכרון כל ההטבות של מועדון הוט (hot.co.il) ישירות ל-Supabase.
שימוש:
  python hot_club.py                  # requests רגיל + סנכרון ל-DB
  python hot_club.py --browser        # רינדור דרך Playwright + סנכרון ל-DB
  python hot_club.py --no-db          # הורדה לקבצים ב-out_hot בלבד ללא כתיבה ל-DB
  python hot_club.py --no-files       # סנכרון ישיר ל-DB בלבד ללא כתיבת קבצים מקומיים
פלט בתיקיית out_hot/: latest.json, latest.csv, קובץ עם חותמת זמן, והשוואה לריצה הקודמת.
"""
import csv
import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

API = "https://api.hot.co.il/api/website/2.0/getCategoryBenefits/"
SITE = "https://www.hot.co.il/"
CLUB_SOURCE = "hot"

# קטגוריות ראשיות שראינו בדף הבית. השאר מתגלות אוטומטית מתוך breadcrumbs של ההטבות.
SEEDS = [96, 817, 974, 936, 877, 777, 1022, 1066]
MAX_CATEGORY_REQUESTS = 600
MAX_PAGES_PER_CATEGORY = 60
DELAY = 1.2
RETRIES = 3
CHECKPOINT_EVERY = 25
DB_BATCH_SIZE = 100
DEACTIVATE_BATCH_SIZE = 200
MIN_KEEP_RATIO = float(os.getenv("HOT_MIN_KEEP_RATIO", "0.7"))

OUT = Path(__file__).parent / "out_hot"
OUT.mkdir(exist_ok=True)
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36"


# ---------- שליפה ----------
def make_post_requests():
    import requests
    s = requests.Session()
    s.headers.update({
        "User-Agent": UA,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "he-IL,he;q=0.9",
        "x-xsrf-token": "1",
        "Origin": "https://www.hot.co.il",
        "Referer": SITE,
    })

    def post(category, page):
        r = s.post(
            API,
            files={
                "page": (None, str(page)),
                "category": (None, str(category)),
                "sessionToken": (None, "null"),
            },
            timeout=40,
        )
        r.raise_for_status()
        return r.json()

    return post, lambda: None


def make_post_browser():
    from playwright.sync_api import sync_playwright
    p = sync_playwright().start()
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(locale="he-IL", user_agent=UA)
    page = context.new_page()

    last_err = None
    for attempt in range(1, RETRIES + 1):
        try:
            page.goto(SITE, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(2500)
            last_err = None
            break
        except Exception as e:
            last_err = e
            print(f"ניסיון {attempt}/{RETRIES} לטעינת {SITE} נכשל: {e}")
            time.sleep(2 * attempt)
    if last_err is not None:
        browser.close()
        p.stop()
        raise last_err

    js = """
    async ([url, category, pageNo]) => {
      const fd = new FormData();
      fd.append("page", pageNo); fd.append("category", category); fd.append("sessionToken", "null");
      const r = await fetch(url, {
        method: "POST",
        headers: { "accept": "application/json, text/plain, */*", "x-xsrf-token": "1" },
        body: fd,
        credentials: "include"
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    }"""

    def post(category, page_no):
        return page.evaluate(js, [API, str(category), str(page_no)])

    def close():
        try:
            browser.close()
        finally:
            p.stop()

    return post, close


def post_with_retry(post_fn, category, page_no, log=print):
    for attempt in range(1, RETRIES + 1):
        try:
            return post_fn(category, page_no)
        except Exception as e:
            if attempt == RETRIES:
                log(f"דילוג על קטגוריה {category} עמוד {page_no} אחרי {RETRIES} ניסיונות: {e}")
                return None
            wait_sec = 2.0 * attempt
            log(f"שגיאה בקטגוריה {category} עמוד {page_no} (ניסיון {attempt}/{RETRIES}), ממתין {wait_sec} שניות...")
            time.sleep(wait_sec)
    return None


# ---------- סריקה ----------
def crawl(post, on_checkpoint=None, log=print):
    benefits, queue, seen_cats, requests_made = {}, list(SEEDS), set(), 0
    failed_calls = []
    cats_processed = 0

    try:
        while queue and requests_made < MAX_CATEGORY_REQUESTS:
            cat = int(queue.pop(0))
            if cat in seen_cats:
                continue
            seen_cats.add(cat)
            page, total = 1, None
            while page <= MAX_PAGES_PER_CATEGORY:
                raw = post_with_retry(post, cat, page, log=log)
                requests_made += 1
                if raw is None:
                    failed_calls.append({"category": cat, "page": page})
                    break
                data = raw.get("data") or {}
                recs = data.get("records") or []
                meta = data.get("metaData") or data.get("metadata") or {}
                total = meta.get("totalResults", total)
                for r in recs:
                    rid = r["id"]
                    b = benefits.setdefault(rid, {"record": r, "queried_in": set()})
                    b["queried_in"].add(cat)
                    crumbs = [c["id"] for c in (r.get("breadcrumbs") or [])[:-1]]
                    for c in crumbs + list(r.get("categories") or []):
                        try:
                            c = int(c)
                        except (TypeError, ValueError):
                            continue
                        if c not in seen_cats and c not in queue:
                            queue.append(c)
                if not recs or not meta.get("hasMoreResults"):
                    break
                page += 1
                time.sleep(DELAY)
            cats_processed += 1
            log(f"קטגוריה {cat}: {total} תוצאות | סה\"כ ייחודיות {len(benefits)} | בתור {len(queue)}")
            if on_checkpoint and cats_processed % CHECKPOINT_EVERY == 0:
                on_checkpoint(benefits, sorted(seen_cats), failed_calls)
            time.sleep(DELAY)
    except KeyboardInterrupt:
        log("\nהסריקה הופסקה ידנית — שומר את הנתונים שנאספו עד כה...")

    return benefits, sorted(seen_cats), failed_calls, bool(queue)


# ---------- נרמול ----------
def clean_text(raw):
    s = re.sub(r"<br\s*/?>", " | ", str(raw or ""), flags=re.I)
    s = re.sub(r"<[^>]*>", " ", s)
    s = s.replace("&nbsp;", " ").replace("&quot;", '"').replace("&amp;", "&")
    s = re.sub(r"\s*\|\s*\|\s*", " | ", s)
    s = re.sub(r"\s+", " ", s)
    return re.sub(r"^\|\s*|\s*\|$", "", s).strip()


def percent(*texts):
    for t in texts:
        m = re.search(r"(\d+(?:\.\d+)?)\s*%", t or "")
        if m:
            return m.group(1)
    return ""


def normalize(b):
    r = b["record"]
    crumbs = [clean_text(c.get("title", "")) for c in (r.get("breadcrumbs") or [])[:-1]]
    clean = lambda v: "" if str(v).strip().lower() in ("null", "none") else clean_text(v or "")
    value, small, free = clean(r.get("value")), clean(r.get("small_text")), clean(r.get("free_text"))
    title = clean(r.get("title"))
    brand = clean(r.get("item_brand"))
    subcat = clean(r.get("item_category"))
    desc = clean(r.get("description"))
    blob = " ".join([value, small, free, desc])
    slug = re.sub(r"\s+", "-", title)
    return {
        "id": r["id"],
        "title": title,
        "brand": brand,
        "subcategory": subcat,
        "path": " > ".join([c for c in crumbs if c]),
        "value": value,
        "small_text": small,
        "description": desc,
        "free_text": free,
        "discount_percent": percent(value, small),
        "charge_time_discount": "כן" if "חיוב" in blob else "",
        "benefit_type": str(r.get("benefit_type") or r.get("type") or ""),
        "supplier_website": clean(r.get("supplierWebsite")),
        "expiry": (r.get("expiryDate") or "")[:10],
        "app_only": bool(r.get("is_app_only")),
        "members_only_price": bool(r.get("display_price_members_only")),
        "url": f"https://www.hot.co.il/הטבה/{r['id']}/{slug}",
    }


def diff(old, new):
    o, n = {x["id"]: x for x in old}, {x["id"]: x for x in new}
    added = [n[i]["title"] for i in n.keys() - o.keys()]
    removed = [o[i]["title"] for i in o.keys() - n.keys()]
    changed = [
        n[i]["title"]
        for i in n.keys() & o.keys()
        if (n[i]["value"], n[i]["small_text"], n[i]["description"])
        != (o[i]["value"], o[i]["small_text"], o[i]["description"])
    ]
    return added, removed, changed


def save_outputs(benefits, cats, failed_calls, write_stamped=True):
    items = sorted((normalize(b) for b in benefits.values()), key=lambda x: (x["path"], x["title"]))
    data = {
        "fetchedAt": datetime.now().isoformat(timespec="seconds"),
        "categoriesQueried": cats,
        "failedCalls": failed_calls,
        "benefits": items,
    }

    latest = OUT / "latest.json"
    prev = json.load(open(latest, encoding="utf-8")) if latest.exists() else None
    if write_stamped:
        stamp = datetime.now().strftime("%Y%m%d_%H%M")
        with open(OUT / f"hot_{stamp}.json", "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)

    with open(latest, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)

    cols = list(items[0].keys()) if items else [
        "id", "title", "brand", "subcategory", "path", "value", "small_text",
        "description", "free_text", "discount_percent", "charge_time_discount",
        "benefit_type", "supplier_website", "expiry", "app_only", "members_only_price", "url",
    ]
    with open(OUT / "latest.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(items)

    return items, prev


# ---------- סנכרון ישיר ל-Supabase ----------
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


def _is_expired(expiry_str: str) -> bool:
    s = (expiry_str or "").strip()
    if len(s) != 10:
        return False
    try:
        exp_date = datetime.strptime(s, "%Y-%m-%d").date()
        return exp_date < datetime.now().date()
    except ValueError:
        return False


def classify_hot_benefit_type(
    title: str,
    val_text: str,
    small_text: str,
    desc_text: str,
    free_text: str,
    disc_pct_str: str,
    charge_disc: str,
) -> str:
    combined = " ".join([title, val_text, small_text, desc_text, free_text]).strip()
    try:
        pct_num = float(disc_pct_str) if disc_pct_str else 0.0
    except ValueError:
        pct_num = 0.0

    looks_like_promo = bool(
        re.search(r"(^|\s)(מגוון|עד\s+\d+(?:\.\d+)?\s*%|\d+\s*₪\s*במקום)", combined)
        or pct_num > 45
    )
    if looks_like_promo:
        return "catalog"

    if pct_num > 0 or charge_disc:
        return "wallet"

    return "catalog"


def parse_discount_percent(disc_pct_str: str, *fallback_texts: str) -> float | None:
    """מחלץ אחוז הנחה מספרי תקין בלבד; לא הופך אגורות/שקלים או 'עד X%' לאחוז קבוע."""
    raw = clean_text(disc_pct_str)
    if raw:
        m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*%?", raw)
        if m:
            val = float(m.group(1))
            if 0 < val <= 100:
                return round(val, 2)

    for text in fallback_texts:
        t = clean_text(text)
        if not t:
            continue
        if re.search(r"עד\s+\d+(?:\.\d+)?\s*%", t):
            continue
        m = re.search(r"(?<!\d)(\d+(?:\.\d+)?)\s*%", t)
        if m:
            val = float(m.group(1))
            if 0 < val <= 100:
                return round(val, 2)

    return None


def map_hot_to_club_benefits(items: list[dict]) -> list[dict]:
    rows = []
    seen_ids = set()

    for item in items:
        raw_id = item.get("id")
        if raw_id is None or str(raw_id).strip() == "":
            continue

        ext_id = f"hot_{str(raw_id).strip()}"
        if ext_id in seen_ids:
            continue
        seen_ids.add(ext_id)

        title = clean_text(item.get("title"))
        if not title:
            continue

        supplier_name = clean_text(item.get("brand")) or "מועדון הוט"
        subcat = clean_text(item.get("subcategory"))
        path_str = clean_text(item.get("path"))
        val_text = clean_text(item.get("value"))
        small_text = clean_text(item.get("small_text"))
        desc_text = clean_text(item.get("description"))
        free_text = clean_text(item.get("free_text"))
        disc_pct = clean_text(item.get("discount_percent"))
        charge_disc = clean_text(item.get("charge_time_discount"))
        expiry = clean_text(item.get("expiry"))
        url = clean_text(item.get("url"))

        desc_parts = []
        if val_text:
            desc_parts.append(val_text)
        if disc_pct and disc_pct not in val_text:
            desc_parts.append(f"הנחה: {disc_pct}%")
        if charge_disc:
            desc_parts.append("הנחה במעמד החיוב")
        if desc_text and desc_text not in desc_parts:
            desc_parts.append(desc_text)
        if free_text and free_text not in desc_parts:
            desc_parts.append(free_text)

        terms_parts = []
        if expiry:
            terms_parts.append(f"בתוקף עד: {expiry}")
        if item.get("members_only_price"):
            terms_parts.append("מחיר לחברים בלבד")
        if item.get("app_only"):
            terms_parts.append("באפליקציה בלבד")

        keywords = " | ".join(
            dict.fromkeys([p for p in [path_str, subcat, supplier_name, title] if p])
        )

        benefit_type = classify_hot_benefit_type(
            title=title,
            val_text=val_text,
            small_text=small_text,
            desc_text=desc_text,
            free_text=free_text,
            disc_pct_str=disc_pct,
            charge_disc=charge_disc,
        )
        is_active = not _is_expired(expiry)
        parsed_pct = (
            parse_discount_percent(disc_pct, val_text, small_text)
            if benefit_type == "wallet"
            else None
        )

        row = {
            "external_id": ext_id,
            "club_source": CLUB_SOURCE,
            "benefit_type": benefit_type,
            "is_active": is_active,
            "title": title,
            "supplier_name": supplier_name,
            "short_description": (small_text or val_text or None),
            "description": (" | ".join(desc_parts) if desc_parts else None),
            "terms_of_use": (" | ".join(terms_parts) if terms_parts else None),
            "search_keywords": (keywords or None),
            "url": (url or None),
        }
        # לא שולחים discount_percent=None כדי לא לדרוס ערך ידני תקין ב-DB בעת upsert
        if parsed_pct is not None:
            row["discount_percent"] = parsed_pct

        rows.append(row)

    return rows


def fetch_existing_active_hot_ids(client, page_size: int = 1000) -> list[str]:
    """שולף באופן דטרמיניסטי את כל ה-external_id הפעילים של hot עם pagination."""
    existing: list[str] = []
    seen: set[str] = set()
    offset = 0
    while True:
        res = (
            client.table("club_benefits")
            .select("id, external_id")
            .eq("club_source", CLUB_SOURCE)
            .eq("is_active", True)
            .order("id")
            .range(offset, offset + page_size - 1)
            .execute()
        )
        batch = res.data or []
        for row in batch:
            eid = row.get("external_id")
            if eid and eid not in seen:
                seen.add(eid)
                existing.append(eid)
        if len(batch) < page_size:
            break
        offset += page_size
    return existing


def deactivate_stale_hot_benefits(
    client,
    active_ids: set[str],
    has_errors: bool,
    incomplete: bool = False,
    dry_run: bool = False,
    log=print,
) -> int:
    if has_errors:
        log(" דילוג על כיבוי רשומות ישנות של hot: היו שגיאות בשליפה.")
        return 0
    if incomplete:
        log(" דילוג על כיבוי רשומות ישנות של hot: הסריקה לא הושלמה (נותרו קטגוריות בתור).")
        return 0

    existing = fetch_existing_active_hot_ids(client)
    if not existing:
        log(" [stale] לא נמצאו רשומות פעילות קיימות של hot ב-DB.")
        return 0

    ratio = len(active_ids) / len(existing)
    if len(active_ids) < len(existing) * MIN_KEEP_RATIO:
        log(
            f" דילוג על כיבוי: נמצאו {len(active_ids)} פעילות לעומת {len(existing)} פעילות קיימות "
            f"(יחס {ratio:.1%}, סף {int(MIN_KEEP_RATIO * 100)}%)."
        )
        return 0

    stale_ids = [eid for eid in existing if eid not in active_ids]
    log(
        f" [stale] פעילות קיימות ב-DB: {len(existing)} | פעילות בסריקה: {len(active_ids)} "
        f"(יחס {ratio:.1%}) | מועמדות לכיבוי: {len(stale_ids)}"
    )
    if not stale_ids:
        return 0

    if dry_run:
        log(f" [DRY-RUN] לא בוצע כיבוי. דוגמה (עד 15): {stale_ids[:15]}")
        return 0

    deactivated = 0
    for i in range(0, len(stale_ids), DEACTIVATE_BATCH_SIZE):
        chunk = stale_ids[i:i + DEACTIVATE_BATCH_SIZE]
        client.table("club_benefits").update({"is_active": False}).eq("club_source", CLUB_SOURCE).in_("external_id", chunk).execute()
        deactivated += len(chunk)

    if deactivated > 0:
        log(f" סומנו כלא אקטיביות (is_active = false): {deactivated} הטבות שהוסרו מ-hot")
    return deactivated


def sync_hot_to_supabase(
    items: list[dict],
    has_errors: bool = False,
    incomplete: bool = False,
    dry_run_deactivate: bool = False,
    log=print,
):
    client = get_supabase_client()
    rows = map_hot_to_club_benefits(items)
    if not rows:
        raise RuntimeError("לא נמצאו רשומות תקינות של hot לסנכרון")

    # מפצלים ל-2 קבוצות כדי ש-PostgREST לא ימלא discount_percent=null עבור שורות שחסר בהן אחוז
    rows_with_pct = [r for r in rows if "discount_percent" in r]
    rows_without_pct = [r for r in rows if "discount_percent" not in r]
    uploaded = 0
    for group in (rows_with_pct, rows_without_pct):
        for i in range(0, len(group), DB_BATCH_SIZE):
            chunk = group[i:i + DB_BATCH_SIZE]
            client.table("club_benefits").upsert(chunk, on_conflict="external_id").execute()
            uploaded += len(chunk)
            if uploaded % 2500 == 0 or uploaded >= len(rows):
                log(f"  [DB] הועלו {uploaded} / {len(rows)} שורות ל-club_benefits...")
    log(
        f"  [DB] פירוט discount_percent: {len(rows_with_pct)} שורות עם אחוז, "
        f"{len(rows_without_pct)} שורות ללא אחוז (ללא דריסת ערכים קיימים)."
    )

    # משווים רק רשומות פעילות (is_active=True) מול רשומות פעילות קיימות ב-DB
    active_ids = {r["external_id"] for r in rows if r["is_active"]}
    deactivated = deactivate_stale_hot_benefits(
        client,
        active_ids,
        has_errors=has_errors,
        incomplete=incomplete,
        dry_run=dry_run_deactivate,
        log=log,
    )
    active_count = len(active_ids)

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
        log(f" אזהרה: לא נמצאה שורה עם club_key='{CLUB_SOURCE}' בטבלת global_clubs.")

    log(f" סנכרון hot הושלם: {active_count} הטבות פעילות ({len(rows)} סה\"כ עובדו, {deactivated} כובו).")


def main():
    use_browser = "--browser" in sys.argv
    write_files = "--no-files" not in sys.argv
    sync_db = "--no-db" not in sys.argv
    dry_run_deactivate = "--dry-run-deactivate" in sys.argv

    post, close = make_post_browser() if use_browser else make_post_requests()

    def checkpoint(ben, cats, fails):
        if write_files:
            save_outputs(ben, cats, fails, write_stamped=False)
            print(f"--- שמירת ביניים: {len(ben)} הטבות ייחודיות ---")

    try:
        benefits, cats, failed_calls, has_remaining_queue = crawl(post, on_checkpoint=checkpoint)
    except Exception as e:
        print("נכשל:", e)
        if not use_browser:
            print("אם זו שגיאת 403 או חסימה, נסה: python hot_club.py --browser")
        return 3
    finally:
        close()

    if has_remaining_queue:
        print(" אזהרה: הסריקה נעצרה כשעדיין נותרו קטגוריות בתור (incomplete).")

    sorted_items = sorted((normalize(b) for b in benefits.values()), key=lambda x: (x["path"], x["title"]))
    if write_files:
        items, prev = save_outputs(benefits, cats, failed_calls, write_stamped=True)
        msg = (
            f"נשמרו {len(items)} הטבות מ-{len(cats)} קטגוריות "
            f"(כשלים שדולגו: {len(failed_calls)}). "
            f"בהנחה בחיוב: {sum(1 for x in items if x['charge_time_discount'])}"
        )
        if prev:
            a, r, c = diff(prev["benefits"], items)
            msg += f" | חדשות {len(a)}, הוסרו {len(r)}, שונו {len(c)}"
            if a:
                msg += "\nחדשות: " + ", ".join(a[:15])
        print(msg)
    else:
        items = sorted_items

    if not items:
        print("⚠️ לא נאספו הטבות כלל. מדלג על עדכון ה-DB.")
        return 2

    if sync_db:
        sync_hot_to_supabase(
            items,
            has_errors=bool(failed_calls),
            incomplete=has_remaining_queue,
            dry_run_deactivate=dry_run_deactivate,
        )

    return 0


if __name__ == "__main__":
    sys.exit(main())
