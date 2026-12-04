// scripts/enrichHtzoneBrowser.js
// העשרת מחירים של הייטקזון (htzone) מתוך הדפדפן ללא ריפרש אוטומטי שמאפס אימות בוט.
require('dotenv').config();
const path = require('path');
const readline = require('readline');
const { createClient } = require('@supabase/supabase-js');
const puppeteer = require('puppeteer');

const supabaseUrl = process.env.SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const ONLY_MISSING = String(process.env.HTZ_ENRICH_ONLY_MISSING || 'true').toLowerCase() === 'true';
const LIMIT = Math.max(0, Number(process.env.HTZ_ENRICH_LIMIT || 0));
const DELAY_MS = Math.max(1500, Number(process.env.HTZ_ENRICH_DELAY_MS || 5000));
const HEADLESS = String(process.env.HTZ_HEADLESS || 'false').toLowerCase() === 'true';
const PROFILE_DIR = path.resolve(process.cwd(), process.env.HTZ_PROFILE_DIR || '.htzone-profile');

if (!supabaseUrl || !supabaseKey) {
  console.error('❌ חסרים SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);

function sleep(ms) {
  return ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function askEnter(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, () => {
      rl.close();
      resolve();
    });
  });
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

async function extractPricing(page, title) {
  return page.evaluate((itemTitle) => {
    const bodyText = document.body ? document.body.innerText || '' : '';
    if (!bodyText || /Members-only price|sign in at www\.htzone\.co\.il/i.test(bodyText)) {
      return { found: false, reason: 'members_only_or_empty' };
    }

    const parseNum = (txt) => {
      const m = String(txt || '').match(/([\d,]+(?:\.\d+)?)/);
      if (!m) return null;
      const n = Number(m[1].replace(/,/g, ''));
      return Number.isFinite(n) && n > 0 ? n : null;
    };

    const leafNodes = [...document.querySelectorAll('body *:not(script):not(style):not(noscript)')].filter(
      (el) => el.children.length === 0
    );

    let memberPrice = null;
    for (const el of leafNodes) {
      const cls = String(el.className || '');
      const txt = (el.innerText || '').trim();
      if (!txt || !/₪/.test(txt) || /line-through/.test(cls)) continue;
      if (/text-\[(?:22|20|18|17)px\]/.test(cls) && /font-bold/.test(cls)) {
        const n = parseNum(txt);
        if (n) {
          memberPrice = n;
          break;
        }
      }
    }

    if (!memberPrice) {
      for (const el of leafNodes) {
        const cls = String(el.className || '');
        const txt = (el.innerText || '').trim();
        if (!/₪/.test(txt) || /line-through/.test(cls)) continue;
        if (/font-bold/.test(cls)) {
          const n = parseNum(txt);
          if (n) {
            memberPrice = n;
            break;
          }
        }
      }
    }

    let originalPrice = null;
    for (const el of leafNodes) {
      const cls = String(el.className || '');
      if (/line-through/.test(cls) && /₪/.test(el.innerText || '')) {
        const n = parseNum(el.innerText);
        if (n) {
          originalPrice = n;
          break;
        }
      }
    }

    if (!originalPrice && itemTitle && memberPrice) {
      const voucherMatch = String(itemTitle).match(/(?:שווי|בערך|על סך)\s*([\d,]+)\s*₪/);
      if (voucherMatch) {
        const v = Number(voucherMatch[1].replace(/,/g, ''));
        if (Number.isFinite(v) && v > memberPrice) {
          originalPrice = v;
        }
      }
    }

    let discountPct = null;
    if (originalPrice && memberPrice && originalPrice > memberPrice) {
      discountPct = Math.round(((originalPrice - memberPrice) / originalPrice) * 100);
    } else {
      const pctMatch = bodyText.match(/(\d{1,2})\s*%\s*הנחה/);
      if (pctMatch) discountPct = Number(pctMatch[1]);
    }

    if (!memberPrice && !discountPct) return { found: false, reason: 'no_price_found' };

    const parts = [];
    if (memberPrice) parts.push(`מחיר: ${memberPrice} ₪`);
    if (originalPrice && originalPrice > (memberPrice || 0)) parts.push(`במקום: ${originalPrice} ₪`);
    if (discountPct && discountPct > 0) parts.push(`הנחה: ${discountPct}%`);

    return {
      found: true,
      description: parts.join(' | '),
      terms_of_use: discountPct ? `${discountPct}% הנחה לחברי מועדון הייטקזון` : 'מחיר לחברי מועדון הייטקזון',
    };
  }, title);
}

async function run() {
  console.log('🌐 פותח דפדפן להייטקזון...');
  const targets = await fetchTargetRows();
  console.log(`📋 נמצאו ${targets.length} פריטים להעשרה (ONLY_MISSING=${ONLY_MISSING})`);
  if (targets.length === 0) return;

  const browser = await puppeteer.launch({
    headless: HEADLESS ? 'new' : false,
    userDataDir: PROFILE_DIR,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--lang=he-IL'],
  });

  try {
    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());
    await page.setViewport({ width: 1366, height: 900 });

    console.log(`\n🔗 פותח את הלינק הראשון בלבד:\n   ${targets[0].url}`);
    await page.goto(targets[0].url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});

    console.log('\n⏸️  עצור כאן: סמן "אני לא בוט" / התחבר בדפדפן, וחכה שהריפרש של האימות יסתיים.');
    await askEnter('👉 כשהדף גלוי ומוכן, לחץ Enter פעם אחת: ');

    let updated = 0;
    let skipped = 0;

    for (let i = 0; i < targets.length; i++) {
      const row = targets[i];
      try {
        if (i > 0) {
          await page.goto(row.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          await sleep(1500);
        }

        const res = await extractPricing(page, row.title);
        if (res && res.found) {
          const { error } = await supabase
            .from('club_benefits')
            .update({ description: res.description, terms_of_use: res.terms_of_use })
            .eq('external_id', row.external_id);

          if (error) {
            skipped++;
            console.log(`  ⚠️ [${i + 1}/${targets.length}] ${row.title} -> שגיאת DB: ${error.message}`);
          } else {
            updated++;
            console.log(`  ✅ [${i + 1}/${targets.length}] ${row.title} -> ${res.description}`);
          }
        } else {
          skipped++;
          console.log(`  ⏭️  [${i + 1}/${targets.length}] ${row.title} (${res?.reason || 'skip'})`);
        }
      } catch {
        skipped++;
        console.log(`  ⏭️  [${i + 1}/${targets.length}] ${row.title} (error)`);
      }

      if (i + 1 < targets.length) await sleep(DELAY_MS);
    }

    console.log(`\n✅ סיום העשרת דפדפן: עודכנו ${updated} פריטים, דולגו ${skipped}.`);
  } finally {
    await browser.close().catch(() => {});
  }
}

run().catch((err) => {
  console.error('❌ שגיאה בסקריפט הדפדפן:', err.message);
  process.exit(1);
});
