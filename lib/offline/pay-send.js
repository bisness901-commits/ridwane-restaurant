/**
 * Envoi des paiements hors-ligne du POS (Eod, 05/12 : « tout hors-ligne »,
 * phase 1 — les paiements).
 *
 * Le POS écrit d'abord le paiement dans la file IndexedDB
 * (lib/offline/outbox-generic.js, kind 'payment'), puis tente l'envoi
 * immédiat ; en cas d'échec, la file réessaie seule (30 s + retour du
 * réseau). Chaque opération porte un client_ref unique : le serveur
 * déduplique (SQL 35, table offline_payment_idempotency) — un renvoi
 * après une réponse perdue n'encaisse jamais deux fois.
 *
 * Ce module est volontairement sans React (importable en Node pour les
 * tests) : il ne fait que l'appel RPC et le marquage des conflits.
 * PosProvider s'occupe de la file, de l'UI, de l'overlay et du tiroir.
 */

import { OP_CODE } from '../config'
import { updateGeneric, listGeneric, dependencyRefsOf } from './outbox-generic'

// Délai max de l'envoi immédiat : au-delà, on considère le paiement
// « en file » (la réponse a peut-être été perdue ; le renvoi dédupliquera).
export const OFFLINE_SEND_TIMEOUT_MS = 10_000

// Erreur de validation côté serveur : réessayer ne servira à rien — la
// file retire l'entrée (comme flushGeneric le fait sur 400).
// Le « Produit déjà payé » n'en fait PAS partie : c'est un CONFLIT
// (l'article a été payé ailleurs entre-temps) — l'entrée reste en file,
// marquée en conflit, jamais repayée, jamais supprimée (voir plus bas).
const VALIDATION_RE = /montant invalide|moyen de paiement inconnu|produit inconnu|quantité invalide|le total des moyens|commande inconnue ou annulée|aucun produit sélectionné|aucun moyen de paiement/i
// Conflit : l'article a été payé ailleurs (un autre appareil, la caisse,
// Lia…) entre la mise en file et le renvoi. On ne doit JAMAIS repayer :
// l'entrée est marquée { conflict: true } et gardée telle quelle —
// l'utilisateur l'abandonne depuis « Paiements en attente » après
// vérification, et la file ne rappelle plus la RPC tant que le flag est là.
const CONFLICT_RE = /produit déjà payé/i
// Session morte : inutile de réessayer tant qu'on ne s'est pas
// reconnecté — mais on GARDE l'entrée en file (elle partira après
// reconnexion).
const SESSION_RE = /jwt|expired|invalid token|unauthori[sz]ed|session expirée|PGRST301|\b401\b/i

const isValidationError = msg => VALIDATION_RE.test(String(msg || ''))
const isConflictError = msg => CONFLICT_RE.test(String(msg || ''))
const isSessionError = msg => SESSION_RE.test(String(msg || ''))

const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Délai dépassé')), ms))
  ])

const isLocalId = id => typeof id === 'string' && id.startsWith('local-')

// Délai avant de déclarer un paiement local orphelin (commande jamais
// synchronisée : refusée, abandonnée) en CONFLIT abandonable plutôt
// que waiting éternel. Protège les courses de synchro (commande en
// cours d'envoi dans un autre onglet, réécriture des dépendants).
export const PAYMENT_ORPHAN_AFTER_MS = 60_000

/** Fenêtre du jour de service [début, fin) d'un instant, comme le SQL :
 *  Matin 2h-16h, Soir 16h-2h (Nouakchott = UTC). */
export function serviceWindowOf(ts) {
  const d = new Date(ts)
  const hour = d.getUTCHours()
  const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  if (hour >= 16 || hour < 2) {
    const start = dayStart + 16 * 3600_000 - (hour < 2 ? 24 * 3600_000 : 0)
    return { start, end: start + 10 * 3600_000, period: 'soir' }
  }
  const start = dayStart + 2 * 3600_000
  return { start, end: start + 14 * 3600_000, period: 'matin' }
}

/** Répartit les articles payés sur les lignes serveur de CETTE
 *  commande (même plat, même note, unités non payées d'abord).
 *  @returns {{items:Array}|{waiting:true}|{conflict:string}} */
function allocateItems(order, p) {
  const noteOf = i => String(i?.note || '').trim()
  const pool = (order.items || []).map(i => ({
    id: i.id,
    menu_item_id: i.menu_item_id,
    note: noteOf(i),
    left: Math.max(0, Number(i.qty || 0) - Number(i.paid_qty || 0))
  }))
  const items = []
  for (const it of p.items || []) {
    let need = Number(it.qty || 0)
    if (!need) continue
    if (!isLocalId(it.id)) {
      const line = pool.find(x => x.id === it.id)
      if (!line || line.left < need) {
        return { conflict: 'Produit déjà payé (quantité dépassée)' }
      }
      line.left -= need
      items.push({ item_id: line.id, qty: need, takeaway: !!it.takeaway })
      continue
    }
    if (!it.menu_item_id) return { waiting: true }
    for (const line of pool) {
      if (!need) break
      if (line.menu_item_id !== it.menu_item_id || line.note !== noteOf(it) || line.left <= 0) continue
      const take = Math.min(need, line.left)
      line.left -= take
      need -= take
      items.push({ item_id: line.id, qty: take, takeaway: !!it.takeaway })
    }
    if (need > 0) return { conflict: 'Produit déjà payé (quantité dépassée)' }
  }
  if (!items.length) return { waiting: true }
  return { items }
}

const orderOutcome = (order, p) => {
  if (order.closed_at || order.status === 'annule') {
    return { conflict: 'Commande déjà fermée ou annulée : paiement à vérifier, jamais repayé sur une autre commande' }
  }
  const alloc = allocateItems(order, p)
  if (alloc.waiting || alloc.conflict) return alloc
  return { orderId: order.id, items: alloc.items }
}

async function fetchOrder(sb, col, val) {
  const res = await sb.from('v_orders_full').select('*').eq(col, val).limit(1)
  if (res?.error) return { error: res.error }
  return { order: (res?.data || [])[0] || null }
}

/**
 * Paiement d'une commande née hors-ligne (Eod, 20/12) — RÈGLE D'OR :
 * on ne paie QUE la commande exacte, identifiée par son id serveur
 * connu (resolvedOrderId, réécrit dans la file quand la commande se
 * synchronise — outbox-generic) ou par son client_ref exact.
 *
 * Commande locale FUSIONNÉE (20/12 b) : si la commande locale a
 * fusionné dans la commande ouverte de la table, orders.client_ref
 * porte le ref de la commande créée, pas le sien — la lecture par
 * client_ref ne trouve rien et le paiement restait waiting pour
 * toujours. On résout alors par staff_resolve_offline_order
 * (offline_idempotency : correspondance exacte client_ref -> commande,
 * fusion comprise). Si ce RPC n'est pas encore déployé, repli borné
 * table + jour de service : candidat unique, ouvert, ouvert dans la
 * même période que le paiement, avec assez d'unités non payées des
 * plats exacts — et seulement quand la commande locale n'est plus en
 * file (elle a donc été synchronisée ou refusée) et après un délai de
 * grâce. Sinon (commande refusée/abandonnée, aucun candidat, plusieurs
 * candidats) : CONFLIT visible et abandonable, jamais waiting éternel,
 * jamais un paiement sur une autre commande au hasard.
 * @returns {{orderId:string, items:Array}|{waiting:true}|{conflict:string}}
 */
async function resolveLocalPayment(sb, p, entry) {
  const orderClientRef =
    p.orderClientRef || (isLocalId(p.orderId) ? p.orderId.slice(6) : null)
  const resolvedId =
    (p.resolvedOrderId && !isLocalId(p.resolvedOrderId) && p.resolvedOrderId) ||
    (p.orderId && !isLocalId(p.orderId) && p.orderId) ||
    null
  if (!resolvedId && !orderClientRef) return { waiting: true }
  let found
  try {
    found = await fetchOrder(sb, resolvedId ? 'id' : 'client_ref', resolvedId || orderClientRef)
  } catch {
    return { waiting: true }
  }
  if (found.error) return { waiting: true }
  const order = found.order
  if (order) {
    if (resolvedId && order.id !== resolvedId) return { waiting: true }
    if (!resolvedId && orderClientRef && order.client_ref && order.client_ref !== orderClientRef) {
      return { waiting: true }
    }
    return orderOutcome(order, p)
  }

  // Commande exacte introuvable par id/client_ref : fusionnée, pas
  // encore synchronisée, ou orpheline. Résolution exacte par
  // l'idempotence serveur d'abord.
  let definitiveMissing = false
  let rpcUnavailable = false
  if (orderClientRef && !resolvedId) {
    let rpc = null
    try {
      rpc = await withTimeout(
        sb.rpc('staff_resolve_offline_order', { p_client_ref: orderClientRef }),
        OFFLINE_SEND_TIMEOUT_MS
      )
    } catch {
      return { waiting: true } // réseau/délai : on réessaiera
    }
    if (rpc?.error) {
      const msg = String(rpc.error.message || '')
      const code = String(rpc.error.code || '')
      if (code === 'PGRST202' || code === '42883' ||
          /staff_resolve_offline_order|could not find.*function|function.*does not exist/i.test(msg)) {
        rpcUnavailable = true // SQL b pas encore appliqué : repli borné
      } else {
        return { waiting: true }
      }
    } else if (typeof rpc?.data === 'string' && rpc.data && !isLocalId(rpc.data)) {
      let merged
      try {
        merged = await fetchOrder(sb, 'id', rpc.data)
      } catch {
        return { waiting: true }
      }
      if (merged.error || !merged.order || merged.order.id !== rpc.data) return { waiting: true }
      return orderOutcome(merged.order, p)
    } else if (rpc && rpc.data === null) {
      definitiveMissing = true // jamais synchronisée (refusée/abandonnée)
    } else {
      rpcUnavailable = true // réponse inattendue : repli borné
    }
  } else if (resolvedId) {
    definitiveMissing = true // id serveur connu mais commande disparue
  }

  // Orphelin ou repli : seulement si la commande locale n'est plus en
  // file (sinon elle peut encore se synchroniser : waiting légitime)
  // et après le délai de grâce.
  const createdAt = Number(entry?.created_at || 0)
  if (!createdAt || Date.now() - createdAt < PAYMENT_ORPHAN_AFTER_MS) return { waiting: true }
  let queuedRefs
  try {
    queuedRefs = new Set((await listGeneric()).map(e => e.client_ref))
  } catch {
    return { waiting: true } // file illisible : on ne devine pas
  }
  const deps = entry ? dependencyRefsOf(entry) : []
  if (deps.some(ref => queuedRefs.has(ref))) return { waiting: true }

  if (definitiveMissing) {
    return { conflict: 'Commande locale introuvable (jamais synchronisée ou supprimée) : paiement à vérifier puis abandonner, jamais repayé sur une autre commande' }
  }
  if (!rpcUnavailable) return { waiting: true }

  // Repli table + jour de service (RPC de résolution absent).
  if (!p.tableCode) {
    return { conflict: 'Commande locale introuvable : paiement à vérifier puis abandonner' }
  }
  let rows
  try {
    const res = await sb.from('v_orders_full').select('*').eq('table_code', p.tableCode).limit(50)
    if (res?.error) return { waiting: true }
    rows = res?.data || []
  } catch {
    return { waiting: true }
  }
  const win = serviceWindowOf(createdAt)
  const candidates = []
  for (const cand of rows) {
    if (cand.closed_at || cand.status === 'annule') continue
    const opened = new Date(cand.opened_at).getTime()
    if (!Number.isFinite(opened) || opened < win.start || opened >= win.end) continue
    const alloc = allocateItems(cand, p)
    if (alloc.items) candidates.push({ order: cand, items: alloc.items })
  }
  if (candidates.length === 1) {
    return { orderId: candidates[0].order.id, items: candidates[0].items }
  }
  return {
    conflict: candidates.length === 0
      ? 'Commande locale introuvable sur sa table pour ce service : paiement à vérifier puis abandonner'
      : 'Plusieurs commandes possibles sur cette table pour ce service : paiement à vérifier puis abandonner, jamais deviné'
  }
}

/**
 * Envoie UNE opération de paiement de la file vers la base.
 * @param {object} sb - client Supabase (supabaseBrowser())
 * @param {object} entry - entrée de file { client_ref, kind:'payment', payload, tries, conflict? }
 *   payload = { orderId, orderClientRef?, resolvedOrderId?,
 *               dependencyClientRefs?, tableCode?, tableLabel?, byName?,
 *               items:[{ id, qty, takeaway?, name?, price? }],
 *               payments:[{ method (code ou libellé FR), amount, phone? }] }
 * @returns {{ok:boolean, status:number, paid?:number, left?:number,
 *            sessionError?:boolean, conflict?:boolean, conflictDetail?:string,
 *            error?:string}}
 *   status 200 = envoyé (ou déjà appliqué : déduplication), 400 = refusé
 *   par la validation (à retirer), 401 = session expirée (à garder),
 *   500 = réseau / serveur / conflit (à garder ; un conflit ne rappelle
 *   plus la RPC tant que le flag est là).
 */
export async function sendPaymentOp(sb, entry) {
  // Conflit déjà constaté : on ne rappelle PAS la RPC — l'article a été
  // payé ailleurs, repayer doublerait l'encaissement. L'entrée reste en
  // file (visible, badge Conflit) jusqu'à ce que l'utilisateur
  // l'abandonne. flushGeneric la gardera (500 → markFailed, jamais
  // supprimée) ; le bouton « Renvoyer maintenant » repassera ici et
  // court-circuitera de la même façon.
  if (entry?.conflict) {
    return { ok: false, status: 500, conflict: true, conflictDetail: entry.conflictDetail || 'Produit déjà payé' }
  }
  const p = entry?.payload || {}
  let orderId = p.orderId
  let items = (p.items || []).map(i => ({ item_id: i.id, qty: i.qty, takeaway: !!i.takeaway }))
  // Commande née hors-ligne (ou articles ajoutés hors-ligne) : ids
  // locaux à traduire en lignes serveur, dans la commande EXACTE
  // seulement (resolvedOrderId / client_ref — voir resolveLocalPayment).
  const hasLocalItems = (p.items || []).some(i => isLocalId(i.id))
  if (p.orderClientRef || p.resolvedOrderId || isLocalId(p.orderId) || hasLocalItems) {
    let resolved = null
    try {
      resolved = await resolveLocalPayment(sb, p, entry)
    } catch {
      resolved = null
    }
    if (!resolved || resolved.waiting) {
      // Commande pas encore synchronisée / identité inconnue : le
      // paiement reste en file, jamais envoyé vers une autre commande.
      return { ok: false, status: 500, waiting: true, error: 'Commande pas encore synchronisée' }
    }
    if (resolved.conflict) {
      try {
        await updateGeneric(entry.client_ref, { conflict: true, conflictDetail: resolved.conflict })
      } catch { /* l'entrée reste en file de toute façon (500) */ }
      return { ok: false, status: 500, conflict: true, conflictDetail: resolved.conflict, error: resolved.conflict }
    }
    orderId = resolved.orderId
    items = resolved.items
  }
  if (!orderId || isLocalId(orderId)) {
    return { ok: false, status: 500, waiting: true, error: 'Commande pas encore synchronisée' }
  }
  const payments = (p.payments || []).map(pay => ({
    method: OP_CODE[pay.method] || pay.method,
    amount: Number(pay.amount),
    phone: pay.phone || null
  }))
  try {
    const res = await withTimeout(
      sb.rpc('staff_pay_items', {
        p_order: orderId,
        p_items: items,
        p_payments: payments,
        p_client_ref: entry.client_ref
      }),
      OFFLINE_SEND_TIMEOUT_MS
    )
    if (res.error) {
      const msg = res.error.message || ''
      if (isSessionError(msg)) return { ok: false, status: 401, sessionError: true, error: msg }
      if (isConflictError(msg)) {
        // Marquer le conflit sur l'entrée AVANT de répondre : le renvoi
        // suivant court-circuitera (voir en tête de fonction).
        try {
          await updateGeneric(entry.client_ref, { conflict: true, conflictDetail: msg })
        } catch { /* l'entrée reste en file de toute façon (500) */ }
        return { ok: false, status: 500, conflict: true, conflictDetail: msg, error: msg }
      }
      if (isValidationError(msg)) return { ok: false, status: 400, error: msg }
      return { ok: false, status: 500, error: msg }
    }
    return { ok: true, status: 200, paid: res.data?.paid, left: res.data?.left }
  } catch (e) {
    const msg = e?.message || ''
    if (msg === 'Délai dépassé') return { ok: false, status: 500, error: msg }
    if (isSessionError(msg)) return { ok: false, status: 401, sessionError: true, error: msg }
    return { ok: false, status: 500, error: msg }
  }
}
