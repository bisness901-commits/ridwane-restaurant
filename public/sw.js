/* Ridwane Restaurant — service worker (PWA)
   Stratégies :
   - navigations (pages)  : réseau d'abord, cache en secours, puis page hors-ligne
   - assets _next/static  : cache d'abord (noms hachés = immuables)
   - images / icônes      : cache d'abord + revalidation en arrière-plan
   - le reste (GET)       : réseau d'abord + copie en cache
   Les appels Supabase (autre origine) ne sont JAMAIS mis en cache. */

const VERSION = 'ridwane-offline-v11'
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
  '/brand/logo.webp',
  '/brand/entete.webp',
  // Logos d'impression (bon client + reçu) : précachés pour que le
  // premier ticket, même hors-ligne, sorte avec ses logos.
  '/brand/logo-print.webp',
  '/brand/masrvi-logo.webp',
  '/brand/whatsapp-logo.svg'
]
// Toutes les photos du menu, mises en cache dès l'installation (Eod, 20/12) :
// produits + images/icônes des rubriques, pour qu'elles s'affichent hors-ligne
// même si la rubrique n'a jamais été ouverte avec le réseau.
const MENU_PHOTOS = [
  '/produits/menu-basic-cafe-jus.webp',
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

// Pages indispensables hors-ligne : leur précache doit réussir en
// entier. Le reste du shell (icônes, logos) et les photos du menu sont
// best-effort : un échec ne bloque pas la mise à jour.
const CRITICAL_SHELL = ['/', '/login', '/pos', '/offline.html']

/** Met une page en cache avec les fichiers JS/CSS qu'elle charge.
 *  Une réponse issue d'une redirection (/pos -> /login sans session) est
 *  recopiée : telle quelle, le navigateur refuse de l'afficher hors-ligne. */
async function cachePage(cache, url, extra = []) {
  const res = await fetch(new Request(url, { cache: 'reload', credentials: 'same-origin' }))
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const html = await res.text()
  await cache.put(url, new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
  const assets = new Set([...(html.match(/\/_next\/static\/[^"'\\\s)]+\.(?:js|css|woff2)/g) || []), ...extra])
  await Promise.all([...assets].map(async a => {
    if (!(await cache.match(a))) await cache.add(a).catch(() => {})
  }))
  return !res.redirected
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION)
      // addAll échoue en bloc : on ajoute une par une, en notant les
      // échecs du shell critique (20/12 c : précache incomplet).
      const results = await Promise.all(
        [...SHELL, ...MENU_PHOTOS].map(async url => {
          try {
            if (CRITICAL_SHELL.includes(url)) await cachePage(cache, url)
            else await cache.add(new Request(url, { cache: 'reload' }))
            return true
          } catch {
            return false
          }
        })
      )
      const shellOk = CRITICAL_SHELL.every(url => {
        const idx = SHELL.indexOf(url)
        return idx >= 0 && results[idx]
      })
      if (!shellOk) {
        // Précache incomplet (réseau coupé pendant la mise à jour…) :
        // l'installation ÉCHOUE — pas de skipWaiting, l'ancien service
        // worker et son cache complet continuent de servir l'app, et le
        // navigateur réessaiera l'installation au prochain contrôle de
        // mise à jour (retour du réseau, rechargement). Avant, le
        // nouveau SW s'activait et supprimait l'ancien cache : hors
        // ligne cassé jusqu'au prochain passage en ligne.
        throw new Error('Précache shell incomplet : installation reportée')
      }
      await self.skipWaiting()
    })()
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      // Ne supprimer les anciens caches que si le nouveau contient le
      // shell critique en entier (20/12 c) : sinon ils restent le
      // secours hors-ligne (repli caches.match des navigations).
      const cache = await caches.open(VERSION)
      const shellHits = await Promise.all(
        CRITICAL_SHELL.map(url => cache.match(url, { ignoreSearch: true }).catch(() => null))
      )
      if (shellHits.every(Boolean)) {
        const keys = await caches.keys()
        await Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))
      }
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
  if (event.data === 'trim-cache') event.waitUntil(trimCache())
  // Équipe connectée : garder SON écran /pos pour une réouverture sans réseau
  // (la connexion change de page sans navigation, donc rien n'était gardé).
  if (event.data?.type === 'cache-pos') {
    event.waitUntil(caches.open(VERSION).then(c => cachePage(c, '/pos', event.data.assets || [])).catch(() => {}))
  }
})

// Trim périodique : activate ne suffit pas (un Primax peut rester des
// jours sans redémarrer le SW pendant que les navigations/photos
// s'accumulent). On reborne le cache au plus toutes les 10 minutes,
// à l'occasion d'une écriture en cache.
let lastTrim = 0
function maybeTrim(event) {
  const now = Date.now()
  if (now - lastTrim < 10 * 60 * 1000) return
  lastTrim = now
  event.waitUntil(trimCache())
}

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
          maybeTrim(event)
          return fresh
        } catch {
          const cache = await caches.open(VERSION)
          // page déjà vue -> version en cache ; sinon page « hors ligne ».
          // ignoreSearch : /?k=<QR>, /login?err=… ou /pos?… retombent sur
          // la page précachée sans paramètres plutôt que sur « hors ligne ».
          return (
            (await cache.match(req, { ignoreSearch: true })) ||
            // Ancien cache conservé (précache du nouveau incomplet) :
            // il sert encore de secours plutôt qu'une page hors-ligne.
            (await caches.match(req, { ignoreSearch: true }).catch(() => null)) ||
            (await cache.match('/offline.html')) ||
            (await caches.match('/offline.html').catch(() => null)) ||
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
        const hit = await cache.match(req, { ignoreSearch: true })
        const revalidate = fetch(req)
          .then(fresh => {
            if (fresh.ok) cache.put(req, fresh.clone()).catch(() => {})
            return fresh
          })
          .catch(() => null)
        if (hit) {
          event.waitUntil(revalidate)
          maybeTrim(event)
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
        const hit = await cache.match(req, { ignoreSearch: true })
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

  // --- Reste : réseau d'abord, cache en secours (jamais l'API) ---
  event.respondWith(
    (async () => {
      try {
        return await fetch(req)
      } catch {
        if (url.pathname.startsWith('/api/')) return new Response('', { status: 504 })
        const cache = await caches.open(VERSION)
        return (await cache.match(req, { ignoreSearch: true })) || new Response('', { status: 504 })
      }
    })()
  )
})
