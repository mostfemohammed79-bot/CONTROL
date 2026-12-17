/**
 * CONTROL — service worker بسيط.
 * الهدف: يجعل التطبيق قابلاً للتثبيت على الشاشة الرئيسية، ويغطي حالة انقطاع الشبكة،
 * من غير ما يخزّن بناءً قديماً: أي طلب تنقّل بيجيب النسخة الحية من الشبكة أولاً
 * (بلا كاش للمتصفح)، والكاش بيُستخدم فقط لو الشبكة وقعت.
 * المسارات في التطبيق من نوع hash، فكل تنقّل بيوصل لنفس المستند الجذري.
 */
const CACHE = 'control-v1'
const OFFLINE_FALLBACK =
  '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>CONTROL — بلا اتصال</title>' +
  '<body style="margin:0;background:#0b0b10;color:#e8e8f0;font-family:system-ui,-apple-system,Segoe UI,Cairo,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center">' +
  '<div style="padding:24px"><p style="font-size:20px;font-weight:800">مفيش اتصال بالإنترنت</p>' +
  '<p style="font-size:13px;color:#9a9ab0;margin-top:8px">افتح CONTROL تاني لما الشبكة ترجع.</p></div></body></html>'

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // التنقّل: الشبكة أولاً دائماً، والكاش بديل عند انقطاعها فقط.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request, { cache: 'no-store' })
          const cache = await caches.open(CACHE)
          cache.put(request, fresh.clone())
          return fresh
        } catch {
          const cache = await caches.open(CACHE)
          const cached = await cache.match(request)
          if (cached) return cached
          return new Response(OFFLINE_FALLBACK, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
      })(),
    )
    return
  }

  // بقية الملفات الثابتة (أيقونات، manifest): الكاش أولاً مع تحديث في الخلفية.
  if (/\.(?:png|svg|webmanifest|ico|woff2?)$/.test(url.pathname)) {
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
