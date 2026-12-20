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
  for (const entry of pendingOrders || []) {
    const p = entry?.payload || {}
    const items = pendingItems(entry)
    if (!items.length) continue
    // Ajout sur une commande serveur déjà connue : les articles en
    // file rejoignent la commande (payables tout de suite, hors-ligne).
    const target = p.type === 'add' && p.orderId ? out.find(o => o.id === p.orderId) : null
    if (target) {
      target.items = [...target.items, ...items]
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
