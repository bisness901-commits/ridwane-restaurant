import { NextResponse } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { rateLimit } from '@/lib/security/rate-limit'

// Rafraîchit la session Supabase à chaque requête (cookies httpOnly).
export async function middleware(request) {
  const { pathname } = request.nextUrl

  /* ---- Liens d'aperçu Vercel : on renvoie toujours vers l'adresse de production.
     Les déploiements d'aperçu sont des origines différentes : la session
     Supabase n'y existe pas, donc l'app y tourne en anonyme — historique
     vide, « permission denied » sur les commandes et sur la lecture des
     tickets. Un seul point d'entrée : ridwane-restaurant.vercel.app.
     Les autres domaines (domaine propre à venir, localhost) ne sont pas
     touchés. */
  const host = request.nextUrl.hostname || ''
  const PROD_HOST = 'ridwane-restaurant.vercel.app'
  if (host.endsWith('.vercel.app') && host !== PROD_HOST) {
    const dest = new URL(pathname + request.nextUrl.search, `https://${PROD_HOST}`)
    return NextResponse.redirect(dest, 307)
  }

  /* ---- Garde générique sur l'API -------------------------------------
     300 requêtes/minute par IP, toutes routes /api confondues : protège
     contre le scraping et les boucles d'un client défaillant. Les limites
     fines (commande, webhook, session de table) sont posées dans chaque
     route, là où le contexte métier est connu. */
  // /api/version est interrogé toutes les 60 s par chaque appareil :
  // hors limiteur et sans rafraîchissement de session Supabase.
  if (pathname === '/api/version') return NextResponse.next()
  if (pathname.startsWith('/api/')) {
    const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'inconnu'
    let rl = { ok: true, retryAfter: 0 }
    try {
      rl = await rateLimit({ key: `api:${ip}`, limit: 300, windowMs: 60_000 })
    } catch (e) {
      console.error('[middleware] limiteur indisponible :', e?.message) // on laisse passer plutôt que de couper le site
    }
    if (!rl.ok) {
      return new NextResponse(JSON.stringify({ error: 'rate_limited', message: 'Trop de requêtes' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': String(rl.retryAfter) }
      })
    }
    // charge utile anormalement grosse : refusée avant lecture du corps
    const len = Number(request.headers.get('content-length') || 0)
    if (len > 100_000) {
      return new NextResponse(JSON.stringify({ error: 'payload_too_large' }), {
        status: 413,
        headers: { 'content-type': 'application/json' }
      })
    }
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) return NextResponse.next()

  let response = NextResponse.next({ request })

  // Si Supabase est mal configuré ou injoignable, le site doit rester en ligne :
  // on laisse passer la requête au lieu de renvoyer « Routing Middleware failed ».
  try {
    new URL(url) // lève une erreur si l'adresse est invalide
    const supabase = createServerClient(url, key, {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(list) {
          list.forEach(({ name, value }) => request.cookies.set(name, value))
          response = NextResponse.next({ request })
          list.forEach(({ name, value, options }) => response.cookies.set(name, value, options))
        }
      }
    })
    await supabase.auth.getUser()
  } catch (e) {
    console.error('[middleware] Supabase indisponible :', e?.message)
    return NextResponse.next()
  }
  return response
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)']
}
