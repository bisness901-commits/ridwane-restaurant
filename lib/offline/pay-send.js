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
import { updateGeneric } from './outbox-generic'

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
const isLocalId = id => typeof id === 'string' && id.startsWith('local-')

/**
 * Paiement d'une commande née hors-ligne (Eod, 20/12) — RÈGLE D'OR :
 * on ne paie QUE la commande exacte, identifiée par son id serveur
 * connu (resolvedOrderId, réécrit dans la file quand la commande se
 * synchronise — outbox-generic) ou par son client_ref exact. JAMAIS
 * de résolution par table + plat : une autre commande ouverte de la
 * même table avec le même plat (commande suivante, fusion, autre
 * période) ne doit jamais recevoir ce paiement. Si la commande exacte
 * n'est pas (encore) en base, le paiement reste en file (500 waiting) ;
 * si elle est fermée / annulée, ou si les unités sont déjà payées, il
 * passe en conflit visible (jamais repayé, jamais supprimé).
 * Dans la commande exacte, les articles locaux sont répartis sur ses
 * lignes serveur du même plat (même note), unités NON payées d'abord —
 * jamais sur des unités déjà payées.
 * @returns {{orderId:string, items:Array}|{waiting:true}|{conflict:string}}
 */
async function resolveLocalPayment(sb, p) {
  const orderClientRef =
    p.orderClientRef || (isLocalId(p.orderId) ? p.orderId.slice(6) : null)
  const resolvedId =
    (p.resolvedOrderId && !isLocalId(p.resolvedOrderId) && p.resolvedOrderId) ||
    (p.orderId && !isLocalId(p.orderId) && p.orderId) ||
    null
  // Aucune identité connue : on n'invente pas une commande par table/plat.
  if (!resolvedId && !orderClientRef) return { waiting: true }
  let res
  try {
    const q = sb.from('v_orders_full').select('*')
    res = await (resolvedId ? q.eq('id', resolvedId) : q.eq('client_ref', orderClientRef)).limit(1)
  } catch {
    return { waiting: true }
  }
  // Erreur de lecture (réseau, ou client_ref pas encore exposé par la
  // vue) : on attend, on ne retombe JAMAIS sur une recherche par table.
  if (res?.error) return { waiting: true }
  const order = (res?.data || [])[0] || null
  if (!order) return { waiting: true } // commande pas encore synchronisée
  // Vérification d'identité : la ligne trouvée doit être LA commande.
  if (resolvedId && order.id !== resolvedId) return { waiting: true }
  if (orderClientRef && order.client_ref && order.client_ref !== orderClientRef) {
    return { waiting: true }
  }
  if (order.closed_at || order.status === 'annule') {
    return { conflict: 'Commande déjà fermée ou annulée : paiement à vérifier, jamais repayé sur une autre commande' }
  }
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
      // Ligne serveur déjà connue : elle doit appartenir à CETTE commande.
      const line = pool.find(x => x.id === it.id)
      if (!line || line.left < need) {
        return { conflict: 'Produit déjà payé (quantité dépassée)' }
      }
      line.left -= need
      items.push({ item_id: line.id, qty: need, takeaway: !!it.takeaway })
      continue
    }
    if (!it.menu_item_id) return { waiting: true } // article local non identifiable
    for (const line of pool) {
      if (!need) break
      if (line.menu_item_id !== it.menu_item_id || line.note !== noteOf(it) || line.left <= 0) continue
      const take = Math.min(need, line.left)
      line.left -= take
      need -= take
      items.push({ item_id: line.id, qty: take, takeaway: !!it.takeaway })
    }
    if (need > 0) {
      // Unités introuvables non payées dans SA commande : déjà payées
      // ailleurs (ou commande modifiée) — conflit, jamais autre commande.
      return { conflict: 'Produit déjà payé (quantité dépassée)' }
    }
  }
  if (!items.length) return { waiting: true }
  return { orderId: order.id, items }
}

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
      resolved = await resolveLocalPayment(sb, p)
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
