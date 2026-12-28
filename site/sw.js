const cacheName = 'musafir-static-v13'
const assets = ["/alpine.webp","/art0.webp","/art1.webp","/art2.webp","/art3.webp","/city.jpg","/dunes.jpg","/flower.svg","/grain.svg","/hills.jpg","/index.html","/lake.jpg","/peak.svg","/robots.txt","/sea.jpg","/season0.webp","/season1.webp","/season2.webp","/season3.webp","/season4.webp","/season5.webp","/story.mp3","/valley0.webp","/valley1.webp","/valley2.webp","/assets/caveat-latin-700-normal-yP9URLHn.woff2","/assets/dist-Cy89JWsZ.js","/assets/fraunces-latin-600-normal-CG9Iy3t_.woff2","/assets/index-15yRlwFB.css","/assets/index-ChglFvxC.js","/assets/leaflet-src-DC1kVL6H.js","/assets/leaflet-vh-t_kPv.css","/assets/lora-cyrillic-500-normal--5FOg7lM.woff2","/assets/lora-cyrillic-ext-500-normal-Dnb2NU5E.woff2","/assets/lora-latin-500-normal-CAWstBeC.woff2","/assets/lora-latin-ext-500-normal-CqJYWPzZ.woff2","/assets/lora-math-500-normal-DXlGjHRI.woff2","/assets/lora-symbols-500-normal-BVucsX4z.woff2","/assets/lora-vietnamese-500-normal-BzNU44zV.woff2","/assets/manrope-cyrillic-wght-normal-CxyjsQmI.woff2","/assets/manrope-extra-wght-normal-3zZWPSWo.woff2","/assets/manrope-greek-wght-normal-v5EedjdI.woff2","/assets/manrope-latin-ext-wght-normal-pZew50i2.woff2","/assets/manrope-latin-wght-normal-DJf-PKTH.woff2","/assets/manrope-vietnamese-wght-normal-DbIfQeFN.woff2","/assets/maplibre-gl-worker-nLUNR9hF.js","/assets/print-Bs1TCxWP.js","/assets/rolldown-runtime-Dl_DZoUm.js","/assets/terrain-Bp8PX4d-.css","/assets/terrain-Ci9zdMPm.js","/auth-bridge.js","/auth-styles.css","/ux-enhancements.js","/ux-enhancements.css"]
const networkFirst = new Set(["/index.html", "/auth-bridge.js", "/auth-styles.css", "/ux-enhancements.js", "/ux-enhancements.css", "/assets/index-ChglFvxC.js", "/assets/terrain-Ci9zdMPm.js"])

self.oninstall = e => e.waitUntil(
  caches.open(cacheName).then(c => c.addAll(assets.map(path => new Request(path, { cache: 'reload' })))).then(() => self.skipWaiting())
)

self.onactivate = e => e.waitUntil(
  caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("musafir-static-") && k !== cacheName).map(k => caches.delete(k))))
    .then(() => self.clients.claim())
)

self.onfetch = e => {
  const u = new URL(e.request.url)
  // Never intercept API calls, auth callbacks, cross-origin requests, or non-GET requests.
  if (u.origin !== location.origin || e.request.method !== "GET" || u.pathname.startsWith("/api/")) return
  const path = u.pathname === "/" ? "/index.html" : u.pathname
  if (networkFirst.has(path)) {
    e.respondWith(
      fetch(e.request)
        .then(r => {
          if (r.ok) {
            const copy = r.clone()
            caches.open(cacheName).then(c => c.put(path, copy)).catch(() => {})
          }
          return r
        })
        .catch(() => caches.match(path))
    )
    return
  }
  if (assets.includes(path)) {
    e.respondWith(caches.open(cacheName).then(c => c.match(path)).then(r => r || fetch(e.request)))
  }
}
