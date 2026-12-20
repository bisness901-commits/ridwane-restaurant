/* Ridwane Restaurant — service worker (PWA)
   Stratégies :
   - navigations (pages)  : réseau d'abord, cache en secours, puis page hors-ligne
   - assets _next/static  : cache d'abord (noms hachés = immuables)
   - images / icônes      : cache d'abord + revalidation en arrière-plan
   - le reste (GET)       : réseau d'abord + copie en cache
   Les appels Supabase (autre origine) ne sont JAMAIS mis en cache. */

const VERSION = 'ridwane-offline-v7'
const MAX_ENTRIES = 320
const SHELL = [
  '/',
  '/login',
  '/pos',
  '/offline.html',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
  '/favicon.png',
  '/brand/logo.jpg',
  '/brand/logo-ridwane.jpg',
  '/brand/entete.jpg'
]
// Toutes les photos du menu, mises en cache dès l'installation (Eod, 20/12) :
// produits + images/icônes des rubriques, pour qu'elles s'affichent hors-ligne
// même si la rubrique n'a jamais été ouverte avec le réseau.
const MENU_PHOTOS = [
  '/produits/menu-basic-cafe-jus.webp',
  '/produits/menu-basic.webp',
  '/produits/menu-premium.webp',
  '/produits/cafe.webp',
  '/produits/jus.webp',
  '/produits/croissant.webp',
  '/produits/pain-chocolat.webp',
  '/produits/pain-raisin.webp',
  '/produits/pain-normal.webp',
  '/produits/omelette.webp',
  '/produits/oeuf.webp',
  '/produits/crepe.webp',
  '/produits/fondant.webp',
  '/produits/datte.webp',
  '/produits/miel.webp',
  '/produits/confiture.webp',
  '/produits/beurre.webp',
  '/produits/yaourt.webp',
  '/produits/salade-fruit.webp',
  '/brand/spec-petit-dejeuner.webp',
  '/brand/spec-formules.webp',
  '/brand/spec-cascroute.webp',
  '/brand/spec-snack.webp',
  '/brand/spec-sucre.webp',
  '/brand/ico-petit-dejeuner.webp',
  '/brand/ico-formules.webp',
  '/brand/ico-cascroute.webp',
  '/brand/ico-snack.webp',
  '/brand/ico-sucre.webp'
]

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION)
      // addAll échoue en bloc : on ajoute une par une pour être tolérant
      await Promise.all(
        [...SHELL, ...MENU_PHOTOS].map(url =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
        )
      )
      self.skipWaiting()
    })()
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))
      // Navigation Preload : le réseau démarre pendant le réveil du SW.
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable().catch(() => {})
      }
      await trimCache()
      await self.clients.claim()
    })()
  )
})

// Cache borné : on garde les entrées récentes, le shell/photos d'abord
// (ils sont réinsérés à chaque install). Évite de remplir le téléphone.
async function trimCache() {
  try {
    const cache = await caches.open(VERSION)
    const keys = await cache.keys()
    if (keys.length <= MAX_ENTRIES) return
    const keep = new Set([...SHELL, ...MENU_PHOTOS].map(u => new URL(u, self.location.origin).href))
    let excess = keys.length - MAX_ENTRIES
    for (const req of keys) {
      if (excess <= 0) break
      if (keep.has(req.url)) continue
      await cache.delete(req)
      excess--
    }
  } catch {}
}

self.addEventListener('message', event => {
  if (event.data === 'skip-waiting') self.skipWaiting()
})

self.addEventListener('fetch', event => {
  const req = event.request
  if (req.method !== 'GET') return

  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return // Supabase & co : jamais de cache
  if (url.pathname.startsWith('/_next/webpack-hmr')) return

  // --- Pages ---
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const preload = event.preloadResponse ? await event.preloadResponse : null
          const fresh = preload || (await fetch(req, { cache: 'no-store' }))
          const cache = await caches.open(VERSION)
          if (fresh.ok) cache.put(req, fresh.clone()).catch(() => {})
          return fresh
        } catch {
          const cache = await caches.open(VERSION)
          // page déjà vue -> version en cache ; sinon page « hors ligne »
          return (
            (await cache.match(req)) ||
            (await cache.match('/offline.html')) ||
            new Response('Hors ligne', { status: 503, headers: { 'Content-Type': 'text/plain' } })
          )
        }
      })()
    )
    return
  }

  // --- Images : cache d'abord, revalidation en arrière-plan ---
  // (une photo de plat remplacée sous le même nom finit par se mettre à jour)
  const isImage = /\.(?:png|jpg|jpeg|svg|webp|ico)$/.test(url.pathname)
  if (isImage && !url.pathname.startsWith('/_next/static/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(VERSION)
        const hit = await cache.match(req)
        const revalidate = fetch(req)
          .then(fresh => {
            if (fresh.ok) cache.put(req, fresh.clone()).catch(() => {})
            return fresh
          })
          .catch(() => null)
        if (hit) {
          event.waitUntil(revalidate)
          return hit
        }
        return (await revalidate) || new Response('', { status: 504 })
      })()
    )
    return
  }

  // --- Assets statiques hachés : cache d'abord (immuables) ---
  const isStatic =
    url.pathname.startsWith('/_next/static/') ||
    /\.(?:woff2?|css|js)$/.test(url.pathname)

  if (isStatic) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(VERSION)
        const hit = await cache.match(req)
        if (hit) return hit
        try {
          const fresh = await fetch(req)
          if (fresh.ok) cache.put(req, fresh.clone()).catch(() => {})
          return fresh
        } catch {
          return hit || new Response('', { status: 504 })
        }
      })()
    )
    return
  }

  // --- Reste : réseau d'abord, cache en secours ---
  event.respondWith(
    (async () => {
      try {
        return await fetch(req)
      } catch {
        const cache = await caches.open(VERSION)
        return (await cache.match(req)) || new Response('', { status: 504 })
      }
    })()
  )
})
