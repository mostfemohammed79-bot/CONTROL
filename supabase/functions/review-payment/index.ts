/**
 * CONTROL · review-payment — Supabase Edge Function (Deno)
 * =============================================================================
 * واجهة مراجعة طلبات الدفع لوكيل المراجعة، من غير ما يشوف أي مفتاح Supabase.
 *
 * المصادقة: هيدر x-review-secret لازم يطابق السر REVIEW_API_SECRET.
 *
 * الإجراءات (POST JSON):
 *   { action: 'list' }  → طلبات الدفع المعلقة، ومعاها المبلغ المتوقع لخطتها
 *                          وقت إنشاء الطلب ورابط موقّع مؤقت لصورة الإيصال.
 *   { action: 'review', id, approve, amount_received?, verdict?, reviewer? }
 *                       → موافقة أو رفض. المنطق كله في دالة قاعدة البيانات
 *                          service_review_payment: تتحقق من الطلب والمبلغ والإيصال،
 *                          وتسجّل مين راجع وامتى.
 *
 * الأسرار:
 *   REVIEW_API_SECRET  إلزامي (تولّده أنت، ومش بيتحفظ في أي كود).
 *   SUPABASE_SERVICE_ROLE_KEY / SUPABASE_URL  بيحقنهم النظام.
 * =============================================================================
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.120.1'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_KEY =
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SECRET_KEY') ?? ''
const REVIEW_SECRET = Deno.env.get('REVIEW_API_SECRET') ?? ''

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-review-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function logStep(step: string, details: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ fn: 'review-payment', step, ...details }))
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (request.method !== 'POST') return json({ ok: false, code: 'invalid_request' }, 405)

  if (!REVIEW_SECRET) {
    logStep('missing_secret')
    return json({ ok: false, code: 'not_configured', message: 'سر المراجعة مش مضبوط على السيرفر.' }, 503)
  }
  const provided = request.headers.get('x-review-secret') ?? ''
  if (provided !== REVIEW_SECRET) {
    logStep('bad_secret')
    return json({ ok: false, code: 'unauthorized', message: 'الهيدر x-review-secret غير صالح.' }, 401)
  }
  if (!SUPABASE_URL || !SERVICE_KEY) return json({ ok: false, code: 'server_error' }, 500)

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return json({ ok: false, code: 'invalid_request' }, 400)
  }

  const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const action = typeof body.action === 'string' ? body.action : ''

  if (action === 'list') {
    const limit = Math.min(Math.max(Number(body.limit ?? 20) || 20, 1), 50)
    const { data: rows, error } = await admin
      .from('payment_requests')
      .select('id, email, plan, amount_egp, created_at, receipt_path, receipt_flag, status')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(limit)

    if (error) {
      logStep('list_failed', { error: error.message })
      return json({ ok: false, code: 'server_error' }, 500)
    }

    const requests = []
    for (const row of (rows ?? []) as Array<Record<string, unknown>>) {
      const plan = String(row.plan ?? '')
      const createdAt = String(row.created_at ?? '')
      const { data: expected } = await admin.rpc('plan_price_egp', { p_plan: plan, p_at: createdAt })
      let receiptUrl: string | null = null
      if (row.receipt_path) {
        const { data: signed } = await admin.storage
          .from('receipts')
          .createSignedUrl(String(row.receipt_path), 900)
        receiptUrl = signed?.signedUrl ?? null
      }
      requests.push({
        id: row.id,
        email: row.email,
        plan,
        amount_egp: row.amount_egp,
        expected_amount: expected,
        created_at: createdAt,
        receipt_flag: row.receipt_flag,
        receipt_url: receiptUrl,
      })
    }

    return json({ ok: true, count: requests.length, requests })
  }

  if (action === 'review') {
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!id) return json({ ok: false, code: 'invalid_request', message: 'محتاج id الطلب.' }, 400)
    const approve = body.approve === true
    const amount = body.amount_received === undefined || body.amount_received === null
      ? null
      : Math.trunc(Number(body.amount_received))
    const verdict = typeof body.verdict === 'string' ? body.verdict : null
    const reviewer = typeof body.reviewer === 'string' ? body.reviewer : 'reviewer-agent'

    const { data, error } = await admin.rpc('service_review_payment', {
      p_request_id: id,
      p_approve: approve,
      p_amount_received: amount,
      p_receipt_verdict: verdict,
      p_reviewer: reviewer,
    })

    if (error) {
      const message = String(error.message ?? '')
      const code = message.includes('amount_mismatch')
        ? 'amount_mismatch'
        : message.includes('request_not_found')
          ? 'request_not_found'
          : message.includes('request_already_decided')
            ? 'request_already_decided'
            : message.includes('receipt_missing')
              ? 'receipt_missing'
              : message.includes('receipt_verdict_required')
                ? 'receipt_verdict_required'
                : message.includes('receipt_unreadable')
                  ? 'receipt_unreadable'
                  : 'server_error'
      logStep('review_failed', { code })
      return json({ ok: false, code, message }, code === 'server_error' ? 500 : 422)
    }

    const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null
    logStep('reviewed', { id, approve, amount, reviewer })
    return json({
      ok: true,
      request: {
        id: row?.id,
        email: row?.email,
        plan: row?.plan,
        status: row?.status,
        amount_received_egp: row?.amount_received_egp,
        decided_at: row?.decided_at,
        decided_by: row?.decided_by,
      },
    })
  }

  return json({ ok: false, code: 'unknown_action' }, 400)
})
