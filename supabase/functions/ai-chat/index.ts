/**
 * CONTROL · ai-chat — Supabase Edge Function (Deno)
 * =============================================================================
 * الوسيط الوحيد بين التطبيق و Gemini.
 *
 * ماذا يفعل:
 *   1. يتحقق من هوية المستخدم عبر JWT (لا يثق بأي شيء يرسله المتصفح سوى المعرّفات).
 *   2. يقرأ خطة المستخدم ورصيده من قاعدة البيانات بصلاحية service_role.
 *   3. يرفض الطلب إذا كان الرصيد اليومي منتهياً.
 *   4. يبني المحادثة من جدول messages (وليس من جسم الطلب) ويرسلها إلى Gemini.
 *   5. يحفظ الرد، ثم يخصم الرموز المستهلكة فعلياً كما أعادها المزوّد.
 *
 * الأسرار المطلوبة (Supabase ← Edge Functions ← Secrets):
 *   GEMINI_API_KEY      إلزامي
 *   GEMINI_MODEL        اختياري، الافتراضي gemini-3.1-flash-lite (سريع ورخيص)
 *                       gemini-4-hydrogen أقوى لكنه يستغرق ~50 ثانية للرد
 *   GEMINI_THINKING_LEVEL  اختياري: minimal | low | medium | high (الافتراضي minimal)
 *                       ملاحظة: gemini-4-hydrogen يرفض minimal، استخدم low معه
 *   GEMINI_API_VERSION  اختياري، الافتراضي v1beta
 *
 * SUPABASE_URL و SUPABASE_ANON_KEY و SUPABASE_SERVICE_ROLE_KEY يحقنها النظام تلقائياً.
 * =============================================================================
 */

import {
  createClient,
  type SupabaseClient,
} from 'https://esm.sh/@supabase/supabase-js@2.120.1'

/* ------------------------------------------------------------------ إعدادات */

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const ANON_KEY =
  Deno.env.get('SUPABASE_ANON_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? ''
const SERVICE_KEY =
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SECRET_KEY') ?? ''

const GEMINI_API_KEY = Deno.env.get('GEMINI_API_KEY') ?? ''
const GEMINI_MODEL = Deno.env.get('GEMINI_MODEL') ?? 'gemini-3.1-flash-lite'
const GEMINI_THINKING_LEVEL = Deno.env.get('GEMINI_THINKING_LEVEL') ?? 'minimal'
const GEMINI_API_VERSION = Deno.env.get('GEMINI_API_VERSION') ?? 'v1beta'

const HISTORY_LIMIT = 20
const MAX_REPLY_COMMENT_CHARS = 1500
const MAX_REPLY_TOPIC_CHARS = 200
const MAX_MESSAGE_CHARS = 4000
/** لا نكلّم المزوّد إن كان المتبقي أقل من هذا الحد: لا يكفي رداً مفيداً. */
const MIN_CREDIT_TO_CALL = 200
const MAX_OUTPUT_TOKENS = 2048
// الردود قصيرة: سقف صغير يمنع الفقرات ويقلل التوكنات.
const REPLY_OUTPUT_TOKENS = 320
const GEMINI_TIMEOUT_MS = 90_000

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
}

/* --------------------------------------------------------------------- أنواع */

type MessageRole = 'user' | 'assistant'

interface MessageRow {
  id: string
  conversation_id: string
  user_id: string
  role: MessageRole
  content: string
  tokens: number
  created_at: string
}

interface PlanRow {
  id: string
  name: string
  daily_tokens: number
  max_upcoming_posts: number | null
  max_conversations: number | null
  weekly_plan: boolean
}

interface Credit {
  plan: string
  plan_name: string
  daily_tokens: number
  used_today: number
  remaining: number
  resets_at: string
  max_upcoming_posts: number | null
  max_conversations: number | null
  weekly_plan: boolean
}

/**
 * العميل غير مُنمَّط بمخطط قاعدة البيانات (لا يوجد توليد أنواع هنا)،
 * لذلك نستخدم أي نوع للصفوف ونضيّقها صراحةً عند القراءة.
 */
// deno-lint-ignore no-explicit-any
type Db = SupabaseClient<any, 'public', any>

interface ProfileLite {
  plan: string
  tokens_used_today: number
  credit_date: string
}

type ErrorCode =
  | 'unauthorized'
  | 'invalid_request'
  | 'credit_exhausted'
  | 'daily_reply_cap'
  | 'upstream_error'
  | 'server_error'

/** رسالة الحد اليومي: الخطة والحد ونصيب الخطة اللي بعدها (نسخة مطابقة للواجهة). */
function replyCapMessage(plan: string, cap: number | null): string {
  const planId = (plan || 'basic').toLowerCase()
  const capText = cap && cap > 0 ? `${cap >= 11 && cap <= 99 ? `${cap} طلباً` : `${cap} طلب`} في اليوم` : 'الحد اليومي'
  if (planId === 'basic') {
    return `وصلت لحد الطلبات النهاردة على خطة BASIC (${capText}). خطة PRO بتديك 20 طلباً في اليوم، وMAX بتديك 30 — الترقية من صفحة «خطط وترقية» في CONTROL.`
  }
  if (planId === 'pro') {
    return `وصلت لحد الطلبات النهاردة على خطة PRO (${capText}). خطة MAX بتديك 30 طلباً في اليوم — الترقية من صفحة «خطط وترقية» في CONTROL.`
  }
  return `وصلت لحد الطلبات النهاردة على خطة MAX (${capText}). الحد بيتجدد منتصف الليل UTC.`
}

type CommentKind = 'praise' | 'insult' | 'question' | 'other'

const KIND_MAP: Record<string, CommentKind> = {
  'مدح': 'praise',
  'شتيمة': 'insult',
  'سب': 'insult',
  'إهانة': 'insult',
  'اهانة': 'insult',
  'سؤال': 'question',
  'استفسار': 'question',
  'غير ذلك': 'other',
  'أخرى': 'other',
  'اخرى': 'other',
  'محايد': 'other',
}

/** يفصل سطر التصنيف (لو موجود) عن الردود، ويحوّل التسمية العربية إلى مفتاح ثابت. */
function splitKind(text: string): { kind: CommentKind | null; rest: string } {
  const lines = text.split(/\n+/)
  for (let index = 0; index < Math.min(lines.length, 3); index += 1) {
    const match = lines[index].match(/^\s*(?:النوع|التصنيف)\s*[:：]\s*(.+?)\s*$/)
    if (match) {
      const label = match[1].replace(/[.،,()]/g, '').trim()
      return {
        kind: KIND_MAP[label] ?? 'other',
        rest: lines.filter((_, position) => position !== index).join('\n'),
      }
    }
  }
  return { kind: null, rest: text }
}

class HttpError extends Error {
  status: number
  code: ErrorCode
  credit?: Credit

  constructor(status: number, code: ErrorCode, message: string, credit?: Credit) {
    super(message)
    this.status = status
    this.code = code
    this.credit = credit
  }
}

/* -------------------------------------------------------------------- أدوات */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function failure(status: number, code: ErrorCode, message: string, credit?: Credit): Response {
  return json({ ok: false, code, message, ...(credit ? { credit } : {}) }, status)
}

/** يوم الرصيد بتوقيت UTC — مطابق لـ public.credit_day() في قاعدة البيانات. */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

function nextResetUtc(): string {
  const reset = new Date(`${todayUtc()}T00:00:00.000Z`)
  reset.setUTCDate(reset.getUTCDate() + 1)
  return reset.toISOString()
}

function logStep(step: string, details: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ fn: 'ai-chat', step, ...details }))
}

/* ------------------------------------------------------------- تعليمات المساعد */

const SYSTEM_INSTRUCTION = `أنت "CONTROL"، مساعد شخصي لصنّاع المحتوى على تيك توك. تتحدث العربية الفصحى المبسطة، بأسلوب عملي ومباشر وودود.

مهامك:
- اقتراح أفكار فيديوهات قصيرة قابلة للتنفيذ، مع سبب نجاح كل فكرة.
- كتابة سكريبتات جاهزة للتصوير: خطّاف في أول 3 ثوان، ثم الجسم، ثم دعوة للإجراء.
- اقتراح عناوين جذابة وهاشتاجات مناسبة.
- تقديم نصائح عامة عن أفضل أوقات النشر.

قواعد صارمة:
1. نصائح أوقات النشر عامة ومبنية على أفضل الممارسات الشائعة فقط. اذكر بوضوح أنها ليست تحليلاً لحساب المستخدم.
2. لا تدّعي أبداً أنك ترى حساب المستخدم على تيك توك أو أداء فيديوهاته أو إحصائياته.
3. لا تخترع أرقاماً أو نتائج أو تواريخ.
4. كن مختصراً ومنظماً: قوائم قصيرة أو خطوات مرقّمة، بلا مقدمات طويلة.
5. إذا طُلب سكريبت، اكتبه كاملاً مع توقيت تقريبي لكل مقطع.
6. إذا كان الطلب خارج صناعة المحتوى، أجب بإيجاز ثم أعِد الحديث إلى ما يفيد صانع المحتوى.`

/* --------------------------------------------------------------- قراءة الرصيد */

async function readCredit(admin: Db, userId: string): Promise<Credit> {
  const { data: profileData, error } = await admin
    .from('profiles')
    .select('plan, tokens_used_today, credit_date')
    .eq('id', userId)
    .maybeSingle()

  const profileRow = profileData as ProfileLite | null

  if (error) {
    logStep('profile_read_failed', { error: error.message })
    throw new HttpError(500, 'server_error', 'تعذّر قراءة بيانات الحساب.')
  }

  if (!profileRow) {
    throw new HttpError(
      409,
      'invalid_request',
      'لا يوجد ملف شخصي لهذا الحساب. نفّذ ملف supabase/schema.sql أولاً.',
    )
  }

  const { data: planData, error: planError } = await admin
    .from('plans')
    .select('*')
    .eq('id', profileRow.plan)
    .maybeSingle()

  const plan = planData as PlanRow | null

  if (planError || !plan) {
    logStep('plan_read_failed', { error: planError?.message ?? 'missing', plan: profileRow.plan })
    throw new HttpError(500, 'server_error', 'خطة الحساب غير معروفة في جدول plans.')
  }

  const today = todayUtc()
  let usedToday = profileRow.tokens_used_today

  // تصفير كسول عند بداية يوم جديد — نفس منطق get_credit_status()
  if (profileRow.credit_date < today) {
    usedToday = 0
    await admin
      .from('profiles')
      .update({ tokens_used_today: 0, credit_date: today })
      .eq('id', userId)
  }

  return {
    plan: plan.id,
    plan_name: plan.name,
    daily_tokens: plan.daily_tokens,
    used_today: usedToday,
    remaining: Math.max(0, plan.daily_tokens - usedToday),
    resets_at: nextResetUtc(),
    max_upcoming_posts: plan.max_upcoming_posts,
    max_conversations: plan.max_conversations,
    weekly_plan: plan.weekly_plan,
  }
}

/* ------------------------------------------------------------------- Gemini */

function buildPrompt(history: MessageRow[]): string {
  const recent = history.slice(-HISTORY_LIMIT)
  const lines = recent.map(
    (message) => `${message.role === 'assistant' ? 'المساعد' : 'المستخدم'}: ${message.content}`,
  )
  return [
    'هذه محادثة بين المستخدم ومساعد اسمه CONTROL.',
    '',
    ...lines,
    '',
    'اكتب الآن رد المساعد على آخر رسالة للمستخدم فقط. لا تعِد كتابة المحادثة ولا تذكر أنها محادثة.',
  ].join('\n')
}

interface GeminiResult {
  text: string
  tokens: number
}

/**
 * يكلّم Interactions API (الواجهة الموصى بها من Google للمشاريع الجديدة).
 * https://ai.google.dev/api/interactions
 */
/**
 * مطالبة ثابتة لاقتراح ثلاثة ردود على تعليق تيك توك.
 * الإخراج ثلاثة أسطر مرقّمة فقط حتى يستطيع التطبيق تفكيكها وعرض زر نسخ لكل رد.
 */
function buildRepliesPrompt(
  comment: string,
  topic: string,
  count: number,
  classify: boolean,
): string {
  const angles =
    count === 1
      ? [
          '- رد واحد بس: يتعامل مع التعليق نفسه مباشرة، بلا لف ولا مقدمة.',
        ]
      : [
          '- كل رد يخص التعليق نفسه. لو التعليق سؤال، أول رد يجاوب على السؤال مباشرة قبل أي حاجة.',
          '- الزوايا مختلفة تماماً: الأول يجاوب أو يطمئن، والثاني عملي فيه خطوة أو نصيحة محددة، والثالث يفتح حواراً بسؤال للمتابع، وباقي الردود زوايا جديدة مختلفة عن كل اللي قبلها.',
        ]
  const exampleLines = Array.from({ length: Math.min(count, 10) }, (_, index) => `${index + 1}) نص الرد ${index + 1}`)
  return [
    'أنت كاتب ردود محترف لصانع محتوى مصري على تيك توك.',
    count === 1
      ? 'اقرأ تعليق المتابع واكتب رداً واحداً: جملة واحدة أو جملتين على الأكثر، أقل من 100 حرف، بالعامية المصرية كما يكتبها الناس فعلاً على تيك توك.'
      : `اقرأ تعليق المتابع واكتب ${count} ردود قصيرة جداً، كل رد أقل من 120 حرفاً، بالعامية المصرية كما يكتبها الناس فعلاً على تيك توك.`,
    'قواعد صارمة:',
    '- ممنوع أي مقدمة أو إعادة صياغة لسؤال المتابع أو شرح لما ستفعله. ابدأ بالرد نفسه.',
    '- ممنوع عرض مساعدة إضافية أو سؤال «عايز حاجة تانية؟».',
    '- لو تقدر ترد بجملة واحدة، رد بجملة واحدة.',
    ...angles,
    '- لو التعليق شتيمة أو استفزاز: ارد بهدوء وذكاء، بلا إهانة وبلا تصعيد وبلا سخرية، ومتعتذرش من غير سبب.',
    '- لو التعليق مدح: اشكر باختصار من غير تذلل ولا مبالغة.',
    '- لو التعليق سؤال: جاوب على السؤال نفسه بمعلومة محددة.',
    '- ممنوع المدح أو الترحيب إلا لو التعليق نفسه مدح، وممنوع أن يبدأ أكثر من رد واحد بعبارة مدح.',
    '- لا تكرر أي كلمة أو عبارة بين الردود، ولا تكرر كلمة مرتين داخل الرد الواحد.',
    '- لا تستخدم فصحى ولا عبارات آلية مثل: شكراً لاهتمامك، يسعدني، يمكنك، نورتني.',
    '- اكتب كأن صاحب الحساب يرد بنفسه، بلا هاشتاجات، وبإيموجي واحد كحد أقصى في رد واحد فقط.',
    topic
      ? 'موضوع الفيديو: "' + topic + '". ابنِ الردود على هذا الموضوع، ولا تخترع تفاصيل عنه غير مذكورة.'
      : 'لا تعرف موضوع الفيديو، فلا تخترع تفاصيل محددة عنه (لا أنواع ولا أدوات ولا خطوات) واجعل الردود عامة وآمنة.',
    classify
      ? 'قبل الردود، صنّف التعليق في سطر منفصل بالشكل: النوع: مدح | سؤال | شتيمة | غير ذلك'
      : '',
    count === 1
      ? 'أخرج سطراً واحداً فقط بهذا الشكل، بلا أي كلام قبله أو بعده (ماعدا سطر النوع لو طُلب):'
      : `أخرج ${count} أسطر مرقّمة فقط بهذا الشكل، بلا أي كلام قبلها أو بعدها (ماعدا سطر النوع لو طُلب):`,
    ...exampleLines,
    'التعليق: "' + comment + '"',
  ]
    .filter((line) => line.length > 0)
    .join('\n')
}

async function callGemini(prompt: string, maxOutputTokens: number): Promise<GeminiResult> {
  const url = `https://generativelanguage.googleapis.com/${GEMINI_API_VERSION}/interactions`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS)

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY,
      },
      body: JSON.stringify({
        model: GEMINI_MODEL,
        input: prompt,
        system_instruction: SYSTEM_INSTRUCTION,
        // لا نخزّن محادثات المستخدم عند المزوّد.
        store: false,
        generation_config: {
          max_output_tokens: maxOutputTokens,
          thinking_level: GEMINI_THINKING_LEVEL,
        },
      }),
      signal: controller.signal,
    })
  } catch (error) {
    logStep('gemini_fetch_failed', { error: String(error) })
    throw new HttpError(504, 'upstream_error', 'تأخّر رد المزوّد. جرّب مرة أخرى.')
  } finally {
    clearTimeout(timer)
  }

  const raw = await response.text()

  if (!response.ok) {
    logStep('gemini_http_error', { status: response.status, body: raw.slice(0, 600) })
    let detail = ''
    try {
      const parsed = JSON.parse(raw)
      detail = parsed?.error?.message ?? ''
    } catch {
      detail = ''
    }
    throw new HttpError(
      response.status === 429 ? 429 : 502,
      'upstream_error',
      response.status === 429
        ? 'المزوّد مشغول حالياً. جرّب بعد قليل.'
        : `فشل الاتصال بمزوّد الذكاء الاصطناعي.${detail ? ` (${detail.slice(0, 160)})` : ''}`,
    )
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(raw) as Record<string, unknown>
  } catch {
    logStep('gemini_bad_json', { body: raw.slice(0, 300) })
    throw new HttpError(502, 'upstream_error', 'رد غير مفهوم من المزوّد.')
  }

  const status = payload.status as string | undefined
  if (status && ['failed', 'cancelled'].includes(status)) {
    logStep('gemini_status_failed', { status })
    throw new HttpError(502, 'upstream_error', 'لم يكتمل الرد من المزوّد. جرّب مرة أخرى.')
  }

  const text = extractText(payload)
  if (!text) {
    logStep('gemini_empty_text', { status })
    throw new HttpError(
      502,
      'upstream_error',
      'لم يصل رد نصّي من المزوّد. أعد صياغة الطلب وجرّب مرة أخرى.',
    )
  }

  return { text, tokens: extractTokens(payload, prompt, text) }
}

function extractText(payload: Record<string, unknown>): string {
  const steps = Array.isArray(payload.steps) ? (payload.steps as Array<Record<string, unknown>>) : []
  const parts: string[] = []

  for (const step of steps) {
    if (step?.type !== 'model_output') continue
    const content = Array.isArray(step.content) ? (step.content as Array<Record<string, unknown>>) : []
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }

  return parts.join('\n').trim()
}

function extractTokens(
  payload: Record<string, unknown>,
  prompt: string,
  reply: string,
): number {
  const usage = (payload.usage ?? {}) as Record<string, unknown>
  const total = usage.total_tokens
  if (typeof total === 'number' && total > 0) return Math.round(total)

  const input = typeof usage.total_input_tokens === 'number' ? usage.total_input_tokens : 0
  const output = typeof usage.total_output_tokens === 'number' ? usage.total_output_tokens : 0
  const thought = typeof usage.total_thought_tokens === 'number' ? usage.total_thought_tokens : 0
  const summed = input + output + thought
  if (summed > 0) return Math.round(summed)

  // تقدير احتياطي فقط إن لم يُرجع المزوّد أي أرقام.
  return Math.ceil((prompt.length + reply.length) / 4)
}

/* ------------------------------------------------------------------ المعالج */

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }

  if (request.method !== 'POST') {
    return failure(405, 'invalid_request', 'الطريقة غير مدعومة. استخدم POST.')
  }

  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY) {
    logStep('missing_supabase_env')
    return failure(500, 'server_error', 'إعدادات الدالة ناقصة على الخادم.')
  }

  if (!GEMINI_API_KEY) {
    logStep('missing_gemini_key')
    return failure(
      500,
      'server_error',
      'مفتاح Gemini غير مضبوط. نفّذ: supabase secrets set GEMINI_API_KEY=...',
    )
  }

  const authHeader = request.headers.get('Authorization') ?? ''
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return failure(401, 'unauthorized', 'الطلب يحتاج تسجيل دخول.')
  }
  const accessToken = authHeader.slice(7).trim()

  // عميل يعمل بصلاحية المستخدم نفسه: كل قراءة تمر عبر RLS.
  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const {
    data: { user },
    error: authError,
  } = await userClient.auth.getUser(accessToken)

  if (authError || !user) {
    logStep('jwt_rejected', { error: authError?.message ?? 'no user' })
    return failure(401, 'unauthorized', 'جلسة غير صالحة. سجّل الدخول من جديد.')
  }

  let body: {
    conversationId?: unknown
    messageId?: unknown
    mode?: unknown
    comment?: unknown
    topic?: unknown
    count?: unknown
  }
  try {
    body = await request.json()
  } catch {
    return failure(400, 'invalid_request', 'جسم الطلب ليس JSON صالحاً.')
  }

  // مسار مستقل: اقتراح ردود على تعليق، بلا محادثة محفوظة.
  if (body.mode === 'comment_replies') {
    const comment = typeof body.comment === 'string' ? body.comment.trim() : ''
    if (!comment) {
      return failure(400, 'invalid_request', 'اكتب التعليق أولاً.')
    }
    if (comment.length > MAX_REPLY_COMMENT_CHARS) {
      return failure(400, 'invalid_request', `التعليق طويل جداً. الحد ${MAX_REPLY_COMMENT_CHARS} حرف.`)
    }

    const topic = typeof body.topic === 'string' ? body.topic.trim().slice(0, MAX_REPLY_TOPIC_CHARS) : ''
    const requestedCount =
      typeof body.count === 'number' && Number.isFinite(body.count)
        ? Math.trunc(body.count)
        : typeof body.count === 'string' && body.count.trim() !== ''
          ? Math.trunc(Number(body.count))
          : null

    const repliesAdmin = createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })

    try {
      const credit = await readCredit(repliesAdmin, user.id)

      if (credit.remaining < MIN_CREDIT_TO_CALL) {
        logStep('credit_exhausted', { userId: user.id, remaining: credit.remaining, mode: 'comment_replies' })
        return failure(
          402,
          'credit_exhausted',
          'انتهى رصيدك اليومي من الرموز. يتجدد منتصف الليل UTC، أو رقِّ خطتك لرصيد أكبر.',
          credit,
        )
      }

      // الخطة هي التي تحدد عدد الردود، لا المتصفح. الحجز قبل المكالمة يمنع تجاوز سقف اليوم.
      const { data: quotaData, error: quotaError } = await repliesAdmin.rpc('reserve_reply_quota', {
        p_user_id: user.id,
        p_requested: requestedCount,
      })

      if (quotaError) {
        const quotaMessage = String(quotaError.message ?? '')
        if (quotaMessage.includes('daily_reply_cap')) {
          logStep('daily_reply_cap', { userId: user.id })
          const planId = String(credit.plan ?? 'basic')
          const { data: planRow } = await repliesAdmin
            .from('plans')
            .select('daily_requests')
            .eq('id', planId)
            .maybeSingle()
          const cap = Number((planRow as { daily_requests?: number } | null)?.daily_requests ?? 0)
          return failure(429, 'daily_reply_cap', replyCapMessage(planId, cap), credit)
        }
        logStep('quota_reserve_failed', { error: quotaMessage })
        return failure(500, 'server_error', 'تعذّر حساب حد الردود. جرّب تاني.')
      }

      const quota = (Array.isArray(quotaData) ? quotaData[0] : quotaData) as
        | { granted?: number; plan?: string; used_today?: number; daily_ceiling?: number | null; remaining_today?: number | null }
        | null
      const granted = Math.max(1, Number(quota?.granted ?? 1))
      const plan = String(quota?.plan ?? credit.plan)
      const classify = plan === 'pro'

      const maxOutputTokens = Math.min(REPLY_OUTPUT_TOKENS, Math.max(256, credit.remaining))

      let result: GeminiResult
      try {
        result = await callGemini(buildRepliesPrompt(comment, topic, granted, classify), maxOutputTokens)
      } catch (callError) {
        // المكالمة فشلت قبل أي رد: نرجّع الحجز عشان المستخدم ما يخسرش من حده اليومي.
        await repliesAdmin.rpc('release_reply_quota', { p_user_id: user.id, p_count: granted })
        throw callError
      }

      const split = classify ? splitKind(result.text) : { kind: null as CommentKind | null, rest: result.text }

      const nextUsed = Math.min(credit.daily_tokens, credit.used_today + result.tokens)
      const { error: deductError } = await repliesAdmin
        .from('profiles')
        .update({ tokens_used_today: nextUsed, credit_date: todayUtc() })
        .eq('id', user.id)

      if (deductError) {
        logStep('deduct_failed', { userId: user.id, error: deductError.message, mode: 'comment_replies' })
      }

      const updatedCredit: Credit = {
        ...credit,
        used_today: nextUsed,
        remaining: Math.max(0, credit.daily_tokens - nextUsed),
      }

      logStep('ok', {
        userId: user.id,
        tokens: result.tokens,
        remaining: updatedCredit.remaining,
        mode: 'comment_replies',
        plan,
        granted,
        kind: split.kind,
      })

      return json({
        ok: true,
        mode: 'comment_replies',
        reply: split.rest,
        kind: split.kind,
        replies: granted,
        tokensUsed: result.tokens,
        credit: updatedCredit,
        quota: {
          plan,
          perRequest: granted,
          usedToday: Number(quota?.used_today ?? granted),
          dailyCeiling: quota?.daily_ceiling ?? null,
          remainingToday: quota?.remaining_today ?? null,
        },
      })
    } catch (error) {
      logStep('replies_failed', { error: error instanceof Error ? error.message : String(error) })
      return failure(502, 'upstream_error', 'تعذّر توليد الردود الآن. جرّب مرة أخرى.')
    }
  }

  const conversationId = typeof body.conversationId === 'string' ? body.conversationId : ''
  const messageId = typeof body.messageId === 'string' ? body.messageId : ''

  if (!conversationId || !messageId) {
    return failure(400, 'invalid_request', 'conversationId و messageId مطلوبان.')
  }

  // عميل الخدمة: للوصول إلى profiles و plans فقط، وهما غير قابلين للتعديل من العميل.
  const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  try {
    // 1) المحادثة يجب أن تكون للمستخدم نفسه (RLS يفرض ذلك أيضاً).
    const { data: conversationData, error: conversationError } = await userClient
      .from('conversations')
      .select('id, title')
      .eq('id', conversationId)
      .maybeSingle()

    const conversation = conversationData as { id: string; title: string } | null

    if (conversationError) {
      logStep('conversation_read_failed', { error: conversationError.message })
      return failure(500, 'server_error', 'تعذّر قراءة المحادثة.')
    }
    if (!conversation) {
      return failure(404, 'invalid_request', 'المحادثة غير موجودة.')
    }

    // 2) الرسالة الحالية يجب أن تكون للمستخدم وفي هذه المحادثة.
    const { data: currentMessageData } = await userClient
      .from('messages')
      .select('id, role')
      .eq('id', messageId)
      .eq('conversation_id', conversationId)
      .maybeSingle()

    const currentMessage = currentMessageData as { id: string; role: MessageRole } | null

    if (!currentMessage || currentMessage.role !== 'user') {
      return failure(400, 'invalid_request', 'الرسالة غير موجودة أو ليست رسالة مستخدم.')
    }

    // 3) تاريخ المحادثة يُقرأ من قاعدة البيانات، لا من جسم الطلب.
    const { data: history, error: historyError } = await userClient
      .from('messages')
      .select('*')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: true })
      .limit(60)

    if (historyError || !history || history.length === 0) {
      logStep('history_read_failed', { error: historyError?.message ?? 'empty' })
      return failure(500, 'server_error', 'تعذّر قراءة المحادثة.')
    }

    const messages = history as MessageRow[]
    const lastUserMessage = [...messages].reverse().find((message) => message.role === 'user')

    if (!lastUserMessage) {
      return failure(400, 'invalid_request', 'لا توجد رسالة مستخدم في هذه المحادثة.')
    }
    if (lastUserMessage.content.length > MAX_MESSAGE_CHARS) {
      return failure(
        400,
        'invalid_request',
        `الرسالة طويلة جداً. الحد ${MAX_MESSAGE_CHARS} حرف.`,
      )
    }

    // 4) الرصيد: من قاعدة البيانات فقط. لا نثق بأي رقم قادم من المتصفح.
    const credit = await readCredit(admin, user.id)

    if (credit.remaining < MIN_CREDIT_TO_CALL) {
      logStep('credit_exhausted', { userId: user.id, remaining: credit.remaining })
      return failure(
        402,
        'credit_exhausted',
        'انتهى رصيدك اليومي من الرموز. يتجدد منتصف الليل UTC، أو رقِّ خطتك لرصيد أكبر.',
        credit,
      )
    }

    // 5) النداء: سقف الإخراج لا يتجاوز ما تبقّى من الرصيد.
    const maxOutputTokens = Math.min(MAX_OUTPUT_TOKENS, Math.max(256, credit.remaining))
    const prompt = buildPrompt(messages)

    const result = await callGemini(prompt, maxOutputTokens)

    // 6) حفظ الرد قبل الخصم: إن فشل الحفظ لا نخصم من المستخدم شيئاً.
    const { data: savedReplyData, error: saveError } = await userClient
      .from('messages')
      .insert({
        conversation_id: conversationId,
        user_id: user.id,
        role: 'assistant',
        content: result.text,
        tokens: result.tokens,
      })
      .select()
      .single()

    const savedReply = savedReplyData as MessageRow | null

    if (saveError || !savedReply) {
      logStep('assistant_message_insert_failed', { error: saveError?.message ?? 'unknown' })
      return failure(502, 'server_error', 'وصل الرد لكن تعذّر حفظه. جرّب مرة أخرى.')
    }

    // 7) الخصم: الرموز المستهلكة فعلياً، وبسقف الرصيد اليومي حتى لا يصبح سالباً.
    const nextUsed = Math.min(credit.daily_tokens, credit.used_today + result.tokens)
    const { error: deductError } = await admin
      .from('profiles')
      .update({ tokens_used_today: nextUsed, credit_date: todayUtc() })
      .eq('id', user.id)

    if (deductError) {
      // لا نُفشل الطلب بعد أن حصل المستخدم على ردّه؛ نسجّل المشكلة للمراجعة.
      logStep('deduct_failed', { userId: user.id, error: deductError.message })
    }

    const updatedCredit: Credit = {
      ...credit,
      used_today: nextUsed,
      remaining: Math.max(0, credit.daily_tokens - nextUsed),
    }

    logStep('ok', {
      userId: user.id,
      tokens: result.tokens,
      remaining: updatedCredit.remaining,
      model: GEMINI_MODEL,
    })

    return json({
      ok: true,
      reply: result.text,
      message: savedReply,
      tokensUsed: result.tokens,
      credit: updatedCredit,
    })
  } catch (error) {
    if (error instanceof HttpError) {
      return failure(error.status, error.code, error.message, error.credit)
    }
    logStep('unhandled_error', { error: String(error) })
    return failure(500, 'server_error', 'خطأ غير متوقع في الخادم.')
  }
})
