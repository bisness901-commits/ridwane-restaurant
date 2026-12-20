/**
 * Overlay local des mutations hors-ligne (Phase 3) : fonctions PURES,
 * sans React, importables en Node pour les tests.
 *
 * Principe (le même que l'overlay paiements de la Phase 1) : tant qu'une
 * mutation est en file (IndexedDB, pas encore partie), l'écran affiche
 * son EFFET comme si la base l'avait déjà appliquée — sans jamais
 * attendre le réseau. Dès que la mutation part (flush), l'entrée
 * disparaît de la file et la base reprend la main : l'actualisation
 * auto (toutes les 2 s) affiche alors les vraies données.
 *
 * RÈGLE D'OR : l'overlay ne lit QUE la file — jamais de double
 * comptage après synchro. Pour ça :
 *   - les écritures sont des AFFECTATIONS absolues (statut, quantité,
 *     note, disponibilité…), jamais des additions : appliquer deux fois
 *     la même entrée donne le même écran ;
 *   - les ajouts optimistes (dépense, nouveau plat) portent l'id
 *     'local-' + client_ref : s'ils sont déjà là, on ne les rajoute pas ;
 *   - applyMutationOverlay ignore les kinds qui ne sont pas les siens
 *     ('order' = file commandes, 'payment' = Phase 2, stock / pay_whole
 *     = jamais en file).
 *
 * Formes attendues (celles de PosProvider : mapOrder / mapExpense /
 * mapDish, lib/orders.js) :
 *   orders:   [{ id, status, st, closed, table, tableCode, items:[{ id,
 *               menu_item_id, name, price, qty, paidQty, note }], subtotal, … }]
 *   expenses: [{ id, n, p, t }]  (n = libellé, p = montant, t = timestamp)
 *   menu:     [{ id, name, desc, cat, price, img, on }]
 * Les payloads sont ceux de lib/offline/mutation-send.js.
 */

import { ST_LABEL, tot } from '../config'

const localId = clientRef => 'local-' + String(clientRef || '')

/** Statut -> o.status (valeur base) + o.st (libellé écran) ; 'annule' ferme. */
export function applyStatusOverlay(orders, payload) {
  return (orders || []).map(o => {
    if (o.id !== payload.orderId) return o
    const status = payload.status
    return {
      ...o,
      status,
      st: ST_LABEL[status] || o.st,
      closed: status === 'annule' ? true : o.closed
    }
  })
}

/** Quantité ABSOLUE d'une ligne (0 = ligne retirée) + sous-total recalculé
 *  via tot() — Emporté à 60 MRU (note « Emporté »), comme partout ailleurs. */
export function applyItemQtyOverlay(orders, payload) {
  return (orders || []).map(o => {
    if (!(o.items || []).some(i => i.id === payload.itemId)) return o
    const items = (!payload.qty || payload.qty <= 0)
      ? o.items.filter(i => i.id !== payload.itemId)
      : o.items.map(i => (i.id === payload.itemId ? { ...i, qty: payload.qty } : i))
    const next = { ...o, items }
    next.subtotal = tot(next)
    return next
  })
}

/** Annulation : la commande disparaît de la liste (comme après synchro). */
export function applyCancelOverlay(orders, payload) {
  return (orders || []).filter(o => o.id !== payload.orderId)
}

/** Clôture (crédit mensuel) : commande marquée fermée, affichée « Servi ». */
export function applyCloseOverlay(orders, payload) {
  return (orders || []).map(o =>
    o.id !== payload.orderId ? o : { ...o, closed: true, st: 'Servi' })
}

/** Déplacement : table changée (code + libellé si fourni). */
export function applyMoveOverlay(orders, payload) {
  return (orders || []).map(o =>
    o.id !== payload.orderId
      ? o
      : { ...o, tableCode: payload.tableCode, table: payload.tableLabel || payload.tableCode })
}

/** Réassignation : serveuse changée (nom fourni par PosProvider). */
export function applyReassignOverlay(orders, payload) {
  return (orders || []).map(o =>
    o.id !== payload.orderId ? o : { ...o, by: payload.byName != null ? payload.byName : o.by })
}

/** Description de la commande. */
export function applyNoteOverlay(orders, payload) {
  return (orders || []).map(o =>
    o.id !== payload.orderId ? o : { ...o, note: payload.note || '' })
}

/** Dépense : ajout optimiste (id temporaire 'local-'+client_ref).
 *  Ne rajoute jamais deux fois la même entrée. */
export function applyExpenseOverlay(expenses, payload, clientRef, createdAt) {
  const id = localId(clientRef)
  // Déjà là en local, ou déjà en base sous le même client_ref (insert
  // direct réussi, réponse perdue, entrée gardée en file) : pas de doublon.
  if ((expenses || []).some(e => e.id === id || (clientRef && e.clientRef === clientRef))) return expenses || []
  return [...(expenses || []), {
    id,
    n: payload.label,
    p: Number(payload.amount),
    t: createdAt || Date.now()
  }]
}

/** Suppression de dépense : retirée de la liste. */
export function applyExpenseDeleteOverlay(expenses, payload) {
  return (expenses || []).filter(e => e.id !== payload.expenseId)
}

/** Disponibilité d'un plat (valeur absolue). */
export function applyDishToggleOverlay(menu, payload) {
  return (menu || []).map(d =>
    d.id !== payload.dishId ? d : { ...d, on: !!payload.isAvailable })
}

/** Plat enregistré : update par id, ou ajout optimiste (nouveau plat,
 *  id temporaire 'local-'+client_ref). Ne rajoute jamais deux fois. */
export function applyDishSaveOverlay(menu, payload, clientRef) {
  if (payload.id) {
    return (menu || []).map(d =>
      d.id !== payload.id
        ? d
        : {
            ...d,
            name: payload.name,
            desc: payload.description || '',
            cat: payload.category_slug,
            price: Number(payload.price),
            img: payload.image_url || ''
          })
  }
  const id = localId(clientRef)
  if ((menu || []).some(d => d.id === id || (clientRef && d.clientRef === clientRef))) return menu || []
  return [...(menu || []), {
    id,
    name: payload.name,
    desc: payload.description || '',
    cat: payload.category_slug,
    price: Number(payload.price),
    img: payload.image_url || '',
    on: true
  }]
}

/** Plat supprimé : retiré du menu local. */
export function applyDishDeleteOverlay(menu, payload) {
  return (menu || []).filter(d => d.id !== payload.dishId)
}

/**
 * Applique TOUTES les entrées de file en attente sur une copie des
 * données serveur. Ne mute jamais ses arguments.
 * @param {Array} orders - commandes serveur (mapOrder)
 * @param {Array} expenses - dépenses serveur (mapExpense)
 * @param {Array} menu - plats serveur (mapDish)
 * @param {Array} entries - entrées de file (listGeneric : { kind, client_ref, payload, created_at })
 * @returns {{ orders, expenses, menu }}
 */
export function applyMutationOverlay(orders, expenses, menu, entries) {
  let o = orders || []
  let e = expenses || []
  let m = menu || []
  for (const entry of entries || []) {
    const p = entry?.payload || {}
    switch (entry.kind) {
      case 'status': o = applyStatusOverlay(o, p); break
      case 'item_qty': o = applyItemQtyOverlay(o, p); break
      case 'cancel_order': o = applyCancelOverlay(o, p); break
      case 'close_order': o = applyCloseOverlay(o, p); break
      case 'move_order': o = applyMoveOverlay(o, p); break
      case 'reassign_order': o = applyReassignOverlay(o, p); break
      case 'set_note': o = applyNoteOverlay(o, p); break
      case 'expense': e = applyExpenseOverlay(e, p, entry.client_ref, entry.created_at); break
      case 'expense_delete': e = applyExpenseDeleteOverlay(e, p); break
      case 'dish_toggle': m = applyDishToggleOverlay(m, p); break
      case 'dish_save': m = applyDishSaveOverlay(m, p, entry.client_ref); break
      case 'dish_delete': m = applyDishDeleteOverlay(m, p); break
      default: break // order / payment : autres phases ; stock / pay_whole : jamais en file
    }
  }
  return { orders: o, expenses: e, menu: m }
}
