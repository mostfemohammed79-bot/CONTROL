/**
 * CONTROL — service worker إشعار النقل.
 *
 * المهمة: أي متصفح عنده الـ service worker القديم بتاع التطبيق على نطاق
 * GitHub Pages يمسح كاش CONTROL وبس، ويشيل تسجيل الـ service worker بتاعه،
 * فالنسخة القديمة من التطبيق ما تفضلش بتظهر من الكاش بعد النقل.
 *
 * حدود صارمة:
 *  • بيمسح الكاشات اللي اسمها بيبدأ بـ `control-` فقط. أي كاش تاني على نفس
 *    النطاق (أو أي نطاق تاني) ما بيتلمسش.
 *  • بيعيد تحميل الصفحات اللي جوّه نطاق التسجيل بتاعه هو بس (self.registration.scope).
 *    أي تاب تاني ما بيتلمسش.
 *  • في الآخر بيلغي تسجيل نفسه (self.registration.unregister) لأن صفحة الإشعار
 *    صفحة ثابتة ومش محتاجة service worker خالص.
 */

const CONTROL_CACHE_PREFIX = 'control-'
const NOTICE_CACHE = 'control-notice-v1'

self.addEventListener('install', (event) => {
  // نتثبت على طول من غير ما نستنى نسخة قديمة تتنحّى.
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const scope = self.registration.scope

      // ١) امسح كاشات CONTROL بس (control-v2 القديم وأي إصدار سابق).
      const keys = await caches.keys()
      const mine = keys.filter((key) => key.startsWith(CONTROL_CACHE_PREFIX) && key !== NOTICE_CACHE)
      await Promise.all(mine.map((key) => caches.delete(key)))

      // ٢) خُد السيطرة على صفحات النطاق ده بس.
      await self.clients.claim()

      // ٣) أعِد تحميل الصفحات اللي جوّه نطاق التسجيل ده بس، عشان تشوف الإشعار
      //    بدل الهيكل المخزَّن. أي تاب خارج النطاق ما بيتلمسش.
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of clients) {
        if (!client.url.startsWith(scope)) continue
        try {
          await client.navigate(client.url)
        } catch {
          // لو المتصفح رفض إعادة التحميل، أول تحديث يدوي هيجيب الإشعار.
        }
      }

      // ٤) شيل تسجيل الـ service worker بتاع CONTROL نفسه — الصفحة مش محتاجاه.
      await self.registration.unregister()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  // مفيش أي تخزين: كل طلب بيروح للشبكة زي ما هو.
  event.respondWith(fetch(event.request))
})
