# מערכת שקילה — ניטור משקל בזמן אמת (4 סילו + מיכל שמן, עד 10 טון)

דף תצוגה מבצעי לקריאה בלבד המתארח ב-**GitHub Pages** (כולל אפליקציית Android), עם **שני קבצי Flow נפרדים ל-Node-RED**:

| קובץ Flow | ייעוד | Topics משודרים (`Retain: true`) |
| --- | --- | --- |
| [`nodered-flow-silos.json`](nodered-flow-silos.json) | **4 הסילו (`1`–`4`, עד 10 טון)** — תומך ב-1 או יותר רסברים (`ENABLED_TANKS`) | `{prefix}/tank/1` עד `{prefix}/tank/4` |
| [`nodered-flow-oil.json`](nodered-flow-oil.json) | **מיכל השמן המאוחד (`שמן`, עד 10 טון)** | `{prefix}/tank/5` |

## הפעלה מהירה
1. ייבאו אל Node-RED ברסברי של הסילו את [`nodered-flow-silos.json`](nodered-flow-silos.json) (ובמידת הצורך צמצמו את `ENABLED_TANKS` למיכלים שמחוברים לאותו Pi).
2. ייבאו אל Node-RED ברסברי של השמן את [`nodered-flow-oil.json`](nodered-flow-oil.json).
3. לחצו פעם אחת בכל רסברי על **`1. יצירת מפתח אבטחה ECDSA`** והוסיפו את ה-`publicKey` למערך `publicKeys` בראש [`index.html`](index.html).
4. חברו את החיישנים (אם חיישן מחזיר ק״ג במקום טון, שנו `scaleFactor` ל-`0.001`).

> **הרחבה עתידית ל-2 מיכלי שמן:** בעתיד ניתן להוסיף חזרה מיכל שמן שני (`id: 6`) ישירות במערך `tanks` ב-[`index.html`](index.html) בלי לשנות קוד.
