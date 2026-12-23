# TankScale — דף נחיתה לניטור משקל 4 מיכלים (Raspberry Pi + Node-RED)

דף נחיתה סטטי ומהיר המיועד לאחסון חינמי ב-**GitHub Pages**, ומציג בזמן אמת את המשקל העדכני, אחוז המילוי ומגמת השינוי של **4 מיכלים** ישירות מ-**Raspberry Pi** המריץ **Node-RED**.

## הפרוטוקול הנבחר: MQTT over Secure WebSockets (WSS)

| רכיב | פרוטוקול / פורט | יתרון |
| --- | --- | --- |
| **Raspberry Pi (Node-RED)** | `MQTTS` (TLS, פורט `8883`) | צומת `mqtt out` מובנה ב-Node-RED, ללא התקנת חבילות וללא פתיחת פורטים בראוטר |
| **דף הנחיתה (GitHub Pages)** | `MQTT over WSS` (פורט `8084` / `8884`) | עובד ישירות מעל HTTPS בדפדפן (מחשב ומובייל) ללא שרת מתווך |
| **שמירת קריאה אחרונה** | `Retain: true` + `QoS 1` | מציג מיד את המשקל האחרון עם פתיחת הדף, גם בין דגימות |

## מבנה נתונים נתמך

### אפשרות א׳: Topic מאוחד לכל 4 המיכלים (`{prefix}/weights`)
```json
{
  "tanks": [
    { "id": 1, "weight": 742.5, "capacity": 1000 },
    { "id": 2, "weight": 518.0, "capacity": 1000 },
    { "id": 3, "weight": 890.2, "capacity": 1000 },
    { "id": 4, "weight": 145.8, "capacity": 1000 }
  ],
  "timestamp": "2026-12-23T16:45:00Z"
}
```

### אפשרות ב׳: Topic נפרד לכל מיכל (`{prefix}/1` .. `{prefix}/4`)
אפשר לשלוח מספר בודד (למשל `742.5`) או JSON:
```json
{ "weight": 742.5, "capacity": 1000, "name": "מיכל 1 — ראשי" }
```

## חיבור מהיר ל-Node-RED
1. ייבאו את הקובץ [`nodered-flow.json`](nodered-flow.json) אל Node-RED (`Ctrl+I` -> Import).
2. שנו את `TOPIC_PREFIX` לשם ייחודי (למשל `my-site/tanks`).
3. חברו את חיישני המשקל שלכם (HX711 / Modbus / Serial) אל `flow.set('tank1', ...)` עד `tank4`.
4. פתחו את דף הנחיתה, לחצו על אייקון ההגדרות, הזינו את אותו `Topic Prefix`, ושמרו.

> **טיפ לייצור (Production):** במקום Broker ציבורי כמו `broker.emqx.io`, מומלץ לפתוח חשבון חינמי ב-**HiveMQ Cloud Serverless** (חינם עד 10GB/חודש) ולהגדיר שם משתמש וסיסמה הן ב-Node-RED והן בהגדרות הדף.

## קישור ישיר עם הגדרות (URL Parameters)
ניתן לשמור במועדפים או לשתף קישור שמחבר את הדף אוטומטית לשידור החי:
```text
https://<user>.github.io/<repo>/?mode=live&broker=wss://broker.emqx.io:8084/mqtt&prefix=my-site/tanks
```
