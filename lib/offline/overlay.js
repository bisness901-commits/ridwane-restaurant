/**
 * Overlay des paiements en attente sur les commandes affichées (Eod,
 * 05/12 : « tout hors-ligne », phase 1 — les paiements).
 *
 * Tant qu'un paiement est en file (pas encore synchronisé), la base ne
 * le connaît pas : sans overlay, l'article apparaîtrait impayé et le
 * Reste serait faux — la serveuse pourrait l'encaisser une deuxième
 * fois. L'overlay applique les paiements en file sur la commande telle
 * qu'elle est affichée (paidQty, paidMethods, takeawayFlags, pays),
 * avec exactement les mêmes règles que le SQL 19 :
 *   - paidQty += qty par article ;
 *   - chaque unité payée prend le moyen du premier paiement qui couvre
 *     encore son prix effectif (60 MRU l'unité importée, prix sur place
 *     sinon), dans l'ordre des moyens choisis ;
 *   - pays += une ligne par moyen { amt, op (libellé FR), t, by } ;
 *   - order.paid += total des moyens (le champ lu par l'historique,
 *     Lia, le plan 3D : subtotal - paid doit donner le vrai reste).
 *
 * Règle d'or : l'overlay ne lit QUE la file. Une fois l'entrée envoyée,
 * elle disparaît de la file — et la base, elle, connaît alors le
 * paiement : pas de double comptage. Les entrées en conflit ne sont
 * PAS appliquées : leur paiement n'a pas eu lieu (l'article a été payé
 * ailleurs — la base le montrera au prochain rechargement), les
 * compter doublerait paidQty.
 *
 * Fonctions pures, sans React, importables en Node pour les tests : elles
 * ne mutent jamais la commande reçue (elles renvoient une copie).
 */

import { OP_CODE, OP_LABEL, TAKEAWAY_ENABLED, TAKEAWAY_PRICE, effUnitPrice } from '../config'

/**
 * Applique UN paiement en file sur une commande.
 * @param {object} order - commande mappée (lib/orders.js mapOrder) :
 *   { id, items:[{ id, price, qty, paidQty, paidMethods, takeawayFlags, note }],
 *     pays:[{ amt, op, ph, by, t }] }
 * @param {object} entry - entrée de file kind 'payment' :
 *   { client_ref, created_at, conflict?, payload: { orderId,
 *     items:[{ id, menu_item_id?, note?, qty, takeaway?, name?, price? }],
 *     payments:[{ method (code ou libellé FR), amount, phone? }],
 *     byName? } }
 * @returns une NOUVELLE commande (l'originale n'est pas modifiée).
 *   Si l'entrée ne concerne pas cette commande ou est en conflit, la
 *   commande est renvoyée telle quelle (copie).
 */
export function applyPaymentOverlay(order, entry) {
  if (!order || entry?.kind !== 'payment' || entry?.conflict) return order
  const p = entry.payload || {}
  // Même commande exacte, sous ses identités successives : id local
  // avant synchro, id serveur résolu après (resolvedOrderId réécrit
  // dans la file), client_ref de la commande locale affichée.
  const sameOrder =
    p.orderId === order.id ||
    (p.resolvedOrderId && p.resolvedOrderId === order.id) ||
    (p.orderClientRef && order.clientRef && p.orderClientRef === order.clientRef)
  if (!sameOrder) return order
  const items = (order.items || []).map(i => ({
    ...i,
    paidMethods: [...(i.paidMethods || [])],
    takeawayFlags: [...(i.takeawayFlags || [])]
  }))
  // Moyens restants à répartir sur les unités (dans l'ordre des moyens
  // choisis — comme SQL 19). On stocke les CODES ('bankily', 'especes'…),
  // comme la base (paid_methods) : l'overlay doit avoir exactement la
  // même forme que les données serveur qu'il remplace temporairement.
  // Seul pays[].op porte le libellé FR (comme mapOrder).
  const remaining = (p.payments || []).map(pay => ({
    method: OP_CODE[pay.method] || pay.method,
    left: Number(pay.amount) || 0
  }))
  // Doublons d'une même ligne dans le paiement : cumulés avant
  // application (comme staff_pay_items côté SQL), et jamais plus
  // d'unités payées que la quantité de la ligne.
  const wanted = new Map()
  for (const it of p.items || []) {
    const key = String(it.id) + '|' + (!!it.takeaway)
    const prev = wanted.get(key)
    if (prev) prev.qty += Number(it.qty || 0)
    else wanted.set(key, { ...it, qty: Number(it.qty || 0) })
  }
  const noteOf = i => String(i?.note || '').trim()
  for (const it of wanted.values()) {
    const isTw = !!it.takeaway
    // Ligne exacte d'abord. Repli (20/12 c) : paiement pris sur une
    // commande/ajout local (ids local-…) puis commande synchronisée —
    // les lignes affichées portent des ids serveur, l'id local ne
    // matche plus rien et l'article réapparaissait impayé (double
    // encaissement). On répartit alors sur les lignes du MÊME plat et
    // de la MÊME note de CETTE commande (comme allocateItems côté
    // pay-send), plafonné aux unités encore impayées de chaque ligne :
    // jamais plus de paidQty que ce que la base laisse impayé.
    const exact = items.find(x => x.id === it.id)
    const lines = exact
      ? [exact]
      : it.menu_item_id
        ? items.filter(x => x.menu_item_id === it.menu_item_id && noteOf(x) === noteOf(it))
        : []
    let need = Math.max(0, it.qty)
    for (const line of lines) {
      if (!need) break
      const unitPrice = isTw && TAKEAWAY_ENABLED ? TAKEAWAY_PRICE : effUnitPrice(line)
      const qty = Math.min(need, Math.max(0, Number(line.qty || 0) - (line.paidQty || 0)))
      need -= qty
      line.paidQty = (line.paidQty || 0) + qty
      for (let u = 0; u < qty; u++) {
        let m = null
        for (let k = 0; k < remaining.length; k++) {
          if (remaining[k].left >= unitPrice - 0.01) {
            m = remaining[k].method
            remaining[k].left -= unitPrice
            break
          }
        }
        if (m === null) m = remaining[0]?.method || null
        line.paidMethods.push(m)
        line.takeawayFlags.push(isTw)
      }
    }
  }
  const pays = [
    ...(order.pays || []),
    ...(p.payments || []).map(pay => ({
      amt: Number(pay.amount) || 0,
      op: OP_LABEL[OP_CODE[pay.method] || pay.method] || pay.method,
      ph: pay.phone || '',
      by: p.byName || '',
      t: entry.created_at || Date.now()
    }))
  ]
  const paid = (Number(order.paid) || 0) +
    (p.payments || []).reduce((a, pay) => a + (Number(pay.amount) || 0), 0)
  return { ...order, items, pays, paid }
}

/**
 * Applique TOUS les paiements en file qui concernent une commande
 * (les entrées en conflit sont ignorées — voir applyPaymentOverlay).
 * @param {object} order - commande mappée
 * @param {object[]} paymentEntries - entrées de file kind 'payment'
 * @returns une NOUVELLE commande.
 */
export function applyPaymentOverlays(order, paymentEntries) {
  if (!order || !Array.isArray(paymentEntries) || !paymentEntries.length) return order
  // Dédup par client_ref : la même entrée de paiement présente deux
  // fois dans la liste (double lecture de file, état + relecture) ne
  // s'applique qu'une fois — sinon paidQty et le Reste doublent.
  const seenRefs = new Set()
  const seenEntries = new Set()
  let out = order
  for (const entry of paymentEntries) {
    if (!entry || seenEntries.has(entry)) continue
    seenEntries.add(entry)
    if (entry.client_ref) {
      if (seenRefs.has(entry.client_ref)) continue
      seenRefs.add(entry.client_ref)
    }
    out = applyPaymentOverlay(out, entry)
  }
  return out
}
