/**
 * POST /api/orders — création d'une commande client (Pilier 4).
 *
 * Deux circuits, mêmes barrières (origine, débit, validation Zod, prix relus
 * en base, idempotence par client_ref) :
 *
 *   A. Classique (salle / QR) : { table | qr_token, items, note, client_ref }
 *      -> RPC `client_place_order_secure` (inchangée).
 *
 *   B. En ligne : { channel: 'online', type: 'livraison'|'emporter',
 *      quarter, address, phone, items, note, client_ref }
 *      -> RPC `client_place_online_order_secure` (supabase/13_pilier34.sql).
 *      Si la RPC n'existe pas encore (13_pilier34.sql non installé), repli :
 *      insertion directe orders/order_items via service_role (prix relus en
 *      base, frais lus dans settings) ; sans service_role non plus, 503 clair.
 *
 * Activation v2 : la commande en ligne est activée par défaut, sauf
 * NEXT_PUBLIC_CLIENT_ORDERING=0 explicite. (L'interface publique, elle,
 * reste pilotée par CLIENT_ORDERING dans lib/config.js — voir snippet
 * d'intégration du coordinateur.)
 *
 * Les erreurs métier de la base sont renvoyées en 400 avec un message court ;
 * toute autre erreur devient un 500 générique (jamais de stack trace).
 */
import { supabaseAnon } from '@/lib/supabase/anon'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { normalizePhone } from '@/lib/delivery'
import { orderSchema, zodError } from '@/lib/security/schemas'
import { rateLimit, rateLimitHeaders } from '@/lib/security/rate-limit'
import { clientIp, json, sameOrigin } from '@/lib/security/http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// V2 : commande en ligne activée par défaut (désactivation explicite avec =0).
const CLIENT_ORDERING_V2 = true // QR client unique activé (Eod, 19/12)

function isMissingFunction(error) {
  const msg = String(error?.message || '') + ' ' + String(error?.code || '')
  return /42883|PGRST202|does not exist|could not find the function/i.test(msg)
}

export async function POST(req) {
  // Commandes clients désactivées : seule l'équipe prend les commandes.
  if (!CLIENT_ORDERING_V2) {
    return json({ error: 'disabled', message: 'Les commandes se font auprès de notre équipe.' }, 403)
  }

  // --- 1. anti-CSRF -------------------------------------------------------
  if (!sameOrigin(req)) {
    return json({ error: 'cross_origin', message: 'Origine non autorisée' }, 403)
  }

  // --- 2. débit par IP ----------------------------------------------------
  const ip = clientIp(req)
  const ipLimit = await rateLimit({ key: `order:ip:${ip}`, limit: 20, windowMs: 60_000 })
  if (!ipLimit.ok) {
    return json(
      { error: 'rate_limited', message: 'Trop de commandes, patientez une minute.' },
      429,
      { ...rateLimitHeaders(ipLimit), 'retry-after': String(ipLimit.retryAfter) }
    )
  }

  // --- 3. validation stricte ---------------------------------------------
  let body
  try {
    body = await req.json()
  } catch {
    return json({ error: 'validation_error', message: 'JSON invalide' }, 400)
  }
  const parsed = orderSchema.safeParse(body)
  if (!parsed.success) return json(zodError(parsed.error), 400)
  const data = parsed.data

  // --- 4. débit par table / par téléphone ---------------------------------
  const throttleKey =
    data.channel === 'online'
      ? `order:online:${normalizePhone(data.phone) || data.type}`
      : `order:table:${data.table || data.qr_token?.slice(0, 12) || 'inconnu'}`
  const throttleLimit = await rateLimit({ key: throttleKey, limit: 10, windowMs: 60_000 })
  if (!throttleLimit.ok) {
    return json(
      { error: 'rate_limited', message: 'Trop de commandes, patientez un instant.' },
      429,
      { ...rateLimitHeaders(throttleLimit), 'retry-after': String(throttleLimit.retryAfter) }
    )
  }

  // --- 5. base de données -------------------------------------------------
  const sb = supabaseAnon()
  if (!sb) return json({ error: 'not_configured', message: 'Supabase non configuré' }, 503)

  if (data.channel === 'online') return placeOnlineOrder(sb, data)

  const { data: result, error } = await sb.rpc('client_place_order_secure', {
    p_code: data.table || null,
    p_token: data.qr_token || null,
    p_items: data.items.map(i => ({ menu_item_id: i.menu_item_id, qty: i.qty, note: i.note || null })),
    p_note: data.note || null,
    p_client_ref: data.client_ref
  })

  if (error) {
    return json({ error: 'order_refused', message: String(error.message || 'Commande refusée') }, 400)
  }

  // Total SERVEUR de cette commande (confirmation client) : celui de la RPC
  // si elle le renvoie, sinon recalculé ici aux prix relus en base — jamais
  // le total calculé par le téléphone.
  let total = result?.total ?? result?.subtotal ?? result?.order?.total ?? result?.order?.subtotal ?? null
  if (total == null) {
    const ids = [...new Set(data.items.map(i => i.menu_item_id))]
    const { data: menu } = await sb.from('menu_items').select('id,price').in('id', ids)
    if (menu?.length) {
      const byId = new Map(menu.map(m => [m.id, Number(m.price || 0)]))
      if (data.items.every(i => byId.has(i.menu_item_id))) {
        total = data.items.reduce((a, i) => a + byId.get(i.menu_item_id) * i.qty, 0)
      }
    }
  }
  return json(
    {
      ok: true,
      order_id: result?.order_id || result?.order?.id || null,
      order: result?.order || null,
      subtotal: total == null ? null : Number(total),
      total: total == null ? null : Number(total),
      duplicate: Boolean(result?.duplicate)
    },
    200
  )
}

/** Circuit B : commande en ligne (livraison / à emporter). */
async function placeOnlineOrder(sb, data) {
  const phone = data.phone ? normalizePhone(data.phone) : null
  const items = data.items.map(i => ({ menu_item_id: i.menu_item_id, qty: i.qty, note: i.note || null }))

  // Voie normale : la RPC sécurisée (13_pilier34.sql).
  const { data: result, error } = await sb.rpc('client_place_online_order_secure', {
    p_items: items,
    p_delivery_type: data.type,
    p_quarter: data.quarter || null,
    p_address: data.address || null,
    p_phone: phone,
    p_table_code: null,
    p_note: data.note || null,
    p_client_ref: data.client_ref
  })
  if (!error) {
    return json(
      {
        ok: true,
        order_id: result?.order_id || null,
        subtotal: Number(result?.subtotal || 0),
        delivery_fee: Number(result?.delivery_fee || 0),
        total: Number(result?.total || 0),
        duplicate: Boolean(result?.duplicate)
      },
      200
    )
  }
  if (!isMissingFunction(error)) {
    // Erreur métier de la RPC (produit indisponible, téléphone invalide…) : on la transmet.
    return json({ error: 'order_refused', message: String(error.message || 'Commande refusée') }, 400)
  }

  // Repli : 13_pilier34.sql non installé -> insertion directe (service_role uniquement).
  return placeOnlineOrderDirect(data, items, phone)
}

/**
 * Repli sans RPC : insertion directe via service_role, avec relecture des
 * prix en base (jamais ceux du navigateur) et frais lus dans settings.
 * Nécessite SUPABASE_SERVICE_ROLE_KEY côté serveur.
 */
async function placeOnlineOrderDirect(data, items, phone) {
  const admin = supabaseAdmin()
  if (!admin) {
    return json(
      {
        error: 'online_not_installed',
        message:
          'Commande en ligne non installée : appliquez supabase/13_pilier34.sql dans Supabase (ou définissez SUPABASE_SERVICE_ROLE_KEY).'
      },
      503
    )
  }

  // Idempotence : un renvoi hors-ligne ne crée pas de doublon.
  const { data: existing } = await admin
    .from('orders')
    .select('id, subtotal, delivery_fee')
    .eq('client_ref', data.client_ref)
    .maybeSingle()
  if (existing) {
    return json({
      ok: true,
      order_id: existing.id,
      subtotal: Number(existing.subtotal || 0),
      delivery_fee: Number(existing.delivery_fee || 0),
      total: Number(existing.subtotal || 0) + Number(existing.delivery_fee || 0),
      duplicate: true
    })
  }

  // Prix relus en base (le client ne fixe jamais un prix).
  const ids = [...new Set(items.map(i => i.menu_item_id))]
  const { data: menu, error: menuError } = await admin
    .from('menu_items')
    .select('id, name, price, is_available')
    .in('id', ids)
  if (menuError || !menu) return json({ error: 'order_refused', message: 'Menu indisponible' }, 400)
  const byId = new Map(menu.map(m => [m.id, m]))
  let subtotal = 0
  for (const it of items) {
    const m = byId.get(it.menu_item_id)
    if (!m) return json({ error: 'order_refused', message: 'Produit introuvable' }, 400)
    if (!m.is_available) return json({ error: 'order_refused', message: 'Produit indisponible : ' + m.name }, 400)
    subtotal += Number(m.price) * it.qty
  }

  // Frais de livraison : réglages du restaurant, jamais le navigateur.
  let fee = 0
  if (data.type === 'livraison') {
    const { data: settings } = await admin.from('settings').select('delivery_fee_mru').eq('id', 1).maybeSingle()
    fee = Number(settings?.delivery_fee_mru || 0)
  }

  const { data: order, error: orderError } = await admin
    .from('orders')
    .insert({
      table_id: null,
      status: 'attente',
      channel: 'online',
      note: data.note || null,
      client_ref: data.client_ref,
      delivery_type: data.type,
      delivery_quarter: data.quarter || null,
      delivery_address: data.address || null,
      customer_phone: phone,
      delivery_fee: fee
    })
    .select('id')
    .single()
  if (orderError || !order) {
    return json({ error: 'order_refused', message: String(orderError?.message || 'Commande refusée') }, 400)
  }

  const lines = items.map(it => {
    const m = byId.get(it.menu_item_id)
    return { order_id: order.id, menu_item_id: m.id, name_snapshot: m.name, unit_price: m.price, qty: it.qty, note: it.note || null }
  })
  const { error: linesError } = await admin.from('order_items').insert(lines)
  if (linesError) {
    await admin.from('orders').delete().eq('id', order.id)
    return json({ error: 'order_refused', message: String(linesError.message || 'Commande refusée') }, 400)
  }

  return json({ ok: true, order_id: order.id, subtotal, delivery_fee: fee, total: subtotal + fee, duplicate: false }, 200)
}
