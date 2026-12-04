// scripts/enrichHtzoneAuth.js
// העשרת מחירים והנחות של הייטקזון (htzone) באמצעות Cookie של משתמש מחובר.
// שימוש:
//   $env:HTZ_COOKIE="ה-Cookie מהדפדפן"
//   node scripts/enrichHtzoneAuth.js
// אופציונלי:
//   $env:HTZ_ENRICH_ONLY_MISSING="true"   # ברירת מחדל: מעשיר רק שורות שעדיין ללא מחיר
//   $env:HTZ_ENRICH_LIMIT="200"           # הגבלת כמות לבדיקה מהירה
//   $env:HTZ_ENRICH_CONCURRENCY="4"       # מקביליות עדינה
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const HTZ_COOKIE = (process.env.HTZ_COOKIE || '').trim();

const ONLY_MISSING = String(process.env.HTZ_ENRICH_ONLY_MISSING || 'true').toLowerCase() === 'true';
const LIMIT = Math.max(0, Number(process.env.HTZ_ENRICH_LIMIT || 0));
const CONCURRENCY = Math.min(8, Math.max(1, Number(process.env.HTZ_ENRICH_CONCURRENCY || 4)));
const DELAY_MS = Math.max(0, Number(process.env.HTZ_ENRICH_DELAY_MS || 150));

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('❌ חסרים SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}
if (!HTZ_COOKIE) {
  console.error('❌ חסר HTZ_COOKIE. העתק את ה-Cookie מבקשה באתר htzone.co.il (DevTools -> Network -> Request Headers -> Cookie).');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

function sleep(ms) {
  return ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function cleanText(raw) {
  return String(raw ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// חילוץ מחיר חבר מועדון, מחיר מקורי (line-through) או שווי שובר מתוך HTML מרונדר
function extractPricingFromHtml(html, title) {
  // בדיקה שהמשתמש אכן מחובר (אם עדיין מופיע members-only price, ה-Cookie פג תוקף)
  if (/Members-only price|sign in at www\.htzone\.co\.il/i.test(html) && !/text-\[22px\] font-bold/.test(html)) {
    return { loggedOut: true };
  }

  let memberPrice = null;
  let originalPrice = null;

  // 1. חיפוש תבנית ה-BuyBox המרכזי של הייטקזון (font-bold עם ₪)
  const mainPriceMatch =
    html.match(/text-\[(?:22|20|18|17)px\]\s+font-bold[^>]*>\s*(?:₪\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*₪)/i) ||
    html.match(/font-bold[^>]*>\s*₪\s*([\d,]+(?:\.\d+)?)\s*<\/span>/i);

  if (mainPriceMatch) {
    const rawNum = (mainPriceMatch[1] || mainPriceMatch[2] || '').replace(/,/g, '');
    const n = Number(rawNum);
    if (Number.isFinite(n) && n > 0) memberPrice = n;
  }

  // 2. חיפוש מחיר מקורי מחוק (line-through)
  const strikeMatch = html.match(/line-through[^>]*>\s*(?:₪\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*₪)/i);
  if (strikeMatch) {
    const rawNum = (strikeMatch[1] || strikeMatch[2] || '').replace(/,/g, '');
    const n = Number(rawNum);
    if (Number.isFinite(n) && n > 0) originalPrice = n;
  }

  // 3. אם אין מחיר מחוק, נבדוק אם הכותרת מציינת שובר בשווי X ₪ (למשל "שובר בשווי 200 ₪")
  if (!originalPrice && title) {
    const voucherValMatch = title.match(/(?:שווי|בערך|על סך)\s*([\d,]+)\s*₪/);
    if (voucherValMatch) {
      const v = Number(voucherValMatch[1].replace(/,/g, ''));
      if (Number.isFinite(v) && memberPrice && v > memberPrice) {
        originalPrice = v;
      }
    }
  }

  // 4. חיפוש אחוז הנחה מפורש בדף אם אין מחיר מספרי
  let discountPct = null;
  if (originalPrice && memberPrice && originalPrice > memberPrice) {
    discountPct = Math.round(((originalPrice - memberPrice) / originalPrice) * 100);
  } else {
    const pctMatch = html.match(/(\d{1,2})\s*%\s*הנחה/);
    if (pctMatch) discountPct = Number(pctMatch[1]);
  }

  if (!memberPrice && !discountPct) return { found: false };

  const parts = [];
  if (memberPrice) parts.push(`מחיר: ${memberPrice} ₪`);
  if (originalPrice && originalPrice > (memberPrice || 0)) parts.push(`במקום: ${originalPrice} ₪`);
  if (discountPct && discountPct > 0) parts.push(`הנחה: ${discountPct}%`);

  return {
    found: true,
    description: parts.join(' | '),
    terms_of_use: discountPct ? `${discountPct}% הנחה לחברי מועדון הייטקזון` : 'מחיר לחברי מועדון הייטקזון',
  };
}

async function fetchTargetRows() {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    let query = supabase
      .from('club_benefits')
      .select('external_id, title, url, description')
      .eq('club_source', 'htzone')
      .eq('is_active', true)
      .not('url', 'is', null)
      .range(from, from + PAGE - 1);

    if (ONLY_MISSING) {
      query = query.not('description', 'like', '%מחיר:%');
    }

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (LIMIT > 0 && rows.length >= LIMIT) return rows.slice(0, LIMIT);
    if (data.length < PAGE) break;
  }
  return rows;
}

async function enrich() {
  console.log('🔐 מתחיל העשרת מחירים מחוברת להייטקזון (htzone)...');
  const targets = await fetchTargetRows();
  console.log(`📋 נמצאו ${targets.length} פריטים לעיבוד (ONLY_MISSING=${ONLY_MISSING})`);
  if (targets.length === 0) return;

  let index = 0;
  let updated = 0;
  let skipped = 0;
  let authFailed = false;
  const updatesBuffer = [];

  async function flushUpdates() {
    if (updatesBuffer.length === 0) return;
    const batch = updatesBuffer.splice(0, updatesBuffer.length);
    for (const item of batch) {
      const { error } = await supabase
        .from('club_benefits')
        .update({ description: item.description, terms_of_use: item.terms_of_use })
        .eq('external_id', item.external_id);
      if (error) console.warn(`⚠️ שגיאה בעדכון ${item.external_id}:`, error.message);
    }
  }

  async function worker() {
    while (!authFailed) {
      const i = index++;
      if (i >= targets.length) break;
      const row = targets[i];

      try {
        const res = await fetch(row.url, {
          headers: {
            cookie: HTZ_COOKIE,
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml',
          },
          signal: AbortSignal.timeout(20000),
        });

        if (!res.ok) {
          skipped++;
          continue;
        }

        const html = await res.text();
        const parsed = extractPricingFromHtml(html, row.title);

        if (parsed.loggedOut) {
          authFailed = true;
          console.error('❌ נראה שה-HTZ_COOKIE לא מחובר או שפג תוקפו (הדף עדיין מציג Members-only).');
          break;
        }

        if (parsed.found) {
          updatesBuffer.push({
            external_id: row.external_id,
            description: parsed.description,
            terms_of_use: parsed.terms_of_use,
          });
          updated++;
        } else {
          skipped++;
        }

        if (updatesBuffer.length >= 25) {
          await flushUpdates();
        }

        if ((i + 1) % 100 === 0 || i + 1 === targets.length) {
          console.log(`  ⏳ התקדמות: ${i + 1}/${targets.length} | עודכנו: ${updated} | דולגו: ${skipped}`);
        }
      } catch {
        skipped++;
      }

      if (DELAY_MS > 0) await sleep(DELAY_MS);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  await flushUpdates();

  console.log(`✅ סיום העשרה מחוברת: עודכנו ${updated} פריטים, דולגו ${skipped}.`);
}

enrich().catch((err) => {
  console.error('❌ שגיאה בהעשרה:', err.message);
  process.exit(1);
});
