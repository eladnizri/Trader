# סווינג פלוס

הגרסה הרב-משתמשית של אפליקציית הסווינג: בניית סטאפים על הגרף, מעקב אחרי עסקאות פתוחות ותחקור.
כל משתמש נכנס לחשבון משלו ומחבר מפתח נתוני שוק משלו.

- PWA בלי build: `index.html`, `style.css`, `app.js`, `sw.js`, `manifest.json`.
- אחרי כל שינוי ב-frontend: `python3 scripts/stamp_assets.py` (מעדכן את `?v=`, את `version.json` ואת `VERSION` ב-`sw.js`).
- בדיקות: `node tests/e2e.cjs --users <קובץ משתמשי בדיקה> [--old <עותק של האפליקציה האישית>] [--shots <תיקייה>] [--delete-b]`.
- בדיקת RLS: להריץ את `supabase/tests/rls.sql` ב-SQL Editor של Supabase. התוצאה צריכה להיות `rls ok`.

## Supabase
- `supabase/migrations/`: הטבלאות, ה-RLS והפונקציה `save_state` (כתיבה עם בדיקת גרסה).
- `supabase/functions/delete-account/`: מחיקת החשבון של המשתמש המחובר וכל השורות שלו.

## שכנות עם האפליקציה האישית
שתי האפליקציות יושבות על אותו origin ב-GitHub Pages. לכן:
- כל המפתחות ב-localStorage מתחילים ב-`mu_`.
- ה-caches של ה-service worker מתחילים ב-`swingplus-`, והוא מוחק רק אותם.
- ה-service worker רשום רק על הנתיב של האפליקציה הזו.
