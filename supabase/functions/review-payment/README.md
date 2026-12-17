# review-payment — واجهة مراجعة طلبات الدفع

دالة Edge Function بتخلّي وكيل المراجعة يوافق أو يرفض طلب دفع من غير ما يشوف أي مفتاح Supabase.

- الرابط: `https://ryjuvonipwjyisddqepk.supabase.co/functions/v1/review-payment`
- المصادقة: هيدر `x-review-secret` (السر محفوظ عند المستخدم باسم "CONTROL review API secret").
- كل الطلبات `POST` بـ JSON.

## 1) قراءة الطلبات المعلقة

```bash
curl -s -X POST "$URL" \
  -H "Content-Type: application/json" \
  -H "x-review-secret: $REVIEW_SECRET" \
  -d '{"action":"list","limit":20}'
```

الرد:

```json
{
  "ok": true,
  "count": 1,
  "requests": [
    {
      "id": "5e5aa14e-...",
      "email": "user@example.com",
      "plan": "pro",
      "amount_egp": 10,
      "expected_amount": 10,
      "created_at": "2026-12-17T22:22:41+00:00",
      "receipt_flag": null,
      "receipt_url": "https://.../storage/v1/object/sign/receipts/...?token=..."
    }
  ]
}
```

`receipt_url` رابط موقّع صالح 15 دقيقة لصورة الإيصال، و`expected_amount` هو سعر الخطة وقت إنشاء الطلب من `plan_price_egp`.

## 2) قرار المراجعة

```bash
curl -s -X POST "$URL" \
  -H "Content-Type: application/json" \
  -H "x-review-secret: $REVIEW_SECRET" \
  -d '{"action":"review","id":"<request-id>","approve":true,"amount_received":10,"verdict":"clear","reviewer":"reviewer-agent"}'
```

- `approve: true` بيوافق ويترقّى حساب المستخدم للخطة، و`false` بيرفض.
- `amount_received` المبلغ اللي شافه في صورة الإيصال (اختياري عند الرفض، إلزامي فعليًا عند الموافقة لأنه بيتطابق مع سعر الخطة).
- `verdict`: `clear` معناها الإيصال واضح ومقروء. مطلوب عند الموافقة.
- `reviewer`: اسم/معرّف المراجع، بيتسجل في `decided_by`.

رد النجاح:

```json
{"ok":true,"request":{"id":"...","email":"...","plan":"pro","status":"approved","amount_received_egp":10,"decided_at":"...","decided_by":"reviewer-agent"}}
```

## الأخطاء

| HTTP | code | المعنى |
| --- | --- | --- |
| 401 | `unauthorized` | سر المراجعة غلط أو ناقص |
| 422 | `amount_mismatch` | المبلغ مش مطابق لسعر الخطة وقت الطلب |
| 422 | `request_not_found` | مفيش طلب بالـ id ده |
| 422 | `request_already_decided` | الطلب اتراجع قبل كده |
| 422 | `receipt_missing` | موافقة بدون صورة إيصال مرفوعة |
| 422 | `receipt_verdict_required` | موافقة بدون `verdict` |
| 422 | `receipt_unreadable` | الإيصال مش مقروء |

## المنطق في قاعدة البيانات

الدالة `public.service_review_payment(...)` (migration `20261218-reviewer-api.sql`) هي اللي بتنفّذ القرار، ومتاحة لـ `service_role` بس. الواجهة بتتحقق من السر، وبتنادي الدالة بمفتاح الخدمة اللي محقون في بيئة الدالة — المراجع عمره ما بيشوف المفتاح.
