/**
 * POST /api/scan-menu — Pilier 3 : scan IA d'un menu (photo) via Gemini.
 *
 * Entrée : { imageBase64, mimeType?, geminiKey? }
 *   - imageBase64 : data URL (data:image/jpeg;base64,…) ou base64 brut.
 *   - geminiKey (facultatif) : clé collée dans les réglages du POS par le
 *     gérant. Sinon on utilise la variable serveur GEMINI_API_KEY.
 *     La clé n'est JAMAIS journalisée, ni renvoyée, ni stockée en base.
 * Sortie : { ok: true, categories: [{slug,label}], items: [{category_slug,name,description,price}] }
 *   Prix en MRU, relus/corrigés par le gérant dans l'interface avant import.
 *
 * Sans clé (ni body ni env) -> 400 { error: 'missing_gemini_key' } avec un
 * message clair. Le reste de l'app ne dépend pas de cette route.
 *
 * Authentification : session Supabase + staff ADMIN actif (même niveau
 * que l'onglet Menu & Produits qui héberge le scan), rôle lu en base —
 * jamais dans le corps. Sans session : 401, rôle insuffisant : 403.
 */
import { json, sameOrigin } from '@/lib/security/http'
import { rateLimit, rateLimitHeaders } from '@/lib/security/rate-limit'
import { guardApiRoles } from '@/lib/security/rbac'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MODEL = 'gemini-flash-lite-latest' // 2026-11-26 : gemini-2.0-flash et gemini-2.5-flash ne sont plus disponibles pour les nouveaux comptes (404) ; gemini-3.8-flash surchargé (503) ; gemini-flash-lite-latest testé OK (texte + vision) avec la clé du 26/11.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024 // 10 Mo de base64 décodé (photo déjà réduite côté client)

const PROMPT = `Tu es un extracteur de menu de restaurant. Analyse cette photo de menu (Nouakchott, Mauritanie, prix en ouguiya MRU) et renvoie UNIQUEMENT du JSON valide, sans markdown, sans explication, avec exactement cette forme :
{"categories":[{"slug":"petit-dejeuner","label":"Petit déjeuner"}],"items":[{"category_slug":"petit-dejeuner","name":"Omelette fromage","description":"Oeufs, fromage fondu","price":150}]}
Règles :
- categories : une entrée par rubrique visible, slug en minuscules avec tirets (ex. petit-dejeuner, cascroute, snack, sucre, boissons). Si aucune rubrique claire, utilise une seule catégorie {"slug":"snack","label":"Snack"}.
- items : un objet par plat/boisson lisible, avec category_slug qui existe dans categories.
- name : 80 caractères max, tel qu'écrit sur le menu. description : courte (300 max) ou "" si absente.
- price : nombre entier en MRU (ex. 150, pas "150 MRU", pas de virgule). Si un prix est illisible, mets 0.
- Ignore les logos, adresses, numéros de téléphone et textes décoratifs. Ne rien inventer : seulement ce qui est lisible.`

function slugify(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

/** Extrait le premier objet JSON d'une réponse qui peut contenir du markdown. */
function extractJson(text) {
  if (!text) return null
  const cleaned = String(text)
    .replace(/```(?:json)?/gi, '')
    .trim()
  try {
    return JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start === -1 || end <= start) return null
    try {
      return JSON.parse(cleaned.slice(start, end + 1))
    } catch {
      return null
    }
  }
}

function sanitize(parsed) {
  if (!parsed || typeof parsed !== 'object') return null
  const rawCats = Array.isArray(parsed.categories) ? parsed.categories : []
  const categories = []
  const seen = new Set()
  for (const c of rawCats) {
    const slug = slugify(c?.slug || c?.label)
    const label = String(c?.label || c?.slug || '').trim().slice(0, 60)
    if (!slug || !label || seen.has(slug)) continue
    seen.add(slug)
    categories.push({ slug, label })
  }
  if (!categories.length) categories.push({ slug: 'snack', label: 'Snack' })

  const rawItems = Array.isArray(parsed.items) ? parsed.items : []
  const items = []
  for (const it of rawItems) {
    const name = String(it?.name || '').trim().slice(0, 80)
    const price = Math.round(Number(it?.price))
    if (!name || !Number.isFinite(price) || price < 0 || price > 100000) continue
    let cat = slugify(it?.category_slug)
    if (!seen.has(cat)) cat = categories[0].slug
    items.push({
      category_slug: cat,
      name,
      description: String(it?.description || '').trim().slice(0, 300),
      price
    })
  }
  return { categories, items }
}

export async function POST(req) {
  if (!sameOrigin(req)) {
    return json({ error: 'cross_origin', message: 'Origine non autorisée' }, 403)
  }

  // Authentification admin (cookies same-origin : l'usage connecté,
  // depuis Menu & Produits, ne change pas).
  const { res: denied } = await guardApiRoles(['admin'])
  if (denied) return denied

  // Débit : 10 scans/minute par IP (l'IA coûte cher, on ne laisse pas mitrailler).
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'inconnu'
  const limit = await rateLimit({ key: `scan:${ip}`, limit: 10, windowMs: 60_000 })
  if (!limit.ok) {
    return json(
      { error: 'rate_limited', message: 'Trop de scans, patientez une minute.' },
      429,
      { ...rateLimitHeaders(limit), 'retry-after': String(limit.retryAfter) }
    )
  }

  let body
  try {
    body = await req.json()
  } catch {
    return json({ error: 'validation_error', message: 'JSON invalide' }, 400)
  }

  // Clé : body (réglages POS) d'abord, sinon variable serveur. Jamais loguée.
  const geminiKey =
    typeof body?.geminiKey === 'string' && body.geminiKey.trim()
      ? body.geminiKey.trim()
      : process.env.GEMINI_API_KEY || ''
  if (!geminiKey) {
    return json(
      {
        error: 'missing_gemini_key',
        message:
          'Clé Gemini manquante : collez-la dans les réglages du POS (champ « Clé Gemini ») ou définissez la variable serveur GEMINI_API_KEY, puis réessayez.'
      },
      400
    )
  }

  const raw = String(body?.imageBase64 || '')
  if (!raw) return json({ error: 'validation_error', message: 'Aucune image fournie' }, 400)
  const match = raw.match(/^data:([^;]+);base64,(.+)$/s)
  const mimeType = match ? match[1] : String(body?.mimeType || 'image/jpeg')
  const base64 = match ? match[2] : raw.replace(/\s/g, '')
  if (!/^(image\/jpeg|image\/png|image\/webp)$/.test(mimeType)) {
    return json({ error: 'validation_error', message: 'Image JPG, PNG ou WebP uniquement' }, 400)
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(base64) || base64.length < 1000) {
    return json({ error: 'validation_error', message: 'Image illisible ou trop petite' }, 400)
  }
  if (base64.length * 0.75 > MAX_IMAGE_BYTES) {
    return json({ error: 'validation_error', message: 'Image trop lourde (10 Mo max)' }, 400)
  }

  let geminiRes
  try {
    geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: PROMPT },
                { inline_data: { mime_type: mimeType, data: base64 } }
              ]
            }
          ],
          generationConfig: { temperature: 0.1, maxOutputTokens: 8192 }
        }),
        signal: AbortSignal.timeout(60_000)
      }
    )
  } catch {
    return json({ error: 'gemini_unreachable', message: 'Gemini injoignable : vérifiez la connexion.' }, 502)
  }

  if (!geminiRes.ok) {
    if (geminiRes.status === 400 || geminiRes.status === 403) {
      return json(
        { error: 'gemini_key_invalid', message: 'Clé Gemini refusée : vérifiez la clé dans les réglages.' },
        400
      )
    }
    if (geminiRes.status === 429) {
      return json({ error: 'gemini_rate_limited', message: 'Gemini saturé : réessayez dans une minute.' }, 429)
    }
    return json({ error: 'gemini_error', message: 'Erreur Gemini (' + geminiRes.status + ')' }, 502)
  }

  let payload
  try {
    payload = await geminiRes.json()
  } catch {
    return json({ error: 'gemini_error', message: 'Réponse Gemini illisible.' }, 502)
  }
  const text = payload?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || ''
  const parsed = extractJson(text)
  const clean = sanitize(parsed)
  if (!clean || !clean.items.length) {
    return json(
      {
        error: 'no_items',
        message:
          "Aucun plat détecté sur cette image : reprenez une photo plus nette du menu (bonne lumière, menu entier dans le cadre)."
      },
      422
    )
  }
  return json({ ok: true, categories: clean.categories, items: clean.items }, 200)
}
