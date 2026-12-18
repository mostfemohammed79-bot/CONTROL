/**
 * CONTROL — service worker.
 *
 * الهدف: التطبيق يفتح بسرعة على الشبكات البطيئة، ويشتغل حتى لو الشبكة وقعت،
 * من غير ما يقدّم نسخة قديمة من غير ما نعرف.
 *
 *  • التنقّل (فتح صفحة): الشبكة أولاً، لكن بمهلة قصيرة (٣.٥ ثانية). لو الشبكة
 *    ما ردّتش في المهلة أو فشلت، بنعرض الهيكل المخزَّن فوراً بدل شاشة فاضية.
 *  • ملفات البناء (assets) بأسماء فيها بصمة: كاش أولاً — الملف اللي اسمه
 *    ما اتغيرش عمره ما بيتغير، فمفيش داعي ننزّله تاني.
 *  • الأيقونات والمانيفست: كاش أولاً مع تحديث في الخلفية.
 *  • مفيش أي تخزين لطلبات Supabase أو أي أصل خارجي.
 */

const CACHE = 'control-v3'
const SHELL_KEY = './'
const NETWORK_TIMEOUT_MS = 3500

const OFFLINE_FALLBACK =
  '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>CONTROL — بلا اتصال</title>' +
  '<body style="margin:0;background:#0b0b10;color:#e8e8f0;font-family:system-ui,-apple-system,Segoe UI,Cairo,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center">' +
  '<div style="padding:24px"><p style="font-size:20px;font-weight:800">مفيش اتصال بالإنترنت</p>' +
  '<p style="font-size:13px;color:#9a9ab0;margin-top:8px">افتح CONTROL تاني لما الشبكة ترجع.</p></div></body></html>'

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // نخزّن الهيكل وقت التثبيت، عشان أول فتحة بعد كده تلاقي بديل جاهز.
      try {
        const cache = await caches.open(CACHE)
        const shellUrl = new URL(SHELL_KEY, self.registration.scope).href
        const response = await fetch(shellUrl, { cache: 'reload' })
        if (response.ok) await cache.put(SHELL_KEY, response.clone())
      } catch {
        // لو فشل، هنخزّنه أول تنقّل ناجح.
      }
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // ما نمسحش كاش قديم إلا لو الهيكل الجديد اتخزّن فعلاً — عشان المستخدم
      // ما يفضلش من غير نسخة أوفلاين في النص.
      const current = await caches.open(CACHE)
      const hasShell = Boolean(await current.match(SHELL_KEY))
      const keys = await caches.keys()
      const stale = keys.filter((key) => key.startsWith('control-') && key !== CACHE)
      if (hasShell) {
        await Promise.all(stale.map((key) => caches.delete(key)))
      }
      await self.clients.claim()
    })(),
  )
})

/** يرجّع الهيكل المخزَّن، أو صفحة «بلا اتصال» لو مفيش حاجة مخزّنة. */
async function cachedShell() {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(SHELL_KEY)
  if (cached) return cached
  return new Response(OFFLINE_FALLBACK, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  })
}

/** الشبكة بمهلة قصيرة؛ لو عدّت المهلة بنلغي الطلب ونرجع للكاش. */
async function networkFirst(request) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS)
  try {
    const fresh = await fetch(request, { signal: controller.signal, cache: 'no-cache' })
    if (fresh && fresh.ok) {
      const cache = await caches.open(CACHE)
      cache.put(SHELL_KEY, fresh.clone())
    }
    return fresh
  } catch {
    return cachedShell()
  } finally {
    clearTimeout(timer)
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // فتح صفحة: شبكة بمهلة، وبعدها الهيكل المخزَّن.
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request))
    return
  }

  // المانيفست: دايماً من الشبكة — لو اتخزن، تحديث الأيقونات والاسم بيتعلق للأبد.
  if (url.pathname.endsWith('manifest-v2.json') || url.pathname.endsWith('manifest.json')) {
    event.respondWith(fetch(request, { cache: 'no-cache' }))
    return
  }

  // /favicon.ico مسار جديد بيتطلبه المتصفح بنفسه: بنسيبه للشبكة مباشرة
  // (مفيش نسخة مخزّنة منه أصلاً، فأي اعتراض من الـ SW بيضيف خطوة بدون فايدة).
  if (url.pathname === '/favicon.ico') {
    event.respondWith(fetch(request))
    return
  }

  // الأيقونات: شبكة أولاً بمهلة قصيرة، والكاش بديل — عشان الشبكة الضعيفة ما تعلّقش الصفحة.
  if (/\.(?:png|svg|ico)$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS)
        try {
          const fresh = await fetch(request, { cache: 'no-cache', signal: controller.signal })
          if (fresh && fresh.ok) {
            const cache = await caches.open(CACHE)
            cache.put(request, fresh.clone())
          }
          return fresh
        } catch {
          const cache = await caches.open(CACHE)
          const cached = await cache.match(request)
          if (cached) return cached
          return fetch(request).catch(() => new Response('', { status: 504 }))
        } finally {
          clearTimeout(timer)
        }
      })(),
    )
    return
  }

  // ملفات البناء: كاش أولاً (الاسم فيه بصمة، فالمحتوى ثابت).
  if (url.pathname.includes('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE)
        const cached = await cache.match(request)
        if (cached) return cached
        const fresh = await fetch(request)
        if (fresh && fresh.ok) cache.put(request, fresh.clone())
        return fresh
      })(),
    )
    return
  }

  // أيقونات ومانيفست وخطوط محلية: كاش أولاً مع تحديث في الخلفية.
  if (/\.(?:png|svg|webmanifest|ico|woff2?|css|js)$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE)
        const cached = await cache.match(request)
        const network = fetch(request)
          .then((response) => {
            if (response.ok) cache.put(request, response.clone())
            return response
          })
          .catch(() => cached)
        return cached || network
      })(),
    )
  }
})
