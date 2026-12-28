/**
 * CONTROL · telegram-bot — Supabase Edge Function (Deno)
 * =============================================================================
 * بوابة تانية للمستخدم: يبعت تعليق تيك توك للبوت، فيرد عليه بالردود الجاهزة.
 *
 * الترتيب:
 *   1. قواعد الكلمات المفتاحية المحفوظة أولاً — من غير أي نداء للذكاء الاصطناعي
 *      ومن غير أي خصم من الرصيد.
 *   2. لو مفيش قاعدة مطابقة: نفس منطق comment_replies (نفس المطالبة، نفس النموذج،
 *      نفس حجز حدود الخطة ونفس خصم الرصيد من جدول profiles).
 *
 * الأمان:
 *   - البوت مقفول على مالك واحد (public.telegram_owner). أي حد تاني بيترفض بهدوء.
 *   - التوكن في سر الدالة TELEGRAM_BOT_TOKEN، مش في الكود ولا في المستودع.
 *   - لو TELEGRAM_WEBHOOK_SECRET مضبوط، كل تحديث لازم ييجي بالهيدر المطابق.
 *
 * الأسرار:
 *   TELEGRAM_BOT_TOKEN        إلزامي
 *   TELEGRAM_WEBHOOK_SECRET   اختياري لكن مستحسن
 *   GEMINI_API_KEY            موجود بالفعل لدالة ai-chat
 * =============================================================================
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.120.1'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_KEY =
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SECRET_KEY') ?? ''
const BOT_TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN') ?? ''
const WEBHOOK_SECRET = Deno.env.get('TELEGRAM_WEBHOOK_SECRET') ?? ''
const GEMINI_API_KEY = Deno.env.get('GEMINI_API_KEY') ?? ''
const GEMINI_MODEL = Deno.env.get('GEMINI_MODEL') ?? 'gemini-3.1-flash-lite'
const GEMINI_THINKING_LEVEL = Deno.env.get('GEMINI_THINKING_LEVEL') ?? 'minimal'
const GEMINI_API_VERSION = Deno.env.get('GEMINI_API_VERSION') ?? 'v1beta'
const TTS_MODEL = Deno.env.get('GEMINI_TTS_MODEL') ?? 'gemini-3.8-flash-tts'
// صوت الفويس أوفر. Kore صوت بنت؛ يتغيّر من سر الدالة (GEMINI_TTS_VOICE) من غير تعديل كود.
const TTS_VOICE = Deno.env.get('GEMINI_TTS_VOICE') ?? 'Kore'

const MAX_COMMENT_CHARS = 1500
const MAX_TOPIC_CHARS = 200
const MIN_CREDIT_TO_CALL = 200
const MAX_OUTPUT_TOKENS = 2048
// الردود قصيرة بطبعها: سقف صغير يقلل التوكنات ويمنع الفقرات الطويلة.
const REPLY_OUTPUT_TOKENS = 320
const GEMINI_TIMEOUT_MS = 90_000

const START_TEXT = [
  'أهلاً 👋',
  '',
  '١) ردود على تعليق: ابعت التعليق زي ما هو، وأنا أرد عليك بردود جاهزة تنسخها بضغطة.',
  'ولو عايز تحدّد موضوع الفيديو اكتبه في أول سطر: موضوع: طريقة عمل قهوة بفلتر V60',
  'ولو عندك قاعدة كلمات مفتاحية محفوظة، بتتنفذ الأول من غير ما ينقص رصيدك.',
  '',
  '٢) باكدج فيديو: اكتب /video وبعده الموضوع أو الفكرة، وأنا أرجّعلك هوك، سكريبت بمشاهد،',
  'النص اللي يظهر على الشاشة، كابشن، وهاشتاجات.',
  'مثال: /video طريقة عمل قهوة مختصة في البيت',
  '',
  '٣) فويس أوفر: اكتب /voice وبعده النص، والصوت بيطلع بلغة النص نفسه تلقائياً.',
  'ولو عايز تحدد اللغة: /voice لغة: الإنجليزية ثم النص.',
  'مثال: /voice أهلاً بيك في كنترول، النهاردة هنتكلم عن أول فيديو ليك.',
  '',
  '/balance (أو /رصيد) تشوف حدك اليومي، و/rules قواعد الردود المحفوظة.',
  '',
  'حساب المالك: /whoami و/account و/plan و/usage و/today — قراءة فقط، ومن غير خصم رصيد.',
].join('\n')

/** رسالة الحد اليومي: الخطة والحد ونصيب الخطة اللي بعدها (نسخة مطابقة للواجهة). */
function replyCapMessage(plan: string, cap: number | null): string {
  const planId = (plan || 'basic').toLowerCase()
  const capText = cap && cap > 0 ? `${requestsText(cap)} في اليوم` : 'الحد اليومي'
  if (planId === 'basic') {
    return `وصلت لحد الطلبات النهاردة على خطة BASIC (${capText}). خطة PRO بتديك 20 طلباً في اليوم، وMAX بتديك 30 — الترقية من صفحة «خطط وترقية» في CONTROL.`
  }
  if (planId === 'pro') {
    return `وصلت لحد الطلبات النهاردة على خطة PRO (${capText}). خطة MAX بتديك 30 طلباً في اليوم — الترقية من صفحة «خطط وترقية» في CONTROL.`
  }
  return `وصلت لحد الطلبات النهاردة على خطة MAX (${capText}). الحد بيتجدد منتصف الليل UTC.`
}

const NOT_OWNER_TEXT = 'البوت ده خاص بصاحب حساب CONTROL، ومش متاح لحسابات تانية. شكراً لتفهمك 🙏'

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

function logStep(step: string, details: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ fn: 'telegram-bot', step, ...details }))
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

/* ------------------------------------------------------------ تطبيع عربي */

const ALEF_VARIANTS = /[\u0623\u0625\u0622\u0671]/g
const YAA_VARIANTS = /[\u0649\u0626]/g
const MARKS = /[\u0640\u064B-\u0652\u0670]/g

/** نفس قواعد arabic_normalize في قاعدة البيانات وفي الموقع. */
function normalizeArabic(input: string): string {
  return input
    .toLowerCase()
    .replace(ALEF_VARIANTS, '\u0627')
    .replace(YAA_VARIANTS, '\u064A')
    .replace(/\u0624/g, '\u0648')
    .replace(/\u0629/g, '\u0647')
    .replace(MARKS, '')
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[\u200B-\u200F\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/* ----------------------------------------------------------------- تليجرام */

// صورة الترحيب 1200x675 (16:9) — تليجرام بيعرضها كاملة من غير قص.
const BANNER_URL = 'https://controlstudio.onrender.com/assets/control-welcome.png'

/** كارت الترحيب: صورة واحدة + الكابشن + الأزرار في نفس الرسالة. */
async function sendWelcomePhoto(chatId: number | string, caption: string, keyboard: InlineKeyboard): Promise<boolean> {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, photo: BANNER_URL, caption, reply_markup: keyboard }),
  })
  if (!response.ok) {
    const body = await response.text()
    logStep('send_photo_failed', { status: response.status, body: body.slice(0, 300) })
    await sendMessage(chatId, caption, false, keyboard)
    return false
  }
  return true
}

type InlineButton = { text: string; callback_data: string }
type InlineKeyboard = { inline_keyboard: InlineButton[][] }

async function sendMessage(
  chatId: number | string,
  text: string,
  html = false,
  keyboard?: InlineKeyboard,
): Promise<boolean> {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      ...(html ? { parse_mode: 'HTML', link_preview_options: { is_disabled: true } } : {}),
      ...(keyboard ? { reply_markup: keyboard } : {}),
    }),
  })
  if (!response.ok) {
    const body = await response.text()
    logStep('send_failed', { status: response.status, body: body.slice(0, 300) })
    return false
  }
  return true
}

/** إشعار «بيسجّل صوت» في الشات — بيظهر طول ما الصوت بيتجهّز. */
async function sendChatAction(chatId: number | string, action: string): Promise<void> {
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, action }),
    })
  } catch (error) {
    logStep('chat_action_failed', { error: error instanceof Error ? error.message : String(error) })
  }
}

/* ------------------------------------------------------- عدّ عربي سليم */

type CountForms = { one: string; two: string; few: string; many: string; other: string }

const REQUEST_FORMS: CountForms = { one: 'طلب واحد', two: 'طلبان', few: 'طلبات', many: 'طلباً', other: 'طلب' }
const REPLY_FORMS: CountForms = { one: 'رد واحد', two: 'ردان', few: 'ردود', many: 'رداً', other: 'رد' }

/** 3–10 جمع، 11–99 مفرد منصوب، 100+ مفرد — نفس القاعدة في التطبيق. */
function arabicCount(value: number, forms: CountForms): string {
  const n = Math.abs(Math.trunc(value))
  if (n === 1) return forms.one
  if (n === 2) return forms.two
  if (n >= 3 && n <= 10) return `${n} ${forms.few}`
  if (n >= 11 && n <= 99) return `${n} ${forms.many}`
  return `${n} ${forms.other}`
}

const requestsText = (n: number): string => arabicCount(n, REQUEST_FORMS)
const repliesText = (n: number): string => arabicCount(n, REPLY_FORMS)

const MODE_LABEL: Record<string, string> = {
  reply: 'رد على تعليق',
  voice: 'فويس أوفر',
  image: 'صورة',
  video: 'سكريبت فيديو',
}

const WELCOME_CAPTION = [
  'CONTROL — مساعد صنّاع المحتوى على تيك توك.',
  '',
  'رد على تعليق — ابعت التعليق وأنا أرد عليه جاهز للنسخ',
  'فويس أوفر — ابعت النص وأنا أعملك الصوت',
  'صورة — ابعت الفكرة وأنا أجهز البرومبت (PRO)',
  'سكريبت فيديو — ابعت الموضوع وأنا أجهز السكريبت والبرومبت (MAX)',
  'إحصائيات — أرقامك واستهلاكك',
  'قواعدي — الردود المحفوظة',
  '',
  'اختار زرار وابعت.',
].join('\n')

const MODE_HINT: Record<string, string> = {
  reply: 'ابعت التعليق زي ما هو وأنا أرد عليه جاهز للنسخ.',
  voice: 'ابعت النص وأنا أعملك فويس أوفر.',
  image: 'ابعت فكرة الصورة وأنا أجهز البرومبت.',
  video: 'ابعت موضوع الفيديو وأنا أجهز السكريبت والبرومبت.',
}

const MENU_TEXT_INTRO = 'اختار من الأزرار اللي تحت، وبعدها ابعت رسالتك على طول.'

function planAllows(plan: string, feature: 'voice' | 'image' | 'video', isOwner: boolean): boolean {
  if (isOwner) return true
  // BASIC: فويس أوفر بس · PRO: + صور · MAX: + فيديو
  if (feature === 'voice') return true
  if (feature === 'image') return plan === 'pro' || plan === 'max'
  return plan === 'max'
}

function mainKeyboard(plan: string, isOwner: boolean): InlineKeyboard {
  const imageOk = planAllows(plan, 'image', isOwner)
  const videoOk = planAllows(plan, 'video', isOwner)
  return {
    inline_keyboard: [
      [
        { text: 'رد على تعليق 💬', callback_data: 'mode:reply' },
        { text: 'فويس أوفر 🎙️', callback_data: 'mode:voice' },
      ],
      [
        { text: imageOk ? 'صورة 🖼️' : 'صورة 🔒 (PRO)', callback_data: 'mode:image' },
        { text: videoOk ? 'سكريبت فيديو 🎬' : 'سكريبت فيديو 🔒 (MAX)', callback_data: 'mode:video' },
      ],
      [
        { text: 'إحصائيات 📊', callback_data: 'show:stats' },
        { text: 'قواعدي 📌', callback_data: 'show:rules' },
      ],
    ],
  }
}

function menuCard(mode: string | null, plan: string, isOwner: boolean): { text: string; keyboard: InlineKeyboard } {
  const active = mode && MODE_LABEL[mode] ? MODE_LABEL[mode] : 'مفيش وضع مختار'
  const line =
    mode && MODE_LABEL[mode]
      ? `الوضع الحالي: ${active} — ابعت رسالتك وأنا أنفذها.`
      : 'اختار وضع من الأزرار تحت.'
  const planLine = `خطتك: ${plan.toUpperCase()}${isOwner ? ' · مالك المنتج' : ''}`
  return { text: [line, planLine, '', MENU_TEXT_INTRO].join('\n'), keyboard: mainKeyboard(plan, isOwner) }
}

async function answerCallback(callbackId: string, text: string): Promise<void> {
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackId, text: text.slice(0, 190) }),
    })
  } catch {
    // الإجابة على الكولباك ميزة تجميلية؛ فشلها مايوقفش الرد.
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/* ------------------------------------------------------------------- Gemini */

/**
 * مطالبة قصيرة مخصوصة للردود: كل اللي الموديل محتاجه عشان يرد على تعليق.
 * الهدف: أقل توكنات إدخال ممكنة.
 */
function buildRepliesPrompt(comment: string, topic: string, count: number, _classify: boolean): string {
  const head =
    count === 1
      ? 'اكتب رد واحد على تعليق تيك توك ده.'
      : `اكتب ${count} ردود مختلفة على تعليق تيك توك ده، كل رد في سطر مرقّم.`
  return [
    head,
    'عامية مصرية، كل رد أقل من 100 حرف (جملة أو جملتين)، ابدأ بالرد نفسه من غير مقدمة ولا إعادة صياغة للسؤال، ولو التعليق سؤال جاوب عليه، ولو مدح اشكر باختصار، ولو شتيمة ارد بهدوء.',
    topic ? `موضوع الفيديو: ${topic}` : '',
    'الشكل: 1) الرد',
    `التعليق: "${comment}"`,
  ]
    .filter((line) => line.length > 0)
    .join('\n')
}

/**
 * يستخرج نص الرد من رد Interactions API (steps → model_output → content[].text)
 * مع احتياطي لشكل generateContent (candidates[0].content.parts[].text).
 * خطوات التفكير (type: 'thought') بتتخطى.
 */
function extractText(payload: Record<string, unknown>): string {
  const steps = payload.steps as Array<Record<string, unknown>> | undefined
  if (Array.isArray(steps)) {
    const chunks: string[] = []
    for (const step of steps) {
      if (step.type === 'thought') continue
      const content = step.content as Array<Record<string, unknown>> | undefined
      if (!Array.isArray(content)) continue
      for (const part of content) {
        if (typeof part.text === 'string') chunks.push(part.text)
      }
    }
    if (chunks.length > 0) return chunks.join('').trim()
  }
  const candidates = payload.candidates as Array<Record<string, unknown>> | undefined
  const content = candidates?.[0]?.content as Record<string, unknown> | undefined
  const parts = (content?.parts ?? []) as Array<Record<string, unknown>>
  return parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('').trim()
}

async function callGemini(prompt: string, maxOutputTokens: number): Promise<{ text: string; tokens: number }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS)
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/${GEMINI_API_VERSION}/interactions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        body: JSON.stringify({
          model: GEMINI_MODEL,
          input: prompt,
          store: false,
          generation_config: { max_output_tokens: maxOutputTokens, thinking_level: GEMINI_THINKING_LEVEL },
        }),
        signal: controller.signal,
      },
    )
    const raw = await response.text()
    if (!response.ok) {
      logStep('gemini_http_error', { status: response.status, body: raw.slice(0, 300) })
      throw new Error(`gemini_${response.status}`)
    }
    const payload = JSON.parse(raw) as Record<string, unknown>
    const usage = (payload.usage ?? {}) as Record<string, number>
    const tokens =
      Number(usage.total_tokens ?? usage.total_token_count ?? 0) ||
      Math.max(1, Math.round((prompt.length + extractText(payload).length) / 4))
    const text = extractText(payload)
    if (!text) throw new Error('gemini_empty_text')
    return { text, tokens }
  } finally {
    clearTimeout(timer)
  }
}

function splitKind(text: string): { kind: CommentKind | null; rest: string } {
  const lines = text.split(/\n+/)
  for (let index = 0; index < Math.min(lines.length, 3); index += 1) {
    const match = lines[index].match(/^\s*(?:النوع|التصنيف)\s*[:：]\s*(.+?)\s*$/)
    if (match) {
      const label = match[1].replace(/[.،,()]/g, '').trim()
      return { kind: KIND_MAP[label] ?? 'other', rest: lines.filter((_, position) => position !== index).join('\n') }
    }
  }
  return { kind: null, rest: text }
}

function parseReplies(text: string, limit: number): string[] {
  return text
    .split(/\n+/)
    .map((line) => line.replace(/^\s*(?:[0-9]+|[-*•])\s*[).:-]?\s*/, '').trim())
    .filter((line) => line.length > 0)
    .slice(0, Math.max(1, limit))
}

/* -------------------------------------------------------------------- الرصيد */

type Credit = { plan: string; daily_tokens: number; used_today: number; remaining: number }

async function readCredit(admin: ReturnType<typeof createClient>, userId: string): Promise<Credit> {
  const { data: profile } = await admin
    .from('profiles')
    .select('plan, tokens_used_today, credit_date')
    .eq('id', userId)
    .maybeSingle()
  const row = profile as { plan: string; tokens_used_today: number } | null
  if (!row) throw new Error('profile_missing')

  const { data: planRow } = await admin.from('plans').select('id, daily_tokens').eq('id', row.plan).maybeSingle()
  const plan = planRow as { id: string; daily_tokens: number } | null
  const daily = plan?.daily_tokens ?? 10_000

  const today = new Date().toISOString().slice(0, 10)
  const used = row.tokens_used_today ?? 0
  return { plan: row.plan, daily_tokens: daily, used_today: used, remaining: Math.max(0, daily - used) }
}

/** خصم الرصيد: بيتخطّى تماماً لحساب المالك (مفيش خصم على استخدامه هو). */
async function chargeTokens(
  admin: ReturnType<typeof createClient>,
  userId: string,
  credit: Credit,
  tokens: number,
  isOwner: boolean,
): Promise<number> {
  if (isOwner || tokens <= 0) return credit.used_today
  const nextUsed = Math.min(credit.daily_tokens, credit.used_today + tokens)
  await admin
    .from('profiles')
    .update({ tokens_used_today: nextUsed, credit_date: new Date().toISOString().slice(0, 10) })
    .eq('id', userId)
  return nextUsed
}

/** تاريخ اليوم بتوقيت القاهرة بصيغة YYYY-MM-DD. */
function cairoDay(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })
}

/** حد الردود اليومي للخطة، من جدول الخطط نفسه. */
async function planReplyCap(admin: ReturnType<typeof createClient>, plan: string): Promise<number> {
  const { data } = await admin.from('plans').select('daily_requests').eq('id', plan).maybeSingle()
  return Number((data as { daily_requests?: number } | null)?.daily_requests ?? 10)
}

async function todayNumbers(admin: ReturnType<typeof createClient>, userId: string) {
  const day = cairoDay()
  const { data: usage } = await admin
    .from('reply_usage')
    .select('replies_used, updated_at')
    .eq('user_id', userId)
    .eq('day', day)
    .maybeSingle()
  const row = usage as { replies_used?: number; updated_at?: string } | null
  const { count: upcoming } = await admin
    .from('scheduled_posts')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .gte('scheduled_at', new Date().toISOString())
  return {
    day,
    replies: Number(row?.replies_used ?? 0),
    lastReplyAt: row?.updated_at ?? null,
    upcoming: Number(upcoming ?? 0),
  }
}

/* ------------------------------------------------- ردود محلية بلا أي نداء للموديل */

function normalizeForMatch(input: string): string {
  return input
    .toLowerCase()
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const GREETING_WORDS = ['السلام عليكم', 'سلام عليكم', 'اهلا', 'اهلين', 'هاي', 'هلا', 'hi', 'hello', 'ازيك', 'ازيك يا صاحبي', 'صباح الخير', 'مساء الخير', 'صباح الفل', 'مساء الفل', 'good morning']
const THANKS_WORDS = ['شكرا', 'شكرا يا', 'تسلم', 'تسلم ايدك', 'ميرسي', 'thanks', 'thank you', 'ربنا يكرمك', 'جزاك الله خير', 'شكرا جدا']
const ACK_WORDS = ['تمام', 'ماشي', 'اوك', 'اوكيه', 'ok', 'okay', 'حاضر', 'خلاص', 'جميل', 'معاك']

const OFF_TOPIC_PATTERNS: RegExp[] = [
  /(الطقس|درجه الحراره|الجو النهارده|هتمطر|الرطوبه)/,
  /(كود|برمجه|بايثون|جافا|جافاسكريبت|اتش تي ام ال|سي شارب|خوارزمي|داتا بيس)/,
  /(مين رئيس|الانتخابات|الحكومه|الاخبار السياسيه|وزير)/,
  /(احسبلي|حل المساله|مساله رياضيات|واجب المدرسه|معادله)/,
  /(ترجملي نص|لخصلي مقاله|اكتبلي مقال|اكتبلي بحث)/,
]

function localReply(text: string): string | null {
  const n = normalizeForMatch(text)
  if (!n) return null
  if (GREETING_WORDS.some((word) => n === word || n.startsWith(word + ' '))) {
    return 'أهلاً 👋 ابعتلي أي تعليق من تعليقات فيديوهاتك وأنا أجهزلك الرد.'
  }
  if (THANKS_WORDS.some((word) => n === word || n.startsWith(word + ' '))) {
    return 'العفو 🙌'
  }
  if (ACK_WORDS.some((word) => n === word)) {
    return 'تمام، مستني التعليق اللي عايز ترد عليه.'
  }
  if (OFF_TOPIC_PATTERNS.some((pattern) => pattern.test(n))) {
    return [
      'أنا بوت CONTROL، وشغلي حاجة واحدة: تعليقات تيك توك.',
      'ابعتلي أي تعليق من تعليقاتك وأنا أرد عليه جاهز للنسخ، وكمان /video لباكدج فيديو، /voice لفويس أوفر، و/rules لقواعدك المحفوظة.',
    ].join('\n')
  }
  return null
}

/* ------------------------------------------------------- وضعا فيديو وصوت */

/** يستخرج وسيط أمر بسيط: /video ... أو "فيديو: ..." (بيتجاهل @اسم_البوت). */
function takeCommandArg(text: string, prefixes: string[]): string | null {
  const lower = text.toLowerCase()
  for (const prefix of prefixes) {
    if (!lower.startsWith(prefix.toLowerCase())) continue
    return text
      .slice(prefix.length)
      .replace(/^@[A-Za-z0-9_]+/, '')
      .replace(/^[:：\s]+/, '')
      .trim()
  }
  return null
}



function buildVideoPrompt(topic: string): string {
  return [
    'أنت كاتب محتوى محترف لتيك توك بالعامية المصرية، وبتبني باكدج فيديو كامل لصانع محتوى.',
    `الموضوع أو الفكرة: "${topic}"`,
    'اكتب بالشكل ده بالظبط، كل قسم في سطر لوحده، بلا مقدمات:',
    'الهوك: جملة أول 3 ثوان توقف التمرير، أقل من 90 حرف.',
    'السكريبت:',
    'نص متصل بسطور قصيرة زي ما صاحب الحساب هيقوله بالظبط، من غير أي طوابع زمنية ومن غير «مشهد 1» أو أي أرقام مشاهد — سطور النص بس، وبين كل فكرة والتانية سطر فاضي.',
    'النص على الشاشة:',
    'سطور قصيرة تظهر على الشاشة، كل سطر أقل من 40 حرف، من غير ترقيم مشاهد.',
    'الكابشن: سطر أو سطرين جاذبين للوصف.',
    'هاشتاجات: من 5 لـ8 هاشتاجات مناسبة.',
    'قواعد: عامية مصرية، إلا لو الموضوع نفسه مكتوب بلغة تانية فاكتب بنفس لغة الموضوع.',
    'ممنوع أي طوابع زمنية (زي 0-3 ث) وأي كلمات زي «مشهد» أو «scene» أو ترقيم مشاهد في أي جزء من الرد.',
    'بلا حشو، بلا وعود مبالغ فيها، ومتخترعش أرقام أو ادعاءات.',
  ].join('\n')
}

/** اللغات اللي بنقبل نطلبها بالاسم، مع كودها. الباقي بنسيبه للكشف التلقائي من النموذج. */
const LANGUAGE_CODES: Record<string, string> = {
  'العربية': 'ar-EG', 'عربي': 'ar-EG', 'المصرية': 'ar-EG', 'arabic': 'ar-EG', 'ar': 'ar-EG',
  'الإنجليزية': 'en-US', 'انجليزي': 'en-US', 'english': 'en-US', 'en': 'en-US',
  'الفرنسية': 'fr-FR', 'فرنساوي': 'fr-FR', 'french': 'fr-FR', 'fr': 'fr-FR',
  'الألمانية': 'de-DE', 'ألماني': 'de-DE', 'german': 'de-DE', 'de': 'de-DE',
  'الإيطالية': 'it-IT', 'إيطالي': 'it-IT', 'italian': 'it-IT', 'it': 'it-IT',
  'الإسبانية': 'es-US', 'إسباني': 'es-US', 'spanish': 'es-US', 'es': 'es-US',
  'البرتغالية': 'pt-BR', 'portuguese': 'pt-BR', 'pt': 'pt-BR',
  'الروسية': 'ru-RU', 'روسي': 'ru-RU', 'russian': 'ru-RU', 'ru': 'ru-RU',
  'التركية': 'tr-TR', 'تركي': 'tr-TR', 'turkish': 'tr-TR', 'tr': 'tr-TR',
  'الهندية': 'hi-IN', 'hindi': 'hi-IN', 'hi': 'hi-IN',
  'الأوردية': 'ur-PK', 'urdu': 'ur-PK',
  'الفارسية': 'fa-IR', 'persian': 'fa-IR', 'fa': 'fa-IR',
  'اليابانية': 'ja-JP', 'japanese': 'ja-JP', 'ja': 'ja-JP',
  'الكورية': 'ko-KR', 'korean': 'ko-KR', 'ko': 'ko-KR',
  'الصينية': 'zh-CN', 'chinese': 'zh-CN', 'zh': 'zh-CN',
  'الهولندية': 'nl-NL', 'dutch': 'nl-NL', 'nl': 'nl-NL',
  'البولندية': 'pl-PL', 'polish': 'pl-PL', 'pl': 'pl-PL',
  'الأوكرانية': 'uk-UA', 'ukrainian': 'uk-UA', 'uk': 'uk-UA',
  'الرومانية': 'ro-RO', 'romanian': 'ro-RO', 'ro': 'ro-RO',
  'اليونانية': 'el-GR', 'greek': 'el-GR', 'el': 'el-GR',
  'العبرية': 'he-IL', 'hebrew': 'he-IL', 'he': 'he-IL',
  'التايلاندية': 'th-TH', 'thai': 'th-TH', 'th': 'th-TH',
  'الفيتنامية': 'vi-VN', 'vietnamese': 'vi-VN', 'vi': 'vi-VN',
  'الإندونيسية': 'id-ID', 'indonesian': 'id-ID', 'id': 'id-ID',
  'البنغالية': 'bn-BD', 'bengali': 'bn-BD', 'bn': 'bn-BD',
  'التاميلية': 'ta-IN', 'tamil': 'ta-IN', 'ta': 'ta-IN',
  'التيلوجو': 'te-IN', 'telugu': 'te-IN', 'te': 'te-IN',
  'الماراثية': 'mr-IN', 'marathi': 'mr-IN', 'mr': 'mr-IN',
  'الكردية': 'ckb-IQ', 'kurdish': 'ckb-IQ',
}

/** يكشف لغة النص من الحروف. لو مش واضح، بنسيب النموذج يكشف بنفسه. */
function detectLanguageCode(text: string): string | null {
  if (/[\u0600-\u06FF]/.test(text)) return 'ar-EG'
  if (/[\u0590-\u05FF]/.test(text)) return 'he-IL'
  if (/[\u0370-\u03FF]/.test(text)) return 'el-GR'
  if (/[\u0400-\u04FF]/.test(text)) return /[іїєґ]/i.test(text) ? 'uk-UA' : 'ru-RU'
  if (/[\u0900-\u097F]/.test(text)) return 'hi-IN'
  if (/[\u0980-\u09FF]/.test(text)) return 'bn-BD'
  if (/[\u0B80-\u0BFF]/.test(text)) return 'ta-IN'
  if (/[\u0C00-\u0C7F]/.test(text)) return 'te-IN'
  if (/[\u0E00-\u0E7F]/.test(text)) return 'th-TH'
  if (/[\u3040-\u30FF]/.test(text)) return 'ja-JP'
  if (/[\uAC00-\uD7AF]/.test(text)) return 'ko-KR'
  if (/[\u4E00-\u9FFF]/.test(text)) return 'zh-CN'
  // نص لاتيني: بنسيب الكشف التلقائي للنموذج لأنه بيدعم أكتر من 130 لغة.
  return null
}

/** يفصل بادئة "لغة: ..." عن النص، ويرجّع كود اللغة لو معروفة. */
function parseLanguagePrefix(text: string): { languageCode: string | null; unknown: string | null; rest: string } {
  const match = text.match(/^\s*(?:لغة|اللغة|language)\s*[:：]\s*([^\n]{1,40})(?:\n|$)/i)
  if (!match) return { languageCode: null, unknown: null, rest: text }
  const label = match[1].trim().toLowerCase()
  const code = LANGUAGE_CODES[label] ?? LANGUAGE_CODES[match[1].trim()] ?? null
  return { languageCode: code, unknown: code ? null : match[1].trim(), rest: text.slice(match[0].length).trim() }
}

/** يحوّل نص PCM 16-bit من Gemini لملف MP3 عشان يتبعت كرسالة صوتية في تليجرام. */
async function textToSpeechMp3(
  script: string,
  languageCode: string | null,
): Promise<{ mp3: Uint8Array; seconds: number; sampleRate: number }> {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: script }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            ...(languageCode ? { languageCode } : {}),
            voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } },
          },
        },
      }),
    },
  )
  if (!response.ok) {
    logStep('tts_http_error', { status: response.status, body: (await response.text()).slice(0, 200) })
    throw new Error(`tts_${response.status}`)
  }
  const payload = (await response.json()) as Record<string, unknown>
  const candidates = payload.candidates as Array<Record<string, unknown>> | undefined
  const content = candidates?.[0]?.content as Record<string, unknown> | undefined
  const partList = (content?.parts ?? []) as Array<Record<string, unknown>>
  const inline = partList.find((part) => part.inlineData)?.inlineData as { data?: string } | undefined
  if (!inline?.data) throw new Error('tts_empty')

  const binary = atob(inline.data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)

  // WAV (من موديل 3.8) أو PCM خام (من الموديلات الأقدم): بنطلّع الـ PCM وأي sample rate.
  let pcm = bytes
  let sampleRate = 24000
  if (bytes.length > 44 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    const view = new DataView(bytes.buffer)
    let offset = 12
    while (offset + 8 <= bytes.length) {
      const chunkId = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
      const chunkSize = view.getUint32(offset + 4, true)
      if (chunkId === 'fmt ') sampleRate = view.getUint32(offset + 12, true)
      if (chunkId === 'data') {
        pcm = bytes.subarray(offset + 8, offset + 8 + chunkSize)
        break
      }
      offset += 8 + chunkSize + (chunkSize % 2)
    }
  }
  const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length))
  const seconds = samples.length / sampleRate

  const lameModule = (await import('https://esm.sh/@breezystack/lamejs@1.2.7')) as unknown as {
    Mp3Encoder?: unknown
    default?: { Mp3Encoder?: unknown }
  }
  const EncoderCtor = (lameModule.Mp3Encoder ?? lameModule.default?.Mp3Encoder) as
    | (new (channels: number, sampleRate: number, kbps: number) => {
        encodeBuffer: (left: Int16Array) => Uint8Array
        flush: () => Uint8Array
      })
    | undefined
  if (!EncoderCtor) throw new Error('mp3_encoder_missing')

  const encoder = new EncoderCtor(1, sampleRate, 64)
  const chunks: Uint8Array[] = []
  const blockSize = 1152
  for (let offset = 0; offset < samples.length; offset += blockSize) {
    const encoded = encoder.encodeBuffer(samples.subarray(offset, offset + blockSize))
    if (encoded.length > 0) chunks.push(encoded)
  }
  const tail = encoder.flush()
  if (tail.length > 0) chunks.push(tail)

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const mp3 = new Uint8Array(total)
  let position = 0
  for (const chunk of chunks) {
    mp3.set(chunk, position)
    position += chunk.length
  }
  return { mp3, seconds, sampleRate }
}

async function sendVoice(chatId: number | string, mp3: Uint8Array, seconds: number): Promise<boolean> {
  const form = new FormData()
  form.append('chat_id', String(chatId))
  form.append('voice', new Blob([mp3], { type: 'audio/mpeg' }), 'control-voice.mp3')
  form.append('duration', String(Math.max(1, Math.round(seconds))))
  form.append('caption', 'فويس أوفر من CONTROL')
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendVoice`, {
    method: 'POST',
    body: form,
  })
  if (!response.ok) {
    logStep('send_voice_failed', { status: response.status, body: (await response.text()).slice(0, 300) })
    return false
  }
  return true
}

/** يبعت الباكدج مقسّم على رسائل، وكل جزء جوه كود بلوك عشان النسخ بضغطة. */
async function sendVideoPackage(chatId: number | string, text: string): Promise<void> {
  const labels = ['الهوك', 'السكريبت', 'النص على الشاشة', 'الكابشن', 'هاشتاجات']
  const lines = text.split(/\n+/)
  const sections: Record<string, string[]> = {}
  let current = ''
  for (const line of lines) {
    const match = line.match(/^\s*(?:[*_#-]+\s*)?(الهوك|السكريبت|النص على الشاشة|الكابشن|هاشتاجات)\s*[:：]?\s*(.*)$/)
    if (match) {
      current = match[1]
      sections[current] = sections[current] ?? []
      if (match[2].trim()) sections[current].push(match[2].trim())
    } else if (current) {
      sections[current].push(line.trim())
    }
  }
  const order = labels.filter((label) => (sections[label] ?? []).some((line) => line.length > 0))
  if (order.length === 0) {
    await sendMessage(chatId, `<code>${escapeHtml(text.slice(0, 3500))}</code>`, true)
    return
  }
  for (const label of order) {
    const body = sections[label].filter((line) => line.length > 0).join('\n')
    await sendMessage(chatId, `<b>${escapeHtml(label)}</b>\n<code>${escapeHtml(body.slice(0, 3200))}</code>`, true)
  }
}

/* ------------------------------------------------------------------ المعالج */

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method !== 'POST') return json({ ok: true })

  if (WEBHOOK_SECRET) {
    const provided = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? ''
    if (provided !== WEBHOOK_SECRET) {
      logStep('bad_webhook_secret')
      return json({ ok: false }, 401)
    }
  }

  if (!SUPABASE_URL || !SERVICE_KEY || !BOT_TOKEN) {
    logStep('missing_env')
    return json({ ok: false }, 500)
  }

  let update: Record<string, unknown>
  try {
    update = (await request.json()) as Record<string, unknown>
  } catch {
    return json({ ok: true })
  }

  // أزرار الإنلاين: اختيار الوضع، الرصيد، القواعد — كلها محليًا بدون أي نداء للموديل.
  const callback = update.callback_query as Record<string, unknown> | undefined
  if (callback) {
    const cbId = String(callback.id ?? '')
    const cbFrom = (callback.from ?? {}) as Record<string, unknown>
    const cbMessage = (callback.message ?? {}) as Record<string, unknown>
    const cbChat = (cbMessage.chat ?? {}) as Record<string, unknown>
    const cbChatId = cbChat.id as number | undefined
    const cbUserId = cbFrom.id as number | undefined
    const data = String(callback.data ?? '')
    if (!cbChatId || !cbUserId) return json({ ok: true })

    const adminCb = createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data: ownerCb } = await adminCb.from('telegram_owner').select('*').eq('id', 1).maybeSingle()
    if (!ownerCb || Number((ownerCb as { telegram_user_id: number }).telegram_user_id) !== Number(cbUserId)) {
      await answerCallback(cbId, 'البوت ده لصاحب الحساب بس.')
      return json({ ok: true })
    }
    const ownerUserId = (ownerCb as { control_user_id: string }).control_user_id
    const creditCb = await readCredit(adminCb, ownerUserId)
    const planCb = creditCb.plan
    const { data: profileCb } = await adminCb.from('profiles').select('email').eq('id', ownerUserId).maybeSingle()
    const { data: adminRowCb } = profileCb?.email
      ? await adminCb.from('app_admins').select('role').eq('email', String(profileCb.email)).maybeSingle()
      : { data: null }
    const ownerCbFlag = (adminRowCb as { role?: string } | null)?.role === 'owner'

    if (data === 'show:balance') {
      const numbers = await todayNumbers(adminCb, ownerUserId)
      const cap = await planReplyCap(adminCb, planCb)
      const left = Math.max(0, cap - numbers.replies)
      await sendMessage(
        cbChatId,
        [`خطتك: ${planCb.toUpperCase()}`, `استخدمت النهاردة ${numbers.replies} من ${requestsText(cap)}.`, left > 0 ? `فاضلك ${requestsText(left)} لحد منتصف الليل UTC.` : 'خلص حد الطلبات النهاردة، بيتجدد منتصف الليل UTC.'].join('\n'),
        false,
        mainKeyboard(planCb, ownerCbFlag),
      )
      await answerCallback(cbId, 'ده رصيدك')
      return json({ ok: true, mode: 'button_balance' })
    }

    if (data === 'show:stats') {
      const numbers = await todayNumbers(adminCb, ownerUserId)
      const cap = await planReplyCap(adminCb, planCb)
      const left = Math.max(0, cap - numbers.replies)
      const { count: rulesCount } = await adminCb
        .from('reply_rules')
        .select('keyword', { count: 'exact', head: true })
        .eq('user_id', ownerUserId)
      const lines = [
        `خطتك: ${planCb.toUpperCase()}`,
        `الطلبات: استخدمت ${requestsText(numbers.replies)} من ${requestsText(cap)} — فاضلك ${requestsText(left)}.`,
        `قواعدك المحفوظة: ${requestsText(Number(rulesCount ?? 0))}.`,
        ownerCbFlag ? 'حساب المالك: مفيش خصم رصيد على استخدامك.' : '',
      ].filter((line) => line.length > 0)
      await sendMessage(cbChatId, lines.join('\n'), false, mainKeyboard(planCb, ownerCbFlag))
      await answerCallback(cbId, 'أرقامك')
      return json({ ok: true, mode: 'button_stats' })
    }

    if (data === 'show:rules') {
      const { data: ruleRows } = await adminCb.from('reply_rules').select('keyword').eq('user_id', ownerUserId).order('created_at', { ascending: true })
      const keywords = ((ruleRows ?? []) as Array<{ keyword: string }>).map((r) => r.keyword)
      await sendMessage(
        cbChatId,
        keywords.length ? `قواعدك المحفوظة (${keywords.length}):\n${keywords.map((k) => `• ${k}`).join('\n')}` : 'مفيش قواعد محفوظة لسه. ضيفها من شاشة الردود في CONTROL.',
        false,
        mainKeyboard(planCb, ownerCbFlag),
      )
      await answerCallback(cbId, 'قواعدك')
      return json({ ok: true, mode: 'button_rules' })
    }

    if (data.startsWith('mode:')) {
      const wanted = data.slice(5)
      if (wanted === 'image' && !planAllows(planCb, 'image', ownerCbFlag)) {
        await answerCallback(cbId, 'الصور في PRO وMAX بس')
        await sendMessage(cbChatId, 'الصور في خطة PRO وMAX. خطتك الحالية ' + planCb.toUpperCase() + ' — الترقية من صفحة «خطط وترقية» في CONTROL.', false, mainKeyboard(planCb, ownerCbFlag))
        return json({ ok: true, mode: 'image_plan_blocked', plan: planCb })
      }
      if (wanted === 'video' && !planAllows(planCb, 'video', ownerCbFlag)) {
        await answerCallback(cbId, 'سكريبت الفيديو في MAX بس')
        await sendMessage(cbChatId, 'سكريبت الفيديو في خطة MAX بس. خطتك الحالية ' + planCb.toUpperCase() + ' — الترقية من صفحة «خطط وترقية» في CONTROL.', false, mainKeyboard(planCb, ownerCbFlag))
        return json({ ok: true, mode: 'video_plan_blocked', plan: planCb })
      }
      if (wanted === 'image') {
        await answerCallback(cbId, 'الصور لسه مش متاحة')
        await sendMessage(cbChatId, 'توليد الصور لسه مش متاح: محتاج تفعيل الفاتورة على مزوّد الصور (مفيش طبقة مجانية للموديل). مش هحطلك زرار بيوعد بحاجة مش شغالة.', false, mainKeyboard(planCb, ownerCbFlag))
        return json({ ok: true, mode: 'image_unavailable', plan: planCb })
      }
      const { data: stateRow } = await adminCb
        .from('telegram_state')
        .select('explained_modes')
        .eq('chat_id', cbChatId)
        .maybeSingle()
      const explained = ((stateRow as { explained_modes?: string[] } | null)?.explained_modes ?? []) as string[]
      const firstTime = !explained.includes(wanted)
      const nextExplained = firstTime ? [...explained, wanted] : explained
      await adminCb.from('telegram_state').upsert({
        chat_id: cbChatId,
        mode: wanted,
        explained_modes: nextExplained,
        armed: true,
        updated_at: new Date().toISOString(),
      })
      // كل ضغطة بتطلب المدخلات. أول مرة بشرح مفصّل، وبعدها سطر قصير — بس لازم يبان.
      const promptText = firstTime && MODE_HINT[wanted]
        ? MODE_HINT[wanted]
        : `الوضع: ${MODE_LABEL[wanted] ?? wanted} — ابعت دلوقتي.`
      const prompted = await sendMessage(cbChatId, promptText, false, mainKeyboard(planCb, ownerCbFlag))
      if (!prompted) {
        // لو الطلب ماوصلش، التسلّح يتقفل — مفيش معالجة من غير ما البوت يطلب فعلاً.
        await adminCb.from('telegram_state').upsert({
          chat_id: cbChatId,
          mode: wanted,
          explained_modes: nextExplained,
          armed: false,
          updated_at: new Date().toISOString(),
        })
        await answerCallback(cbId, 'تعذّر إرسال الطلب، جرّب تاني')
        return json({ ok: false, mode: 'prompt_failed' })
      }
      await adminCb.from('telegram_state').upsert({
        chat_id: cbChatId,
        mode: wanted,
        explained_modes: nextExplained,
        armed: true,
        updated_at: new Date().toISOString(),
      })
      await answerCallback(cbId, 'تمام: ' + (MODE_LABEL[wanted] ?? wanted))
      return json({ ok: true, mode: 'button_mode', active: wanted, first_time: firstTime })
    }

    await answerCallback(cbId, 'مش فاهم الزرار ده')
    return json({ ok: true })
  }

  const message = (update.message ?? update.edited_message) as Record<string, unknown> | undefined
  if (!message) return json({ ok: true })

  const chat = message.chat as Record<string, unknown> | undefined
  const from = message.from as Record<string, unknown> | undefined
  const chatId = chat?.id as number | undefined
  const fromId = from?.id as number | undefined
  if (!chatId || !fromId) return json({ ok: true })

  const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  // مالك البوت: صف واحد. أول رسالة بتسجّل المالك على حساب CONTROL الموجود،
  // وأي حساب تليجرام تاني بيترفض من غير أي وصول للرصيد.
  const { data: ownerRow } = await admin.from('telegram_owner').select('*').eq('id', 1).maybeSingle()

  if (!ownerRow) {
    const { data: profile } = await admin
      .from('profiles')
      .select('id, email')
      .eq('email', 'mostfemohammed79@gmail.com')
      .maybeSingle()
    const controlUser = profile as { id: string; email: string } | null
    if (!controlUser) {
      logStep('owner_profile_missing')
      await sendMessage(chatId, 'الحساب مش جاهز على السيرفر. جرّب بعد شوية.')
      return json({ ok: true })
    }
    const { error: claimError } = await admin.from('telegram_owner').insert({
      id: 1,
      telegram_user_id: fromId,
      telegram_username: typeof from?.username === 'string' ? from.username : null,
      control_user_id: controlUser.id,
    })
    if (claimError) {
      logStep('claim_failed', { error: claimError.message })
      await sendMessage(chatId, NOT_OWNER_TEXT)
      return json({ ok: true })
    }
    logStep('owner_claimed', { telegram_user_id: fromId, control_user_id: controlUser.id })
    await sendMessage(chatId, START_TEXT)
    return json({ ok: true })
  }

  const owner = ownerRow as { telegram_user_id: number; control_user_id: string }
  if (Number(owner.telegram_user_id) !== Number(fromId)) {
    logStep('not_owner', { telegram_user_id: fromId })
    await sendMessage(chatId, NOT_OWNER_TEXT)
    return json({ ok: true })
  }

  const userId = owner.control_user_id

  // دور المالك: صف الربط لوحده مش كفاية، لازم الإيميل ده يكون مالك في app_admins.
  // لو مش مالك، البوت بيكمل كعميل عادي (بخصم رصيد) بدل ما يقفله.
  const { data: profileRow } = await admin
    .from('profiles')
    .select('id, email, plan, tokens_used_today, credit_date, created_at')
    .eq('id', userId)
    .maybeSingle()
  const ownerProfile = profileRow as
    | { id: string; email: string; plan: string; tokens_used_today: number; credit_date: string; created_at: string }
    | null
  const { data: adminRow } = ownerProfile?.email
    ? await admin.from('app_admins').select('role').eq('email', ownerProfile.email).maybeSingle()
    : { data: null }
  const isOwner = (adminRow as { role?: string } | null)?.role === 'owner'
  const planNow = (await readCredit(admin, userId)).plan
  const rawText = typeof message.text === 'string' ? message.text : typeof message.caption === 'string' ? message.caption : ''
  const text = rawText.trim()
  const lowerText = text.toLowerCase()
  const isCommandEarly = (name: string) => lowerText === name || lowerText.startsWith(`${name}@`)

  if (!text || text === '/start' || text.startsWith('/start@') || isCommandEarly('/menu')) {
    const photoSent = await sendWelcomePhoto(chatId, WELCOME_CAPTION, mainKeyboard(planNow, isOwner))
    return json({ ok: true, mode: 'menu', kind: photoSent ? 'photo' : 'text_fallback' })
  }

  if (lowerText === '/help' || lowerText.startsWith('/help@')) {
    await sendMessage(chatId, START_TEXT)
    return json({ ok: true })
  }

  // أوامر المالك: قراءة فقط — حساب، خطة، استخدام، أرقام اليوم. مفيش أي أمر
  // بيحذف أو بيغير أسعار أو بيعتمد دفعات.
  const isCommand = (name: string) => lowerText === name || lowerText.startsWith(`${name}@`)

  if (isCommand('/whoami')) {
    const lines = [
      'هويتك عند البوت',
      `• آيدي تليجرام: ${fromId}`,
      ownerProfile?.email ? `• مربوط بحساب: ${ownerProfile.email}` : '• مربوط بحساب CONTROL',
      `• الدور: ${isOwner ? 'مالك المنتج' : 'حساب عادي'}`,
    ]
    await sendMessage(chatId, lines.join('\n'))
    return json({ ok: true, mode: 'whoami', telegram_user_id: fromId, is_owner: isOwner })
  }

  if (isCommand('/account')) {
    const joined = ownerProfile?.created_at
      ? new Date(ownerProfile.created_at).toLocaleDateString('ar-EG', { timeZone: 'Africa/Cairo' })
      : '—'
    const lines = [
      'حسابك في CONTROL',
      `• الإيميل: ${ownerProfile?.email ?? '—'}`,
      `• الخطة: ${String(ownerProfile?.plan ?? '—').toUpperCase()}`,
      `• عضو من: ${joined}`,
      `• الدور: ${isOwner ? 'مالك المنتج' : 'حساب عادي'}`,
      `• آيدي تليجرام: ${fromId}`,
    ]
    await sendMessage(chatId, lines.join('\n'))
    return json({ ok: true, mode: 'account', is_owner: isOwner })
  }

  if (isCommand('/plan')) {
    const credit = await readCredit(admin, userId)
    const numbers = await todayNumbers(admin, userId)
    const cap = await planReplyCap(admin, credit.plan)
    const lines = [
      `خطتك: ${credit.plan.toUpperCase()}`,
      `• حد الطلبات اليومي: ${requestsText(cap)}`,
      `• استخدمت النهاردة: ${numbers.replies} من ${requestsText(cap)}`,
      `• منشورات مجدولة قدامك: ${numbers.upcoming}`,
      isOwner ? '• حساب المالك: مفيش خصم رصيد على استخدامك.' : '',
    ].filter((line) => line.length > 0)
    await sendMessage(chatId, lines.join('\n'))
    return json({ ok: true, mode: 'plan', plan: credit.plan, is_owner: isOwner })
  }

  if (isCommand('/balance') || isCommand('/رصيد')) {
    const credit = await readCredit(admin, userId)
    const numbers = await todayNumbers(admin, userId)
    const cap = await planReplyCap(admin, credit.plan)
    const left = Math.max(0, cap - numbers.replies)
    const lines = [
      `خطتك: ${credit.plan.toUpperCase()}`,
      `استخدمت النهاردة ${numbers.replies} من ${requestsText(cap)}.`,
      left > 0 ? `فاضلك ${requestsText(left)} لحد منتصف الليل UTC.` : 'خلص حد الطلبات النهاردة، بيتجدد منتصف الليل UTC.',
      isOwner ? 'حسابك مالك المنتج: مفيش خصم رصيد على استخدامك.' : '',
    ].filter((line) => line.length > 0)
    await sendMessage(chatId, lines.join('\n'))
    return json({ ok: true, mode: 'balance', plan: credit.plan, used: numbers.replies, cap, is_owner: isOwner })
  }

  if (isCommand('/usage')) {
    const credit = await readCredit(admin, userId)
    const numbers = await todayNumbers(admin, userId)
    const cap = await planReplyCap(admin, credit.plan)
    const lines = [
      `استخدامك النهاردة (${numbers.day} بتوقيت القاهرة)`,
      `• طلبات: ${numbers.replies} من ${requestsText(cap)}`,
      `• المتبقي لك النهاردة: ${requestsText(Math.max(0, cap - numbers.replies))}`,
      isOwner ? '• حساب المالك: مفيش خصم رصيد على استخدامك.' : '',
    ].filter((line) => line.length > 0)
    await sendMessage(chatId, lines.join('\n'))
    return json({ ok: true, mode: 'usage', is_owner: isOwner, replies: numbers.replies })
  }

  if (isCommand('/today')) {
    const credit = await readCredit(admin, userId)
    const numbers = await todayNumbers(admin, userId)
    const cap = await planReplyCap(admin, credit.plan)
    const lines = [
      'أرقام النهاردة',
      `• طلبات: ${numbers.replies} من ${requestsText(cap)}`,
      `• المتبقي: ${requestsText(Math.max(0, cap - numbers.replies))}`,
      `• منشورات جاية: ${numbers.upcoming}`,
      isOwner ? '• أنت مالك المنتج — الاستخدام محسوبش على رصيدك.' : '',
    ].filter((line) => line.length > 0)
    await sendMessage(chatId, lines.join('\n'))
    return json({ ok: true, mode: 'today', is_owner: isOwner })
  }

  if (lowerText === '/rules' || lowerText.startsWith('/rules@')) {
    const { data: ruleRows } = await admin
      .from('reply_rules')
      .select('keyword')
      .eq('user_id', userId)
      .order('created_at', { ascending: true })
    const keywords = ((ruleRows ?? []) as Array<{ keyword: string }>).map((row) => row.keyword)
    await sendMessage(
      chatId,
      keywords.length
        ? `قواعدك المحفوظة (${keywords.length}):\n${keywords.map((keyword) => `• ${keyword}`).join('\n')}`
        : 'مفيش قواعد محفوظة لسه. ضيفها من شاشة الردود في CONTROL.',
    )
    return json({ ok: true })
  }

  // وضع الشات الحالي: رد / فويس / سكريبت. بنقراه بدري عشان التحية الجاهزة متبلعش طلب فويس.
  const { data: modeRow } = await admin.from('telegram_state').select('mode').eq('chat_id', chatId).maybeSingle()
  const activeMode = (modeRow as { mode?: string } | null)?.mode ?? 'reply'

  // ردود محلية: تحية أو شكر أو «تمام» أو كلام بره شغل البوت — من غير نداء للموديل.
  // مش بتشتغل في وضع الفويس أو السكريبت: هناك النص اللي بيتبعت هو الطلب نفسه،
  // فـ«أهلاً» في وضع الفويس معناها فويس بكلمة أهلاً، مش رد جاهز.
  const canned = activeMode === 'voice' || activeMode === 'video' ? null : localReply(text)
  if (canned) {
    await sendMessage(chatId, canned)
    logStep('local_reply', { kind: 'canned' })
    return json({ ok: true, mode: 'local', charged: 0 })
  }

  // توليد الصور: متاح في PRO وMAX بس، ولسه مش موصّل لأن الموديل مالوش طبقة مجانية.
  if (isCommand('/image') || isCommand('/صورة')) {
    if (isOwner) {
      await sendMessage(chatId, 'توليد الصور لسه مش متاح: الموديل مالوش طبقة مجانية ومحتاج تفعيل الفاتورة الأول. مش هضغطلك زرار مش شغال.')
      return json({ ok: true, mode: 'image_unavailable', is_owner: true })
    }
    if (planNow === 'basic') {
      await sendMessage(chatId, 'توليد الصور متاح في خطتي PRO وMAX. خطتك الحالية BASIC — الترقية من صفحة «خطط وترقية» في CONTROL.')
      return json({ ok: true, mode: 'image_plan_blocked', plan: planNow })
    }
    await sendMessage(chatId, 'توليد الصور لسه مش متاح: محتاج تفعيل الفاتورة على مزوّد الصور (مفيش طبقة مجانية للموديل ده). هيتفعّل هنا أول ما يتفعّل الدفع، ومش هتلاقي زرار بيوعد بحاجة مش شغالة.')
    return json({ ok: true, mode: 'image_unavailable', plan: planNow })
  }

  if (activeMode === 'image' && !text.startsWith('/')) {
    await sendMessage(chatId, 'توليد الصور لسه مش متاح لحد ما تتفعّل الفاتورة على مزوّد الصور. اختار «رد على تعليق» من الأزرار وأنا أرد على تعليقاتك.', false, mainKeyboard(planNow, isOwner))
    return json({ ok: true, mode: 'image_unavailable' })
  }

  // البوابة الذرّية: أول رسالة بعد اختيار الزرار بتاخد «الطلب المعلّق» وبتقفله،
  // فأي رسالة تانية (حتى لو جت في نفس اللحظة) بترجع للأزرار من غير أي نداء للموديل.
  const { data: consumed, error: consumeError } = await admin.rpc('consume_telegram_prompt', {
    p_chat_id: chatId,
  })
  const armed = !consumeError && consumed === true
  if (!armed) {
    if (consumeError) logStep('consume_failed', { error: consumeError.message })
    const wantsVideo = takeCommandArg(text, ['/video', 'فيديو:', 'فيديو：', 'فيديو ']) !== null
    const wantsVoice = takeCommandArg(text, ['/voice', 'صوت:', 'صوت：', 'صوت ']) !== null
    const hint = wantsVideo
      ? 'سكريبت الفيديو بيبدأ من زرار «سكريبت فيديو 🎬» تحت — اضغطه وبعدها ابعت الموضوع.'
      : wantsVoice
        ? 'الفويس أوفر بيبدأ من زرار «فويس أوفر 🎙️» تحت — اضغطه وبعدها ابعت النص.'
        : null
    if (hint) {
      await sendMessage(chatId, hint, false, mainKeyboard(planNow, isOwner))
      logStep('command_needs_button', { chatId })
      return json({ ok: true, mode: 'awaiting_choice_button_hint', charged: 0 })
    }
    await sendWelcomePhoto(chatId, WELCOME_CAPTION, mainKeyboard(planNow, isOwner))
    logStep('not_armed_menu', { chatId })
    return json({ ok: true, mode: 'awaiting_choice', charged: 0 })
  }

  // وضع الفيديو: /video <موضوع> أو "فيديو: <موضوع>"
  const videoArg = takeCommandArg(text, ['/video', 'فيديو:', 'فيديو：', 'فيديو ']) ?? (activeMode === 'video' ? text : null)
  if (videoArg !== null) {
    // باكدج الفيديو في خطة MAX بس (والمالك مستثنى).
    if (!isOwner && planNow !== 'max') {
      await sendMessage(chatId, `سكريبت الفيديو في خطة MAX بس. خطتك الحالية ${planNow.toUpperCase()} — الترقية من صفحة «خطط وترقية» في CONTROL.`)
      return json({ ok: true, mode: 'video_plan_blocked', plan: planNow })
    }
    const topic = videoArg.slice(0, 400)
    if (!topic) {
      await sendMessage(chatId, 'اكتب الموضوع بعد الأمر. مثال: /video طريقة عمل قهوة مختصة في البيت')
      return json({ ok: true })
    }
    try {
      const credit = await readCredit(admin, userId)
      if (!isOwner && credit.remaining < MIN_CREDIT_TO_CALL) {
        await sendMessage(chatId, 'رصيدك اليومي من الرموز خلص. بيتجدد منتصف الليل UTC.')
        return json({ ok: true })
      }
      // كل نداء للموديل = طلب واحد من حد اليوم (نفس عدّاد الردود).
      const { error: quotaErr } = await admin.rpc('reserve_reply_quota', { p_user_id: userId, p_requested: 1 })
      if (quotaErr && String(quotaErr.message ?? '').includes('daily_reply_cap') && !isOwner) {
        const capV = await planReplyCap(admin, planNow)
        await sendMessage(chatId, replyCapMessage(planNow, capV))
        return json({ ok: true, mode: 'request_cap', plan: planNow, cap: capV })
      }
      await admin.from('telegram_state').update({ armed: false }).eq('chat_id', chatId)
      const result = await callGemini(
        buildVideoPrompt(topic),
        Math.min(MAX_OUTPUT_TOKENS, Math.max(256, isOwner ? MAX_OUTPUT_TOKENS : credit.remaining)),
      )
      const nextUsed = await chargeTokens(admin, userId, credit, result.tokens, isOwner)
      await admin.from('telegram_state').update({ armed: false }).eq('chat_id', chatId)
      await sendMessage(chatId, `باكدج فيديو عن: ${topic}`)
      await sendVideoPackage(chatId, result.text)
      logStep('video_ok', { tokens: result.tokens, charged: isOwner ? 0 : result.tokens, is_owner: isOwner, remaining: credit.daily_tokens - nextUsed })
      return json({ ok: true, mode: 'video', tokens: result.tokens, charged: isOwner ? 0 : result.tokens, remaining: credit.daily_tokens - nextUsed, package: result.text })
    } catch (error) {
      const errText = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      logStep('video_failed', { error: errText })
      await sendMessage(chatId, 'تعذّر تجهيز باكدج الفيديو دلوقتي. جرّب تاني بعد شوية.')
      return json({ ok: false, error: errText })
    }
  }

  // وضع الصوت: /voice <نص> أو "صوت: <نص>"
  const voiceArg = takeCommandArg(text, ['/voice', 'صوت:', 'صوت：', 'صوت ']) ?? (activeMode === 'voice' ? text : null)
  if (voiceArg !== null) {
    const rawScript = voiceArg.trim()
    const lang = parseLanguagePrefix(rawScript)
    if (lang.unknown) {
      await sendMessage(
        chatId,
        `اللغة «${lang.unknown}» مش مدعومة للفويس أوفر. جرّب لغة من اللي النموذج بيدعمها، أو ابعت النص من غير بادئة لغة وأنا هكشفها تلقائياً.`,
      )
      return json({ ok: true, mode: 'voice', error: 'unsupported_language' })
    }
    const script = lang.rest.trim().slice(0, 600)
    if (!script) {
      await sendMessage(chatId, 'اكتب النص بعد الأمر. مثال: /voice أهلاً بيك في كنترول، النهاردة هنتكلم عن أول فيديو ليك.')
      return json({ ok: true })
    }
    try {
      const credit = await readCredit(admin, userId)
      if (!isOwner && credit.remaining < MIN_CREDIT_TO_CALL) {
        await sendMessage(chatId, 'رصيدك اليومي من الرموز خلص. بيتجدد منتصف الليل UTC.')
        return json({ ok: true })
      }
      // كل نداء للموديل = طلب واحد من حد اليوم (نفس عدّاد الردود).
      const { error: quotaErr } = await admin.rpc('reserve_reply_quota', { p_user_id: userId, p_requested: 1 })
      if (quotaErr && String(quotaErr.message ?? '').includes('daily_reply_cap') && !isOwner) {
        const capV = await planReplyCap(admin, planNow)
        await sendMessage(chatId, replyCapMessage(planNow, capV))
        return json({ ok: true, mode: 'request_cap', plan: planNow, cap: capV })
      }
      await admin.from('telegram_state').update({ armed: false }).eq('chat_id', chatId)
      await sendChatAction(chatId, 'record_voice')
      const languageCode = lang.languageCode ?? detectLanguageCode(script)
      const { mp3, seconds, sampleRate } = await textToSpeechMp3(script, languageCode)
      const delivered = await sendVoice(chatId, mp3, seconds)
      if (!delivered) {
        await sendMessage(chatId, 'تعذّر إرسال الرسالة الصوتية. جرّب نص أقصر.')
        return json({ ok: false, error: 'send_voice_failed', seconds: Number(seconds.toFixed(1)), bytes: mp3.length, languageCode })
      }
      await admin.from('telegram_state').update({ armed: false }).eq('chat_id', chatId)
      const cost = isOwner ? 0 : 600
      const nextUsed = await chargeTokens(admin, userId, credit, cost, isOwner)
      logStep('voice_ok', { seconds: Number(seconds.toFixed(1)), bytes: mp3.length, tokens: cost, is_owner: isOwner, languageCode, sampleRate })
      return json({
        ok: true,
        mode: 'voice',
        seconds: Number(seconds.toFixed(1)),
        bytes: mp3.length,
        languageCode,
        sampleRate,
        tokens: cost,
        remaining: credit.daily_tokens - nextUsed,
      })
    } catch (error) {
      const errText = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      logStep('voice_failed', { error: errText })
      await sendMessage(chatId, 'تعذّر توليد الرسالة الصوتية باللغة دي. لو النص بلغة غير مدعومة للصوت، جرّب لغة تانية أو نص أقصر.')
      return json({ ok: false, error: errText })
    }
  }

  // سطر الموضوع اختياري: "موضوع: ..." في أول سطر.
  let topic = ''
  let comment = text
  const topicMatch = text.match(/^\s*(?:موضوع|الموضوع|topic)\s*[:：]\s*(.+?)\s*(?:\n|$)/i)
  if (topicMatch) {
    topic = topicMatch[1].slice(0, MAX_TOPIC_CHARS)
    comment = text.slice(topicMatch[0].length).trim()
    if (!comment) comment = text
  }
  if (comment.length > MAX_COMMENT_CHARS) comment = comment.slice(0, MAX_COMMENT_CHARS)

  // 1) قواعد الكلمات المفتاحية: مجاناً تماماً.
  try {
    const { data: rules } = await admin
      .from('reply_rules')
      .select('keyword, reply_text')
      .eq('user_id', userId)
    const normalizedComment = normalizeArabic(comment)
    const matched = ((rules ?? []) as Array<{ keyword: string; reply_text: string }>).filter((rule) => {
      const keyword = normalizeArabic(rule.keyword)
      return keyword.length > 0 && normalizedComment.includes(keyword)
    })

    if (matched.length > 0) {
      // الردود الجاهزة كمان بتوصل لوحدها، من غير أي هيدر.
      for (const rule of matched) {
        await sendMessage(chatId, escapeHtml(rule.reply_text))
      }
      logStep('rules_hit', { count: matched.length })
      return json({ ok: true })
    }
  } catch (error) {
    logStep('rules_failed', { error: error instanceof Error ? error.message : String(error) })
  }

  // 2) مسار الذكاء الاصطناعي: نفس الرصيد ونفس حدود الخطة.
  if (!GEMINI_API_KEY) {
    await sendMessage(chatId, 'مفتاح الذكاء الاصطناعي مش مضبوط على السيرفر.')
    return json({ ok: true })
  }

  try {
    const credit = await readCredit(admin, userId)
    if (!isOwner && credit.remaining < MIN_CREDIT_TO_CALL) {
      await sendMessage(chatId, 'رصيدك اليومي من الرموز خلص. بيتجدد منتصف الليل UTC.')
      return json({ ok: true })
    }

    const { data: quotaData, error: quotaError } = await admin.rpc('reserve_reply_quota', {
      p_user_id: userId,
      p_requested: null,
    })
    if (quotaError) {
      const quotaMessage = String(quotaError.message ?? '')
      if (quotaMessage.includes('daily_reply_cap') && !isOwner) {
        const planId = String(credit.plan ?? 'basic')
        const { data: planRow } = await admin
          .from('plans')
          .select('daily_requests')
          .eq('id', planId)
          .maybeSingle()
        const cap = Number((planRow as { daily_requests?: number } | null)?.daily_requests ?? 0)
        await sendMessage(chatId, replyCapMessage(planId, cap))
        return json({ ok: true, mode: 'reply_cap', plan: planId, cap })
      }
      if (!quotaMessage.includes('daily_reply_cap')) throw new Error(quotaMessage)
      logStep('owner_cap_bypassed', { userId })
    }

    const quota = (Array.isArray(quotaData) ? quotaData[0] : quotaData) as
      | { granted?: number; plan?: string }
      | null
    const granted = Math.max(1, Number(quota?.granted ?? (isOwner ? 3 : 1)))
    const plan = String(quota?.plan ?? credit.plan)

    // التسلّح بيتاكل بمجرد بدء الطلب، حتى لو الموديل فشل — عشان مايفضلش مفتوح.
    await admin.from('telegram_state').update({ armed: false }).eq('chat_id', chatId)
    let result: { text: string; tokens: number }
    try {
      result = await callGemini(
        buildRepliesPrompt(comment, topic, granted, plan === 'pro'),
        Math.min(REPLY_OUTPUT_TOKENS, Math.max(256, credit.remaining)),
      )
    } catch (callError) {
      await admin.rpc('release_reply_quota', { p_user_id: userId, p_count: granted })
      throw callError
    }

    const split = plan === 'pro' ? splitKind(result.text) : { kind: null as CommentKind | null, rest: result.text }
    const replies = parseReplies(split.rest, granted)

    const nextUsed = await chargeTokens(admin, userId, credit, result.tokens, isOwner)

    const remaining = isOwner ? credit.daily_tokens : Math.max(0, credit.daily_tokens - nextUsed)
    // الرد بيوصل لوحده: من غير هيدر ولا أرقام ولا كلام عن الخطة أو الرصيد.
    // الكيبورد بيرجع مع آخر رد عشان الخطوة اللي بعدها تبقى ضغطة واحدة.
    for (let i = 0; i < replies.length; i += 1) {
      const last = i === replies.length - 1
      await sendMessage(chatId, escapeHtml(replies[i]), false, last ? mainKeyboard(planNow, isOwner) : undefined)
    }
    await admin.from('telegram_state').update({ armed: false }).eq('chat_id', chatId)

    logStep('ok', { userId, plan, granted, tokens: result.tokens, charged: isOwner ? 0 : result.tokens, is_owner: isOwner, remaining, kind: split.kind, replies })
    return json({ ok: true, path: 'ai', plan, replies, kind: split.kind, tokens: result.tokens, charged: isOwner ? 0 : result.tokens, remaining })
  } catch (error) {
    const errText = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    logStep('ai_failed', { error: errText })
    await sendMessage(chatId, 'تعذّر توليد الردود دلوقتي. جرّب تاني بعد شوية.')
    return json({ ok: false, error: errText })
  }
})
