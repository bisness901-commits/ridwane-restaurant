/**
 * Commandes en file hors-ligne affichées comme de vraies commandes
 * (Eod, 20/12 : lancées sans connexion, elles n'apparaissaient pas
 * dans la Liste paiement — impossible de les encaisser hors-ligne).
 *
 * Chaque entrée 'order' de la file devient une commande locale
 * (id `local-<client_ref>`, articles `local-<client_ref>-<n>`) fusionnée
 * aux commandes serveur : elle apparaît dans Commandes ET Liste
 * paiement, avec son total, et se paie hors-ligne (le paiement part en
 * file comme les autres, overlay compris). Un ajout ('add') sur une
 * commande serveur connue fusionne ses articles dedans.
 *
 * Sans doublon : la commande locale ne lit QUE la file. Dès l'envoi
 * réussi, l'entrée disparaît de la file et la commande serveur prend
 * sa place au rechargement — jamais les deux à la fois.
 *
 * Fonction pure, sans React, importable en Node pour les tests.
 */

import { effUnitPrice } from '../config'
import { localTicketCode } from './pos-send'

export const isLocalOrderId = id => typeof id === 'string' && id.startsWith('local-')
export const localOrderId = clientRef => 'local-' + clientRef

const pendingItems = entry =>
  (entry?.payload?.items || []).map((i, idx) => ({
    id: `local-${entry.client_ref}-${idx}`,
    menu_item_id: i.menu_item_id,
    name: i.name || 'Article',
    price: Number(i.price || 0),
    qty: Number(i.qty || 0),
    paidQty: 0,
    paidMethods: [],
    takeawayFlags: [],
    note: i.note || '',
    pendingLocal: true
  }))

const subtotalOf = items => items.reduce((a, i) => a + effUnitPrice(i) * i.qty, 0)

/**
 * @param {object[]} orders - commandes serveur mappées (lib/orders.js)
 * @param {object[]} pendingOrders - entrées de file kind 'order'
 * @param {object} [ctx] - { staffName, serveuses:[{id,full_name}] }
 * @returns nouvelle liste (les commandes serveur touchées sont copiées)
 */
export function mergePendingOrders(orders, pendingOrders, ctx = {}) {
  const out = (orders || []).map(o => ({ ...o, items: [...(o.items || [])] }))
  // Dédup par client_ref (20/12 b) : la même entrée lue deux fois
  // (double lecture de file, deux onglets, état React + relecture)
  // n'affiche jamais la commande — ni ses articles d'ajout — en double.
  // Et si la commande serveur porte déjà ce client_ref, elle est
  // synchronisée : l'entrée de file en retard de suppression ne doit
  // pas la réafficher en local à côté de la vraie.
  const syncedRefs = new Set(
    out.map(o => o.clientRef || o.client_ref).filter(Boolean)
  )
  const seenRefs = new Set()
  for (const entry of pendingOrders || []) {
    if (entry?.client_ref) {
      if (seenRefs.has(entry.client_ref) || syncedRefs.has(entry.client_ref)) continue
      seenRefs.add(entry.client_ref)
    }
    const p = entry?.payload || {}
    const items = pendingItems(entry)
    if (!items.length) continue
    // Ajout sur une commande serveur déjà connue : les articles en
    // file rejoignent la commande (payables tout de suite, hors-ligne).
    const target = p.type === 'add' && p.orderId ? out.find(o => o.id === p.orderId) : null
    if (target) {
      const knownIds = new Set(target.items.map(i => i.id))
      target.items = [...target.items, ...items.filter(i => !knownIds.has(i.id))]
      target.subtotal = subtotalOf(target.items)
      target.pendingLocal = true
      target.st = 'Attente' // nouveaux plats à préparer, pas « Prêtes » (20/12)
      continue
    }
    const by =
      (p.byStaffId && (ctx.serveuses || []).find(s => s.id === p.byStaffId)?.full_name) ||
      ctx.staffName ||
      'Équipe'
    out.push({
      id: localOrderId(entry.client_ref),
      clientRef: entry.client_ref,
      // Ajout en file dont la commande serveur est déjà connue (mais pas
      // encore rechargée) : le paiement visera cet id exact, jamais la table.
      resolvedOrderId: p.type === 'add' && p.orderId && !isLocalOrderId(p.orderId) ? p.orderId : null,
      pendingCode: localTicketCode(entry.client_ref),
      pendingLocal: true,
      no: null,
      table: p.tableLabel || p.tableCode || '—',
      tableCode: p.tableCode || '',
      status: 'attente',
      st: 'Attente',
      items,
      pays: [],
      by,
      note: p.note || '',
      channel: 'serveur',
      subtotal: subtotalOf(items),
      paid: 0,
      t: entry.created_at || Date.now(),
      closed: false
    })
  }
  return out
}

/**
 * Annulation hors-ligne d'une commande encore en file (Eod, 20/12 :
 * « quand j'annule une commande ça ne part pas »). La commande n'est
 * jamais partie au serveur : annuler = retirer de la file son entrée
 * ET tout ce qui la vise (ajouts sur elle, paiements en file,
 * mutations sur elle ou ses articles locaux), sinon un paiement
 * orphelin partirait à la synchro. Renvoie les client_ref à retirer.
 */
export function cancelLocalOrderRefs(entries, orderId) {
  if (!isLocalOrderId(orderId)) return []
  const ref = orderId.slice(6)
  return (entries || [])
    .filter(e => {
      const p = e?.payload || {}
      return (
        e.client_ref === ref ||
        p.orderId === orderId ||
        p.orderClientRef === ref ||
        (p.dependencyClientRefs || []).includes(ref) ||
        String(p.itemId || '').startsWith('local-' + ref + '-') ||
        // Paiement d'articles locaux de cette commande (id local-<ref>-<n>) :
        // orphelin si la commande est annulée, il ne doit jamais partir.
        (p.items || []).some(i => String(i?.id || '').startsWith('local-' + ref + '-'))
      )
    })
    .map(e => e.client_ref)
}

/**
 * client_ref des entrées de file propriétaires des articles payés
 * (articles locaux local-<ref>-<n> : commande locale ou ajout en file).
 * Le paiement dépend de ces entrées : il ne part qu'après leur synchro
 * (flushGeneric), vers la commande exacte résolue — jamais avant,
 * jamais vers une autre commande de la même table.
 */
export function paymentDependencyRefs(items, pendingOrders) {
  const known = new Set((pendingOrders || []).map(e => e.client_ref))
  const refs = new Set()
  for (const it of items || []) {
    const m = /^local-(.+)-(\d+)$/.exec(String(it?.id || ''))
    if (m && known.has(m[1])) refs.add(m[1])
  }
  return [...refs]
}

/**
 * Annuler un produit d'une commande encore en file : on réécrit
 * l'entrée de file avec la quantité absolue demandée (0 = article
 * retiré). Renvoie le nouveau payload, null si l'entrée devient vide
 * (à retirer de la file), undefined si l'article n'est pas dans
 * cette entrée.
 */
export function setLocalItemQtyPayload(entry, itemId, qty) {
  const m = /^local-(.+)-(\d+)$/.exec(String(itemId || ''))
  if (!m || m[1] !== entry?.client_ref) return undefined
  const idx = Number(m[2])
  const items = [...(entry.payload?.items || [])]
  if (!items[idx]) return undefined
  if (!qty || qty <= 0) items.splice(idx, 1)
  else items[idx] = { ...items[idx], qty }
  if (!items.length) return null
  return { ...entry.payload, items }
}
