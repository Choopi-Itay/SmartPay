# SmartPay — מדריך ארכיטקטורה, סכמת נתונים והקשר פיתוח

**עדכון אחרון:** 26 בדצמבר 2026  
**סביבת פיתוח וסטאק:** React Native `0.88.1`, Expo `~58.0.23`, React `19.3.0`, Supabase (`@supabase/supabase-js ^2.119.0` — PostgreSQL, Auth, Storage, RPC, Realtime), סקריפטי סנכרון ב-Node.js וב-Python (`requests` / `playwright` / `supabase-py`)  
**מנהל חבילות:** `npm` (`package-lock.json`)  
**שפה וכיווניות:** עברית (RTL מלא בכל רכיבי ה-UI)  
**קומיט אחרון שנבדק:** `aec6fc4` (`Remove browser profile and env from git tracking`)

---

## 1. מטרת המערכת ועקרונות ארכיטקטוניים

SmartPay היא אפליקציית ארנק חכם ומחשבון קופה בזמן אמת לצרכנים בישראל. מטרתה לענות בנקודת המכירה על השאלה: **איך הכי משתלם לשלם עכשיו ברשת/חנות הזו ובסכום הזה?**

מקורות הערך המושווים ומדורגים יחד:
1. **זיכויים מחנויות (`StoreCredit`)** — בעדיפות למימוש לפני פקיעת תוקף.
2. **שוברים ותווי קנייה (`Voucher` / `GiftCard`)** — מותג ספציפי או רב-רשתי / כללי.
3. **הטבות מועדונים והנחות מעמד חיוב (`ClubWallet` / `benefit_type = 'wallet'`)** — משויכות לכרטיסים ולמועדונים שבארנק המשתמש (`user_payment_methods`).
4. **כרטיסי אשראי (`CreditCard`)** — להשלמת יתרת התשלום או השוואת כרטיסים חלופיים, כולל זיהוי הכרטיס הספציפי שנושא את ההטבה כשיש כמה כרטיסים מאותו מנפיק.

**עקרון מנחה:** גישה מונחית-נתונים (Data-Driven) הנשענת על ישויות וקשרים ב-Supabase (`global_clubs`, `club_benefits`, `user_payment_methods`) תוך צמצום הדרגתי של Hardcode.

---

## 2. מבנה הפרויקט (Directory Structure)

```text
SmartPay/
├── App.js                              # Auth, אימות ביומטרי, Realtime, טעינת userPaymentMethods וניהול State גלובלי
├── index.js                            # נקודת כניסה של Expo
├── supabase.js                         # אתחול לקוח Supabase
├── app.json / eas.json / tsconfig.json # הגדרות Expo, EAS ו-TypeScript
├── AGENTS.md                           # הנחיות פיתוח Expo/RN לפרויקט
├── SMARTPAY_CONTEXT.md                 # מסמך תיעוד והקשר ארכיטקטוני (קובץ זה)
├── hist-crawler.ts / login-once.ts / test-wallets.ts # כלי סריקה/בדיקה למועדון הסתדרות
├── src/
│   ├── screens/
│   │   ├── AuthScreen.js               # התחברות והרשמה (Email/Password)
│   │   ├── CheckoutScreen.js           # מחשבון קופה, חיפוש רשתות, אסטרטגיות תשלום ומבצעי קטלוג
│   │   └── WalletScreen.js             # ניהול ארנק, סריקת זיכויים, שיתוף, מועדונים וכרטיסי אשראי
│   ├── components/
│   │   └── DeductCreditModal.js        # מודאל קיזוז חלקי של יתרת זיכוי/שובר
│   ├── services/
│   │   ├── walletService.js            # CRUD מול wallet_items, brands, item_brands ו-RPC לקיזוז יתרה
│   │   ├── clubBenefits.js             # שליפת global_clubs, user_payment_methods, התאמת כרטיסים, וחיפוש ב-club_benefits
│   │   ├── receiptScannerService.js    # צילום/בחירת תמונה, העלאה ל-Storage ופענוח AI
│   │   ├── shareService.js             # שיתוף ארנק מלא או שובר בודד לפי אימייל
│   │   ├── feedbackService.js          # דיווח על מועדונים חסרים
│   │   ├── buymeService.js             # שירות עזר ל-BuyMe
│   │   ├── clubIngestionService.js     # שירות הזרמה למועדונים
│   │   ├── ocrService.js               # שירות OCR
│   │   ├── walletCreditsService.js     # שירות זיכויים
│   │   └── testWalletService.js        # שירות בדיקה
│   └── utils/
│       └── optimizer.js                # מנוע החישוב האופטימלי (runOptimization) ו-getDaysUntilExpiry
├── scripts/
│   ├── hot_club.py                     # סנכרון מועדון הוט (hot) ישירות ל-club_benefits (requests / --browser)
│   ├── isracard_cards.py               # סנכרון כרטיסי והטבות ישראכרט (isracard) ל-club_benefits
│   ├── syncPais.js                     # סנכרון מפעל הפיס (תווים נטענים + קטלוג)
│   ├── syncBihad.js                    # סנכרון ביחד בשבילך (ההסתדרות)
│   ├── syncBuyMeCategory.js            # סנכרון קטגוריות Be Me
│   ├── syncHtzone.js                   # סנכרון קטלוג הייטקזון (htzone)
│   ├── enrichHtzoneAuth.js             # העשרת נתוני הייטקזון במצב מאומת
│   ├── enrichHtzoneBrowser.js          # העשרת נתוני הייטקזון דרך דפדפן
│   ├── syncAllClubs.js                 # הרצת סנכרון API דטרמיניסטי למועדונים
│   └── run-pais-sync.bat / run_hot_sync.bat / run_isracard_sync.bat # סקריפטי הרצה מקומיים ב-Windows
└── .github/workflows/
    ├── sync-pais.yml                   # cron: 0 0 * * * (00:00 UTC)
    ├── sync-clubs.yml                  # cron: 0 1 * * * (01:00 UTC)
    ├── buyme-sync.yml                  # cron: 0 2 * * * (02:00 UTC)
    ├── bihad-sync.yml                  # cron: 30 2 * * * (02:30 UTC)
    ├── sync-hot.yml                    # cron: 0 3 * * * (03:00 UTC) + fallback ל-Playwright ואימות ב-global_clubs
    └── sync-htzone.yml                 # cron: 0 4 * * * (04:00 UTC)
```

---

## 3. ארכיטקטורת שכבת הלקוח (פירוט טכני)

### א. `App.js`
- מאמת סשן Supabase (`getSession` + `onAuthStateChange`) ומפעיל אימות ביומטרי מקומי (`expo-local-authentication`).
- טוען במקביל `fetchBrands`, `fetchWalletItems` ו-`fetchUserPaymentMethods`, ושומר `userPaymentMethods` ו-`clubsVersion` ב-State הגלובלי.
- מאזין ב-Realtime ל-`wallet_items` עם Debounce (`600ms`) ומעדכן מחדש את הארנק ואמצעי התשלום.

### ב. `src/services/clubBenefits.js`
- **ניהול cache (`15` דקות):** `cachedGlobalClubs`, `cachedChainsByKey`, ופונקציית `invalidateClubCache()`.
- **קטלוג ואמצעי תשלום:**
  - `fetchAllGlobalClubs(forceRefresh)` — קורא `id, club_key, display_name` מ-`global_clubs`.
  - `fetchUserPaymentMethods()` — שולף מ-`user_payment_methods` כולל קשרי FK ל-`club:club_id` ו-`issuer_club:issuer_club_id`.
  - `fetchUserActiveClubKeys()` ו-`fetchUserSelectedClubs()` — מפיקים את המפתחות הפעילים מתוך `club_key` ו-`issuer_club_key`.
  - `addUserPaymentMethod(payload)` — מוסיף רשומה ל-`user_payment_methods` עם שדות **snake_case**: `method_type`, `club_id`, `issuer_club_id`, `last_4_digits`, `card_nickname`.
- **התאמת כרטיס להטבה (`matchEligiblePaymentMethods`):**
  - משווה `benefit.club_source` (לאחר הרחבה ב-`CLUB_SOURCE_ALIASES`) מול `club_key` (ניקוד גבוה יותר: `35` לכרטיס אשראי של המועדון, `25` לכרטיס לפי מנפיק, `10` לחברות מועדון).
  - מרכיב `displayLabel` כולל 4 ספרות אחרונות (`last_4_digits`) אם קיימות.
- **שליפת רשתות והטבות מ-`club_benefits`:**
  - `searchClubChainsByQuery`, `fetchAllActiveClubChains` — מסננים `is_active = true` ומנקים שמות מוצרים/דגמים.
  - `findWalletPaymentBenefits(storeName, activeClubKeys, paymentMethods)` — שולף `benefit_type = 'wallet'` ומעשיר כל הטבה ב-`eligibleCards`, `recommendedPaymentMethodId`, `recommendedCardLabel`, `recommendedCardKind`.
  - `findCatalogPromotions(storeName, activeClubKeys)` — שולף `benefit_type = 'catalog'`.

### ג. `src/utils/optimizer.js`
- **`deduplicateClubWallets`:** מאחד כפילויות זהות לפי `club_source::title::discount_percent` תוך שמירה על הטבות שונות באחוזים שונים ועדיפות להתאמה מדויקת לשם הרשת.
- **`buildSingleStrategy`:**
  - תומך בפריטי יתרה (`Voucher`, `GiftCard`, `StoreCredit`), זיכויים העומדים לפוג (`<= 30` ימים), והטבות מועדון/מעמד חיוב (`ClubWallet`).
  - בוחר בין ניצול שובר מותג לבין `ClubWallet` לפי גובה אחוז ההנחה המקסימלי.
  - מעביר לפריט ה-`ClubWallet` בתוכנית את `paymentMethodId`, `cardLabel` ו-`eligibleCards` כדי להמליץ על הכרטיס הספציפי (`שלם באמצעות ...`).
  - משלים יתרה בכרטיס אשראי ומפיק `cardComparisons`.
- **`runOptimization`:** מחזיר מסלול מומלץ ראשי ואסטרטגיות חלופיות (`club_only`, `direct_wallet`, והשוואות כרטיסים נוספות `card_<id>`).

### ד. `src/screens/CheckoutScreen.js`
- מחובר ל-`fetchUserSelectedClubs`, `searchClubChainsByQuery`, `findWalletPaymentBenefits`, `findCatalogPromotions`.
- בונה רשימת חנויות מאוחדת, משלב `paymentMethods` בקריאה ל-`findWalletPaymentBenefits`, ומעשיר `wallet_name` מתוך `clubsDisplayMap`.
- מעביר את התוצאות ל-`runOptimization` ומציג אסטרטגיות תשלום ומבצעי קטלוג.

### ה. `src/screens/WalletScreen.js`
- מנהל יתרות זיכויים/שוברים, החרגת פגי תוקף (`expiredAlertCard`), סריקת קבלות, שיתוף משפחתי/פרטני, וניהול מועדונים וכרטיסי אשראי (מודאל הוספת כרטיס עם בחירת מנפיק, מועדון משויך, 4 ספרות אחרונות וכינוי).
- **ראה סעיף 6 (פערים פעילים בקוד)** לגבי חוסר התאמה נוכחי בין `WalletScreen.js` ל-`src/services/clubBenefits.js`.

---

## 4. סכמת Supabase העדכנית (Database Schema)

| טבלה / RPC | תפקיד | שדות מרכזיים בקוד / DB |
| :--- | :--- | :--- |
| `wallet_items` | פריטי ארנק (זיכויים, שוברים, כרטיסים) | `id`, `user_id`, `title`, `item_type`, `original_amount`, `current_balance`, `discount_pct`, `expiry_date`, `barcode_data`, `receipt_image_url`, `is_locked`, `is_active` |
| `brands` | קטלוג רשתות/מותגים | `id`, `name` |
| `item_brands` | קישור רבים-לרבים בין `wallet_items` ל-`brands` | `item_id`, `brand_id` |
| `global_clubs` | קטלוג מועדונים ומנפיקי כרטיסים | `id`, `club_key`, `display_name`, `synced_items_count`, `last_sync_status`, `last_synced_at` |
| `user_payment_methods` | אמצעי תשלום ומועדונים בארנק המשתמש | `id`, `user_id`, `method_type` (`credit_card` / `club_membership`), `club_id`, `issuer_club_id`, `last_4_digits`, `card_nickname`, `created_at` |
| `club_benefits` | מאגר הטבות מאוחד (החליף את הטבלאות הנפרדות הישנות) | `id`, `external_id`, `club_source`, `benefit_type` (`wallet` / `catalog`), `is_active`, `title`, `supplier_name`, `short_description`, `description`, `terms_of_use`, `search_keywords`, `url`, `discount_percent` |
| `wallet_shares` / `voucher_shares` | שיתוף ארנק מלא או פריט בודד | `id`, `owner_id`, `owner_email`, `shared_with_email`, `item_id` |
| `missing_clubs` | דיווחים על מועדונים חסרים | `id`, `user_id`, `club_name`, `notes` |
| RPC: `deduct_wallet_item_balance` | קיזוז יתרת פריט בקופה | `p_item_id`, `p_amount`, `p_brand_name`, `p_notes` |

> **הערת DB עבור `hot`:** ב-`club_benefits` הושלמה בעבר אוכלוסיית `discount_percent` ב-`6,726` מתוך `6,743` שורות `wallet` של `hot`, והופעל טריגר `BEFORE INSERT OR UPDATE` לחילוץ אוטומטי. `scripts/hot_club.py` עדיין אינו שולח `discount_percent` מפורשות ב-payload (ראה סעיף 6).

---

## 5. סטטוס סנכרון מקורות נתונים (נכון ל-26.12.2026)

| `club_source` | סקריפט / Workflow | סטטוס | נתון מהלוג האחרון |
| :--- | :--- | :--- | :--- |
| `hot` | `scripts/hot_club.py` + `sync-hot.yml` + `run_hot_sync.bat` | פעיל (requests + fallback ל-Playwright) | `sync_hot.log` (26.12.2026): **7,272** הטבות פעילות (`3` כובו), קוד יציאה `0` |
| `isracard` | `scripts/isracard_cards.py` + `run_isracard_sync.bat` | פעיל (ללא Workflow ייעודי ב-`.github/workflows`) | `sync_isracard.log` (26.12.2026): **282** רשומות פעילות (`0` כובו), קוד יציאה `0` |
| `pais` | `scripts/syncPais.js` + `sync-pais.yml` + `run-pais-sync.bat` | פעיל | `logs/pais-sync.log` (26.12.2026): **2,224** הטבות פעילות (`215` תווים נטענים + `2,009` מוצרי קטלוג, `16` כובו), קוד יציאה `0` |
| `buyme` | `scripts/syncBuyMeCategory.js` + `buyme-sync.yml` | מוגדר ב-CI (`02:00 UTC`) | ללא לוג מקומי עדכני |
| `histadrut` | `scripts/syncBihad.js` + `bihad-sync.yml` | מוגדר ב-CI (`02:30 UTC`) | ללא לוג מקומי עדכני |
| `htzone` | `scripts/syncHtzone.js` + `enrichHtzone*.js` + `sync-htzone.yml` | מוגדר ב-CI (`04:00 UTC`) | דורש המשך שיפור פרסור מחירים/הטבות |

> ב-`git status` נכון ל-26.12.2026 יש שינויים לא מחויבים רק ב-3 קבצי לוג: `logs/pais-sync.log`, `sync_hot.log`, `sync_isracard.log`.

---

## 6. פערים פעילים, אי-התאמות ומשימות פתוחות

- [x] **סגירת יישור קו מלא למודל כרטיס אשראי מול מועדון משויך (26.12.2026):**
  - `clubBenefits.js` עודכן עם `club_type` ו-`synced_items_count`, ייצוא `setUserClubMembership`, `updateUserPaymentMethod`, `removeUserPaymentMethod`, פירמוט אחיד (`displayLabel`, `issuer_name`, `club_name`), `clubIds` / `linkedCardClubIds`, הבחנה מוחלטת בין `eligibleCards` (כרטיסים פיזיים בלבד) ל-`eligibleMemberships`, זיהוי מנפיקים דינמי מתוך `global_clubs`, ו-`paymentMode` (`billing_discount` מול `wallet_reload`).
  - `WalletScreen.js` הותאם ל-snake_case, נוספו עריכת כרטיס קיים ואישור מחיקה, ואינדיקציית `💳` למועדון שמקושר לכרטיס.
  - `optimizer.js` ו-`CheckoutScreen.js` עודכנו להציג במדויק איזה כרטיס לשלוף בקופה (`שלף ושלם עם ...`), לזהות הנחות מעמד חיוב, ולא להמליץ על חברות מועדון כאילו הייתה כרטיס אשראי.
- [x] **נרמול `discount_percent` ב-[hot_club.py](file:///c:/Users/User/SmartPay/scripts/hot_club.py) והקשחת הטריגר ב-PostgreSQL (26.12.2026):**
  - אומת שכל **13** שורות `wallet` של `hot` עם `discount_percent = null` (מתוך `6,856`) הן תחנות תדלוק בהנחה באגורות לליטר (`"עד 25 אגורות הנחה"` / `"25 אג הנחה"`), ולכן `null` תקין עבורן.
  - נוספה `parse_discount_percent` ב-`hot_club.py` עם פיצול ה-`upsert` לשתי קבוצות (`rows_with_pct` / `rows_without_pct`) כדי לא לשלוח `null` על שורות ללא אחוז.
  - הוקשח הטריגר `trg_populate_benefit_discount_percent` (`fn_populate_benefit_discount_percent`): שומר על `OLD.discount_percent` ב-`UPDATE` (אומת עם `BEGIN ... ROLLBACK` שהחזיר `3.5`), רץ רק על `benefit_type = 'wallet'`, מדלג על `"עד X%"`, ומגביל ל-`0 < pct <= 100`.
- [x] **ניקוי רשומות כפולות/משובשות ב-`global_clubs` (26.12.2026):**
  - `clubIngestionService.js` עודכן מ-`hitechzone` ל-`htzone` (ה-alias ב-`clubBenefits.js` נשמר לתאימות לאחור).
  - הועברו **2** השורות הפעילות ב-`club_brand_rules` (`סופר-פארם` 7%, `קסטרו` 15%) אל `htzone`, תוקן `display_name` / `card_nickname` ל-`הייטקזון (Hi-Tech Zone)`, ונמחקו הכפילויות `hitechzone` ו-`hot_consumer_club`. אומת בקריאה בלבד (`0` הפניות ישנות, `2` על `htzone`).
- [ ] **הגדרות `isracard` ב-CI ושיפור `htzone`:** החלטה אם להוסיף Workflow ייעודי ל-`isracard_cards.py` והמשך שיפור פרסור מחירי חברים ב-`htzone`.
- [x] **הקשחת `deactivate_stale_hot_benefits` ב-[hot_club.py](file:///c:/Users/User/SmartPay/scripts/hot_club.py) ו-Dry-Run חי (26.12.2026):**
  - נוספו `fetch_existing_active_hot_ids` (pagination דטרמיניסטי עם `.order("id").range(...)`), השוואת `is_active = True` בלבד, הגנת `incomplete` (`bool(queue)`), ודגל `--dry-run-deactivate`.
  - תוצאת dry-run חי (ללא כתיבה ל-DB): נסרקו **`7,265`** הטבות (`101` קטגוריות, `failed_calls = 0`), נותרו **`32`** קטגוריות בתור (`MAX_CATEGORY_REQUESTS = 600`) → **הכיבוי נחסם כמתוכנן ע"י `incomplete`**.
  - נתון אבחוני (ללא `incomplete`, עדיין `dry_run`): `7,355` פעילות ב-DB מול `7,265` בסריקה (`98.8%`), **`90`** מועמדות לכיבוי (חלקן פגות תוקף וחלקן עם תוקף עתידי / ללא תוקף).
- [ ] **הגדלת `MAX_CATEGORY_REQUESTS` ב-[hot_club.py](file:///c:/Users/User/SmartPay/scripts/hot_club.py):** לבחון העלאה מ-`600` (למשל ל-`900`, במסגרת `timeout-minutes: 45` ב-`sync-hot.yml`) כדי שכל התור יסתיים (`בתור 0`) וכיבוי `stale` יוכל לרוץ בבטיחות מלאה.
- [ ] **בדיקה חיה במכשיר:** הרצת `npx expo start -c --tunnel` ובדיקה חזותית/אינטראקטיבית של הוספה/עריכה/מחיקה של כרטיס ב-`WalletScreen` והמלצת קופה על רשת עם הנחת מעמד חיוב של `hot` (הבדיקה הלוגית ב-Node עברה `7/7`).
- [x] **בדיקת `brand_id` (`6b838f91-5aad-4289-9124-7fdca344f2b7`) ותיקון חיתוך 1,000 שורות ב-`fetchBrands` (26.12.2026):**
  - אומת ש-`6b838f91-5aad-4289-9124-7fdca344f2b7` **אינו** יתום — הוא קיים ב-`brands` (`name: 'אי פוסט'`), וכל `item_brands` (`6` שורות) תקינות (`0` יתומים).
  - הבדיקה חשפה באג אמיתי ב-[walletService.js](file:///c:/Users/User/SmartPay/src/services/walletService.js): `fetchBrands()` לא עשה pagination, ולכן בגלל מגבלת 1,000 השורות של PostgREST הוא חתך `124` מותגים מתוך `1,124` (כל מה שאחרי `'קפה לוגאנו'`). נוספה pagination עם `.range()`.

---

## 7. הנחיות פיתוח ותזכורות (מתוך `AGENTS.md`)

- לבדוק גרסת `expo` ב-`package.json` (`~58.0.23`) ותיעוד תואם ב-`https://docs.expo.dev/` לפני שימוש ב-API של Expo / React Native.
- להשתמש ב-`npx expo install <package>` להתקנת חבילות תואמות SDK.
- לשמור על עיצוב RTL קיים (`flexDirection: 'row-reverse'`) ועל שמות סגנונות במסכים קיימים.
- להקפיד לא להעלות ל-Git קבצי `.env`, פרופילי דפדפן (`.htzone-profile/`, `profile/`) או תוצרי build (הוסרו בקומיט `aec6fc4`).
- להריץ בדיקת סקירת שינויים לפני commit/push; לאחר אימות, לעדכן גם מסמך זה אם השתנתה הסכמה או החוזים בין המסכים לשירותים.
