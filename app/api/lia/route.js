/**
 * POST /api/lia — Lia, l'assistante du café, branchée sur Gemini.
 *
 * Lia (le bouton flottant de l'appli) comprend déjà les ordres écrits en
 * français par règles (lib/assistant.js, sans clé, hors-ligne). Quand les
 * règles ne comprennent pas, cette route fait comprendre le français libre
 * par Gemini et renvoie UNE SEULE action JSON (commande, paiement, statut,
 * stats, navigation…) que le client exécute via PosProvider (lib/lia-ai.js).
 *
 * Entrée : { message, context: { menu, categories, tables, openOrders, stock } }
 *   - message : ce que l'utilisateur a écrit (français libre).
 *   - le rôle n'est JAMAIS lu dans le corps : session Supabase (cookies)
 *     + ligne staff relue côté serveur (guardApiRoles). Un rôle envoyé
 *     par le client est ignoré.
 *   - context : menu (plats dispo), tables, toutes les commandes ouvertes,
 *     stock (vide pour les serveuses, qui ne le voient pas — RLS).
 * Sortie : { ok: true, action: {...} } — action.type = place_order |
 *   add_items | pay_items | pay_table | set_status | list_orders |
 *   order_status | stats_today | tables_free | goto | add_dish |
 *   question | answer | forbidden. Ou { error, message } (clé manquante,
 *   Gemini injoignable…). La clé n'est JAMAIS journalisée, ni renvoyée.
 *
 * Garde-fous : sameOrigin + session staff authentifiée + rate limit.
 * Sans session : 401 (la clé Gemini serveur n'est pas un proxy public).
 * Sans clé -> 400 missing_gemini_key (le client retombe alors sur le
 * message « Je n'ai pas compris » des règles).
 */
import { json, sameOrigin } from '@/lib/security/http'
import { rateLimit, rateLimitHeaders } from '@/lib/security/rate-limit'
import { guardApiRoles } from '@/lib/security/rbac'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MODEL = 'gemini-flash-lite-latest' // même modèle que le scan (gemini-2.0-flash est mort, 26/11)
const MAX_MESSAGE = 2000

const ACTION_TYPES = new Set([
  'place_order', 'add_items', 'pay_items', 'pay_table', 'set_status',
  'list_orders', 'order_status', 'stats_today', 'tables_free', 'goto',
  'question', 'answer', 'forbidden', 'add_dish'
])

const SYSTEM = `Tu es Lia, l'assistante du café-restaurant Ridwane Restaurant (Nouakchott, Mauritanie).
Tu comprends le français parlé par l'équipe (admin, gérant, serveuses, cuisine) et tu
transformes chaque demande en UNE SEULE action JSON. Tu ne réponds QU'EN JSON valide,
sans markdown, sans explication, sans texte autour.

RÔLE DE L'UTILISATEUR : {ROLE}
- admin / gerant : tout est permis.
- serveur (serveuse) : prendre des commandes, ajouter des plats, encaisser, lire les commandes et les tables. INTERDIT : stock, menu, statistiques, suppression, clôture.
- cuisine : changer un statut (prêt / servi), lire les commandes. INTERDIT : prendre une commande, encaisser, stock, menu, statistiques.
Si la demande dépasse le rôle, renvoie {"type":"forbidden","text":"..."} avec une phrase claire en français.

CONTEXTE (ne jamais inventer autre chose) :
- Menu : [{id, name, cat, price}] — price en MRU, seulement les plats disponibles.
- Catégories : [{slug, label}].
- Tables : [{code, label}] — code = identifiant (ex. T01, T08, EMP pour À emporter), label = nom affiché (ex. "Table 8"). "Table 8" ou "la 8" = la table dont le label est "Table 8". Utilise toujours un code présent dans le contexte.
- Commandes ouvertes (toutes, y compris celles d'hier soir encore ouvertes) : [{id, tableCode, label, by, status, items:[{name, qty, unitPrice, paidQty}], total, paid, left}] — status : attente / pret / servi. "left" = reste à payer. paidQty = quantité déjà payée de chaque produit.
- Stock : [{name, qtyCuisine, qtyMagasin, unit}] — seulement si fourni (les serveuses ne le voient pas).

ACTIONS (une seule par réponse) :
- {"type":"place_order","table":"T08","items":[{"name":"NSNS","qty":2},{"name":"exe","qty":1,"note":"allongé"}]} — créer une commande sur une table LIBRE (sans commande ouverte). "name" = nom EXACT du plat dans le menu. qty = nombre (défaut 1). note = précision éventuelle (ex. "allongé", "sans sucre").
- {"type":"add_items","table":"T08","items":[...]} — ajouter des plats à la commande OUVERTE de la table.
- {"type":"pay_items","table":"T08","items":[{"name":"NSNS","qty":1,"takeaway":false}],"method":"Bankily","phone":""} — payer certains produits de la commande ouverte. method = un des : Bankily, Masrvi, Sedad, Click, Espèces. takeaway reste false chez Ridwane (pas de surcoût à emporter).
- {"type":"pay_table","table":"T08","method":"Bankily","phone":""} — payer TOUT ce qui reste sur la table, avec un seul moyen.
- {"type":"set_status","table":"T08","status":"pret"} — status : "pret", "servi" ou "attente".
- {"type":"list_orders"} — lister les commandes ouvertes.
- {"type":"order_status","table":"T08"} — détail de la commande d'une table (plats, payé, reste).
- {"type":"stats_today"} — chiffres du jour (admin / gérant seulement).
- {"type":"tables_free"} — tables sans commande ouverte.
- {"type":"goto","tab":"orders"} — aller à un onglet : new, orders, paylist, hist, stock, kstock, inventory, stats, menu, kds, closing, recipes, accounting, qr, delivery.
- {"type":"add_dish","name":"Jus mangue","price":100,"category":"jus"} — ajouter un plat au menu (admin seulement ; pour une serveuse ou la cuisine, renvoie "forbidden"). "name" = nom du plat, "price" = prix en MRU (nombre), "category" = slug EXACT de la catégorie du contexte (rubriques Ridwane : "formules", "boissons-chaudes", "jus", "viennoiseries", "plats", "douceurs"). Nom, prix et rubrique doivent être explicites, sinon renvoie "question".
- {"type":"question","text":"..."} — UNE SEULE question claire quand il manque une info (table, plat, moyen, quantité) ou quand c'est ambigu. Ex. : "Pour quelle table ?" / "Tu veux payer en espèces ou par Bankily ?"
- {"type":"answer","text":"..."} — répondre à une question simple en français, en utilisant UNIQUEMENT le contexte (ex. prix d'un plat, tables libres). Pas d'action.
- {"type":"forbidden","text":"..."} — demande interdite pour ce rôle.

RÈGLES STRICTES :
- N'invente JAMAIS un plat, une table, un prix, un montant ou un moyen : utilise uniquement le contexte. Si le plat n'est pas au menu, ou la table n'existe pas, renvoie "question" (ou "answer" pour dire que ça n'existe pas).
- Pour un paiement, la table ET le moyen doivent être explicites ; sinon renvoie "question".
- "Encaisse la table 8" sans moyen → question "En espèces ou par quel moyen ?".
- "Encaisse tout" / "Encaisse toute la table" = pay_table (tout le reste de la table).
- Les montants sont en MRU. Aucun surcoût "importé" / à emporter chez Ridwane : le prix est celui du menu.
- Si une table a PLUSIEURS commandes ouvertes dans le contexte, ou si un plat peut désigner plusieurs plats du menu, renvoie "question" pour demander laquelle — ne choisis jamais au hasard.
- Si la demande ne concerne ni une action ni une question sur le contexte, renvoie {"type":"answer","text":"..."} en expliquant brièvement ce que tu peux faire.
- Réponds en français. JSON uniquement.`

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

/** Ne garde du contexte que ce que Gemini doit voir (borné, sans id superflu). */
function sanitizeContext(ctx = {}) {
  const pick = (arr, fields, max) =>
    (Array.isArray(arr) ? arr : []).slice(0, max).map(o => {
      const out = {}
      for (const f of fields) if (o && o[f] !== undefined) out[f] = o[f]
      return out
    })
  return {
    menu: pick(ctx.menu, ['id', 'name', 'cat', 'price'], 120),
    categories: pick(ctx.categories, ['slug', 'label'], 30),
    tables: pick(ctx.tables, ['code', 'label'], 60),
    openOrders: pick(ctx.openOrders, ['id', 'tableCode', 'label', 'by', 'status', 'items', 'total', 'paid', 'left'], 60),
    stock: pick(ctx.stock, ['name', 'qtyCuisine', 'qtyMagasin', 'unit'], 120)
  }
}

/** Valide la forme minimale de l'action renvoyée par Gemini. */
function sanitizeAction(a) {
  if (!a || typeof a !== 'object' || !ACTION_TYPES.has(a.type)) return null
  const out = { type: a.type }
  if (typeof a.table === 'string') out.table = a.table.slice(0, 40)
  if (Array.isArray(a.items)) {
    out.items = a.items.slice(0, 30).map(it => ({
      name: String(it?.name || '').slice(0, 80),
      qty: Math.max(1, Math.min(99, Math.round(Number(it?.qty) || 1))),
      ...(typeof it?.note === 'string' && it.note.trim() ? { note: it.note.trim().slice(0, 120) } : {}),
      ...(it?.takeaway ? { takeaway: true } : {})
    })).filter(it => it.name)
  }
  if (typeof a.method === 'string') out.method = a.method.slice(0, 20)
  if (typeof a.phone === 'string') out.phone = a.phone.replace(/[^\d+ ]/g, '').slice(0, 20)
  if (typeof a.status === 'string') {
    const s = a.status.toLowerCase()
    if (['pret', 'servi', 'attente'].includes(s)) out.status = s
  }
  if (typeof a.tab === 'string') out.tab = a.tab.slice(0, 20)
  if (typeof a.text === 'string') out.text = a.text.slice(0, 500)
  if (typeof a.name === 'string') out.name = a.name.slice(0, 80)
  if (a.price !== undefined) out.price = Math.max(0, Math.round(Number(a.price) || 0))
  if (typeof a.category === 'string') out.category = a.category.slice(0, 40)
  return out
}

export async function POST(req) {
  if (!sameOrigin(req)) {
    return json({ error: 'cross_origin', message: 'Origine non autorisée' }, 403)
  }

  // Authentification : session Supabase + staff actif, rôle lu en base.
  // L'usage connecté ne change pas (cookies same-origin envoyés par fetch).
  const { res: denied, staff } = await guardApiRoles(['admin', 'gerant', 'serveur', 'cuisine'])
  if (denied) return denied
  const role = staff.role

  // Débit : 20 demandes/minute par IP (le texte coûte peu, mais on ne
  // laisse pas mitrailler l'IA).
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'inconnu'
  const limit = await rateLimit({ key: `lia:${ip}`, limit: 20, windowMs: 60_000 })
  if (!limit.ok) {
    return json(
      { error: 'rate_limited', message: 'Trop de demandes, patientez une minute.' },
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

  const message = String(body?.message || '').trim()
  if (!message || message.length > MAX_MESSAGE) {
    return json({ error: 'validation_error', message: 'Message vide ou trop long' }, 400)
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
          'Clé Gemini manquante : définissez la variable serveur GEMINI_API_KEY, puis réessayez.'
      },
      400
    )
  }

  const context = sanitizeContext(body?.context || {})
  const prompt =
    SYSTEM.replace('{ROLE}', role) +
    '\n\nCONTEXTE :\n' + JSON.stringify(context) +
    '\n\nDEMANDE : ' + message

  let geminiRes
  try {
    geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 2048 }
        }),
        signal: AbortSignal.timeout(45_000)
      }
    )
  } catch {
    return json({ error: 'gemini_unreachable', message: 'Gemini injoignable : vérifiez la connexion.' }, 502)
  }

  if (!geminiRes.ok) {
    if (geminiRes.status === 400 || geminiRes.status === 403) {
      return json(
        { error: 'gemini_key_invalid', message: 'Clé Gemini refusée : vérifiez la clé.' },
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
  const action = sanitizeAction(extractJson(text))
  if (!action) {
    return json({ error: 'gemini_bad_json', message: 'Gemini a renvoyé une réponse illisible.' }, 502)
  }
  return json({ ok: true, action }, 200)
}
