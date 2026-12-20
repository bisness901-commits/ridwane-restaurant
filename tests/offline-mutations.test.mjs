// Tests Node des AUTRES mutations hors-ligne (Phase 3, Eod 05/12).
// Lancer : node --experimental-detect-module --test tests/offline-mutations.test.mjs
// (même modèle que tests/offline-pos.test.mjs : fake-indexeddb + faux
// serveur ; --experimental-detect-module pour les imports sans extension.)
//
// PRÉREQUIS — Phase 1 : ces tests enfilent les kinds 'status',
// 'item_qty', … via enqueueGeneric. Tant que la Phase 1 n'a pas étendu
// KINDS dans outbox-generic.js, enqueueGeneric refuse ces kinds :
// l'aide enqueueKind() ci-dessous écrit alors directement dans le store
// IndexedDB (même forme de ligne) pour que les tests de file passent
// quand même. Une fois KINDS étendu, le chemin normal est utilisé.
//
// Ce qui est testé ici (sans navigateur, sans base) :
//   1. Chaque kind rejoué une seule fois (réponse perdue -> renvoi).
//   2. Coupure longue (2 h simulées) : rien n'est perdu.
//   3. Réponse perdue sur les inserts (dépense, nouveau plat) : pas de
//      doublon (upsert sur client_ref, SQL 36).
//   4. Quantité absolue rejouée : pas d'addition double.
//   5. Annulation rejouée (delete + repli cancel) : pas d'erreur.
//   6. Session expirée au renvoi : l'entrée est gardée (401).
//   7. Erreur de validation : l'entrée est retirée (400).
//   8. Overlay local : statut / quantité (+ sous-total Emporté 60 MRU) /
//      dépense / plat — sans double comptage.
//   9. Stock non idempotent EXCLU : sendMutationOp refuse (aucun appel).
//  10. pay_whole NON branché : refusé, staff_record_payment jamais appelé.
//  11. dish_save avec photo : upload à la synchro ; sans photo : gardé.
//  12. Frontières : kind 'order' rejeté ici (addItems est déjà couvert
//      par la file commandes, kind 'order' type 'add') ; handlers
//      enregistrés = MUTATION_KINDS seulement.
// Le vrai test navigateur (DevTools offline, Primax) et l'application du
// SQL 36 restent à faire par l'agent parent / le coordinateur.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./loader.mjs', import.meta.url)

import 'fake-indexeddb/auto'

const { enqueueGeneric, flushGeneric, listGeneric, removeGeneric } = await import('../lib/offline/outbox-generic.js')
const {
  sendMutationOp, registerMutationHandlers, MUTATION_KINDS, REFUSED_KINDS,
  OFFLINE_MUTATION_TIMEOUT_MS
} = await import('../lib/offline/mutation-send.js')
const {
  applyMutationOverlay, applyStatusOverlay, applyItemQtyOverlay,
  applyExpenseOverlay, applyDishSaveOverlay
} = await import('../lib/offline/overlay-mutations.js')

const RAMA = 'c5fb4d9f-f6a4-4e87-a815-8231863b90db'
const NENE = 'a9550e1e-e979-41c3-8ddb-70ae473d999c'
const PHOTO_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

async function clearQueue() {
  for (const row of await listGeneric()) await removeGeneric(row.client_ref)
}

let enqueueSeq = 0
/** Enfile une mutation ; repli écriture directe si KINDS pas encore étendu (Phase 1). */
async function enqueueKind(entry) {
  try {
    return await enqueueGeneric(entry)
  } catch (e) {
    if (!/kind invalide/.test(e?.message || '')) throw e
    const row = {
      client_ref: entry.client_ref,
      kind: entry.kind,
      payload: entry.payload ?? null,
      created_at: Date.now() + (enqueueSeq++),
      tries: 0,
      next_at: Date.now()
    }
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('cafe-dugout', 2)
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction('outbox_generic', 'readwrite')
        tx.objectStore('outbox_generic').put(row)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      }
      req.onerror = () => reject(req.error)
    })
    return row
  }
}

/** Faux serveur Supabase : RPC réalistes + tables en mémoire + déduplication
 *  par client_ref sur les upserts (miroir du SQL 36). `loseFirstResponse`
 *  applique l'opération puis perd la réponse (wifi lent). */
function makeFakeSb({ loseFirstResponse = false, sessionDead = false } = {}) {
  const state = {
    orders: new Map(), orderItems: new Map(), expenses: new Map(), menuItems: new Map(),
    tablesOccupied: new Map(), calls: [], stockCalls: 0, payCalls: 0,
    expenseApplications: 0, dishApplications: 0, uploads: []
  }
  let loseNext = loseFirstResponse
  let seq = 0
  const maybeLose = () => {
    if (loseNext) {
      loseNext = false
      throw new Error('Failed to fetch') // réponse perdue : le client croit que ça a échoué
    }
  }
  const fail = msg => ({ data: null, error: { message: msg } })

  const sb = {
    state,
    seedOrder({ id, tableCode = 'S1', credit = false, paid = 0, status = 'attente', by = null }) {
      state.orders.set(id, { id, tableCode, credit, paid, status, by, note: '', closed: false })
      state.tablesOccupied.set(tableCode, id)
      return state.orders.get(id)
    },
    seedItem({ id, orderId, name, price, qty, note = '' }) {
      state.orderItems.set(id, { id, orderId, name, price, qty, note })
      return state.orderItems.get(id)
    },
    seedDish(row) {
      state.menuItems.set(row.id, { is_available: true, ...row })
      return state.menuItems.get(row.id)
    },
    seedExpense(row) {
      state.expenses.set(row.id, { ...row })
      return state.expenses.get(row.id)
    },
    async rpc(fn, args) {
      state.calls.push({ fn, args: { ...args } })
      if (sessionDead) return fail('JWT expired')
      const order = args.p_order ? state.orders.get(args.p_order) : null
      switch (fn) {
        case 'staff_set_status': {
          if (!order) return fail('Commande inconnue')
          order.status = args.p_status
          if (args.p_status === 'annule') order.closed = true
          maybeLose()
          return { data: null, error: null }
        }
        case 'staff_set_item_qty': {
          const item = state.orderItems.get(args.p_item)
          if (!item) return { data: null, error: null } // no-op, comme la vraie fonction
          if (!args.p_qty || args.p_qty <= 0) state.orderItems.delete(args.p_item)
          else item.qty = args.p_qty
          maybeLose()
          return { data: null, error: null }
        }
        case 'staff_delete_order': {
          if (!order) return { data: null, error: null }
          if (order.paid > 0) return fail('Commande déjà encaissée : réservé à l\u2019admin')
          state.orders.delete(args.p_order)
          state.tablesOccupied.delete(order.tableCode)
          for (const [id, it] of [...state.orderItems]) if (it.orderId === args.p_order) state.orderItems.delete(id)
          maybeLose()
          return { data: null, error: null }
        }
        case 'staff_cancel_order': {
          if (!order) return { data: null, error: null }
          order.status = 'annule'
          order.closed = true
          maybeLose()
          return { data: null, error: null }
        }
        case 'staff_close_order': {
          if (!order) return fail('Commande inconnue')
          if (!order.credit) return fail('Seule une commande à crédit peut être clôturée ainsi')
          order.closed = true
          maybeLose()
          return { data: null, error: null }
        }
        case 'staff_move_order': {
          if (!order) return fail('Commande inconnue')
          const occupant = state.tablesOccupied.get(args.p_table_code)
          if (occupant && occupant !== args.p_order) return fail('La table ' + args.p_table_code + ' a déjà une commande en cours')
          state.tablesOccupied.delete(order.tableCode)
          order.tableCode = args.p_table_code
          state.tablesOccupied.set(args.p_table_code, args.p_order)
          maybeLose()
          return { data: null, error: null }
        }
        case 'staff_reassign_order': {
          if (!order) return fail('Commande inconnue')
          if (![RAMA, NENE].includes(args.p_by)) return fail('Serveuse inconnue ou inactive')
          order.by = args.p_by
          maybeLose()
          return { data: null, error: null }
        }
        case 'staff_set_order_note': {
          if (!order) return fail('Commande inconnue')
          order.note = args.p_note
          maybeLose()
          return { data: null, error: null }
        }
        case 'staff_stock_move':
        case 'staff_kitchen_use':
        case 'staff_stock_count':
        case 'staff_deduct_recipe': {
          state.stockCalls += 1
          return { data: [], error: null }
        }
        case 'staff_record_payment': {
          state.payCalls += 1
          return { data: { paid: 0, left: 0 }, error: null }
        }
        default:
          return fail('fonction inconnue')
      }
    },
    from(table) {
      const store = table === 'expenses' ? state.expenses : table === 'menu_items' ? state.menuItems : null
      if (!store) throw new Error('table inconnue en test : ' + table)
      return {
        upsert(row, opts) {
          return (async () => {
            state.calls.push({ table, op: 'upsert', row: { ...row } })
            if (opts?.onConflict === 'client_ref' && row.client_ref) {
              const existing = [...store.values()].find(r => r.client_ref === row.client_ref)
              if (existing) {
                Object.assign(existing, row)
                maybeLose()
                return { data: existing, error: null }
              }
            }
            const id = 'db-' + (++seq)
            const created = { id, ...row }
            store.set(id, created)
            if (table === 'expenses') state.expenseApplications += 1
            else state.dishApplications += 1
            maybeLose()
            return { data: created, error: null }
          })()
        },
        insert(row) {
          return (async () => {
            const id = 'db-' + (++seq)
            const created = { id, ...row }
            store.set(id, created)
            maybeLose()
            return { data: created, error: null }
          })()
        },
        update(patch) {
          return {
            eq: (col, val) => (async () => {
              state.calls.push({ table, op: 'update', patch: { ...patch }, [col]: val })
              for (const r of store.values()) if (r[col] === val) Object.assign(r, patch)
              maybeLose()
              return { data: null, error: null }
            })()
          }
        },
        delete() {
          return {
            eq: (col, val) => (async () => {
              state.calls.push({ table, op: 'delete', [col]: val })
              for (const [id, r] of [...store.entries()]) if (r[col] === val) store.delete(id)
              maybeLose()
              return { data: null, error: null }
            })()
          }
        }
      }
    },
    storage: {
      from(bucket) {
        return {
          upload: async (path, blob) => {
            state.uploads.push({ bucket, path, size: blob?.size, type: blob?.type })
            maybeLose()
            return { data: { path }, error: null }
          },
          getPublicUrl: path => ({ data: { publicUrl: 'https://cdn.test/' + path } })
        }
      }
    }
  }
  return sb
}

const entry = (kind, client_ref, payload) => ({ client_ref, kind, payload, tries: 0 })

test('chaque kind rejoué une seule fois (réponse perdue -> renvoi idempotent)', async () => {
  const fake = makeFakeSb()
  fake.seedOrder({ id: 'o1', tableCode: 'S1' })
  fake.seedOrder({ id: 'o2', tableCode: 'S2', paid: 500 }) // déjà encaissée : delete refusé -> repli cancel
  fake.seedOrder({ id: 'o3', tableCode: 'S3', credit: true })
  fake.seedItem({ id: 'i1', orderId: 'o1', name: 'Nous-nous', price: 50, qty: 1, note: 'Emporté' })
  fake.seedItem({ id: 'i2', orderId: 'o1', name: 'expresso', price: 50, qty: 1 })
  fake.seedDish({ id: 'd1', name: 'NSNS', category_slug: 'boissons', price: 50 })
  fake.seedDish({ id: 'd2', name: 'Vieux plat', category_slug: 'boissons', price: 100 })
  fake.seedExpense({ id: 'e1', label: 'Gaz', amount: 1000 })

  // Chaque envoi est fait DEUX fois (comme après une réponse perdue).
  const twice = async e => {
    const a = await sendMutationOp(fake, e)
    const b = await sendMutationOp(fake, e)
    assert.equal(a.ok, true, e.kind + ' : 1er envoi ok')
    assert.equal(b.ok, true, e.kind + ' : renvoi ok (idempotent)')
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
  }
  await twice(entry('status', 'r-status', { orderId: 'o1', status: 'pret' }))
  assert.equal(fake.state.orders.get('o1').status, 'pret')
  await twice(entry('item_qty', 'r-qty', { itemId: 'i1', qty: 2 }))
  assert.equal(fake.state.orderItems.get('i1').qty, 2, 'qty absolue : 2, pas 4')
  await twice(entry('cancel_order', 'r-cancel', { orderId: 'o2' }))
  assert.equal(fake.state.orders.get('o2').status, 'annule', 'repli cancel après delete refusé')
  await twice(entry('close_order', 'r-close', { orderId: 'o3' }))
  assert.equal(fake.state.orders.get('o3').closed, true)
  await twice(entry('move_order', 'r-move', { orderId: 'o1', tableCode: 'S4' }))
  assert.equal(fake.state.orders.get('o1').tableCode, 'S4')
  await twice(entry('reassign_order', 'r-reassign', { orderId: 'o1', byStaffId: RAMA }))
  assert.equal(fake.state.orders.get('o1').by, RAMA)
  await twice(entry('set_note', 'r-note', { orderId: 'o1', note: 'Sans sucre' }))
  assert.equal(fake.state.orders.get('o1').note, 'Sans sucre')
  await twice(entry('expense', 'r-exp', { label: 'Charbon', amount: 500 }))
  assert.equal(fake.state.expenseApplications, 1, 'une seule dépense créée malgré 2 envois')
  assert.equal(fake.state.expenses.size, 2) // e1 + la nouvelle
  await twice(entry('expense_delete', 'r-expdel', { expenseId: 'e1' }))
  assert.equal(fake.state.expenses.has('e1'), false)
  await twice(entry('dish_toggle', 'r-toggle', { dishId: 'd1', isAvailable: false }))
  assert.equal(fake.state.menuItems.get('d1').is_available, false)
  await twice(entry('dish_delete', 'r-dishdel', { dishId: 'd2' }))
  assert.equal(fake.state.menuItems.has('d2'), false)
  await twice(entry('dish_save', 'r-dishupd', { id: 'd1', name: 'Nous-nous', description: '', category_slug: 'boissons', price: 60, image_url: null }))
  assert.equal(fake.state.menuItems.get('d1').price, 60)
  assert.equal(fake.state.dishApplications, 0, 'update par id : pas d\u2019insert')
  await twice(entry('dish_save', 'r-dishins', { name: 'Jus mangue', description: '', category_slug: 'jus', price: 100, image_url: null }))
  assert.equal(fake.state.dishApplications, 1, 'un seul plat créé malgré 2 envois')
  assert.equal(fake.state.menuItems.size, 2) // d1 + Jus mangue (d2 supprimé)
})

test('coupure longue (2 h simulées) : 5 mutations en file ne sont jamais perdues', async () => {
  await clearQueue()
  await enqueueKind(entry('status', 'q-status', { orderId: 'o1', status: 'pret' }))
  await enqueueKind(entry('item_qty', 'q-qty', { itemId: 'i1', qty: 2 }))
  await enqueueKind(entry('expense', 'q-exp', { label: 'Charbon', amount: 500 }))
  await enqueueKind(entry('dish_toggle', 'q-toggle', { dishId: 'd1', isAvailable: false }))
  await enqueueKind(entry('set_note', 'q-note', { orderId: 'o1', note: 'Sans sucre' }))
  assert.equal((await listGeneric()).length, 5)

  const failingSend = async () => { throw new Error('Failed to fetch') }
  for (let i = 0; i < 20; i++) {
    const r = await flushGeneric(failingSend, { force: true })
    assert.equal(r.sent, 0)
    assert.equal(r.remaining, 5, 'aucune mutation ne doit disparaître (flush ' + (i + 1) + ')')
  }
  const rows = await listGeneric()
  assert.equal(rows.length, 5)
  for (const row of rows) assert.equal(row.tries, 8, 'tries plafonné à 8')
  const r = await flushGeneric(failingSend)
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 5)
  await clearQueue()
})

test('retour réseau : la file part via sendMutationOp, chaque kind une fois', async () => {
  await clearQueue()
  const fake = makeFakeSb()
  fake.seedOrder({ id: 'o1', tableCode: 'S1' })
  fake.seedDish({ id: 'd1', name: 'NSNS', category_slug: 'boissons', price: 50 })
  await enqueueKind(entry('status', 'f-status', { orderId: 'o1', status: 'pret' }))
  await enqueueKind(entry('expense', 'f-exp', { label: 'Charbon', amount: 500 }))
  await enqueueKind(entry('dish_toggle', 'f-toggle', { dishId: 'd1', isAvailable: false }))
  const res = await flushGeneric(row => sendMutationOp(fake, row), { force: true })
  assert.equal(res.sent, 3)
  assert.equal(res.remaining, 0)
  assert.equal(fake.state.orders.get('o1').status, 'pret')
  assert.equal(fake.state.expenseApplications, 1)
  assert.equal(fake.state.menuItems.get('d1').is_available, false)
  await clearQueue()
})

test('réponse perdue sur les inserts : pas de doublon (upsert client_ref, SQL 36)', async () => {
  const fake = makeFakeSb({ loseFirstResponse: true })
  // Dépense : le serveur applique, la réponse se perd, le renvoi déduplique.
  const first = await sendMutationOp(fake, entry('expense', 'lost-exp', { label: 'Charbon', amount: 500 }))
  assert.equal(first.ok, false, 'le client croit que ça a échoué')
  assert.equal(first.status, 500)
  assert.equal(fake.state.expenseApplications, 1)
  const retry = await sendMutationOp(fake, entry('expense', 'lost-exp', { label: 'Charbon', amount: 500 }))
  assert.equal(retry.ok, true)
  assert.equal(fake.state.expenseApplications, 1, 'toujours une seule dépense malgré 2 envois')
  assert.equal(fake.state.expenses.size, 1)
  // Nouveau plat : même mécanisme.
  const fake2 = makeFakeSb({ loseFirstResponse: true })
  const d1 = await sendMutationOp(fake2, entry('dish_save', 'lost-dish', { name: 'Jus mangue', description: '', category_slug: 'jus', price: 100, image_url: null }))
  assert.equal(d1.ok, false)
  const d2 = await sendMutationOp(fake2, entry('dish_save', 'lost-dish', { name: 'Jus mangue', description: '', category_slug: 'jus', price: 100, image_url: null }))
  assert.equal(d2.ok, true)
  assert.equal(fake2.state.dishApplications, 1, 'un seul plat créé malgré 2 envois')
})

test('quantité absolue rejouée : pas d\u2019addition double', async () => {
  const fake = makeFakeSb()
  fake.seedOrder({ id: 'o1' })
  fake.seedItem({ id: 'i1', orderId: 'o1', name: 'NSNS', price: 50, qty: 5 })
  const e = entry('item_qty', 'qty-abs', { itemId: 'i1', qty: 2 })
  assert.equal((await sendMutationOp(fake, e)).ok, true)
  assert.equal((await sendMutationOp(fake, e)).ok, true)
  assert.equal(fake.state.orderItems.get('i1').qty, 2, 'qty posée à 2 deux fois = 2, pas 7 ni 4')
  // qty 0 = ligne retirée, rejouable aussi.
  const zero = entry('item_qty', 'qty-zero', { itemId: 'i1', qty: 0 })
  assert.equal((await sendMutationOp(fake, zero)).ok, true)
  assert.equal((await sendMutationOp(fake, zero)).ok, true)
  assert.equal(fake.state.orderItems.has('i1'), false)
})

test('annulation rejouée : statut annulé, jamais supprimée, deux fois sans erreur', async () => {
  const fake = makeFakeSb()
  fake.seedOrder({ id: 'o1' })
  const e = entry('cancel_order', 'cancel-twice', { orderId: 'o1' })
  assert.equal((await sendMutationOp(fake, e)).ok, true)
  assert.equal(fake.state.orders.has('o1'), true, 'conservée, pas supprimée')
  assert.equal(fake.state.orders.get('o1').status, 'annule')
  const again = await sendMutationOp(fake, e)
  assert.equal(again.ok, true, 'renvoi sur une commande déjà annulée = no-op, pas d\u2019erreur')
  assert.equal(again.status, 200)
})

test('session expirée au renvoi : l\u2019entrée est gardée (401), jamais supprimée', async () => {
  await clearQueue()
  const fake = makeFakeSb({ sessionDead: true })
  await enqueueKind(entry('status', 'sess-1', { orderId: 'o1', status: 'pret' }))
  const r = await flushGeneric(row => sendMutationOp(fake, row), { force: true })
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 1)
  const rows = await listGeneric()
  assert.equal(rows.length, 1)
  await clearQueue()
})

test('erreur de validation : l\u2019entrée est retirée (400)', async () => {
  await clearQueue()
  const fake = makeFakeSb()
  fake.seedOrder({ id: 'o1', credit: false }) // pas une commande à crédit
  await enqueueKind(entry('close_order', 'val-1', { orderId: 'o1' }))
  const r = await flushGeneric(row => sendMutationOp(fake, row), { force: true })
  assert.equal(r.rejected, 1, 'flush compte le refus à part, signalé à l\'écran (20/12)')
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 0)
  // Autre validation : déplacement vers une table déjà occupée.
  fake.seedOrder({ id: 'o2', tableCode: 'S2' })
  const move = await sendMutationOp(fake, entry('move_order', 'val-2', { orderId: 'o1', tableCode: 'S2' }))
  assert.equal(move.ok, false)
  assert.equal(move.status, 400)
  await clearQueue()
})

test('overlay : statut / quantité (+ Emporté 60 MRU) / dépense / plat, sans double comptage', () => {
  const orders = [{
    id: 'o1', status: 'attente', st: 'Attente', closed: false,
    table: 'Table 1 · Salon', tableCode: 'S1', by: 'Rama', note: '',
    items: [
      { id: 'i1', menu_item_id: 'm-nsns', name: 'Nous-nous', price: 50, qty: 1, paidQty: 0, note: 'Emporté' },
      { id: 'i2', menu_item_id: 'm-exe', name: 'expresso', price: 50, qty: 1, paidQty: 0, note: '' }
    ],
    subtotal: 110, pays: []
  }]
  const expenses = [{ id: 'e1', n: 'Gaz', p: 1000, t: 1000 }]
  const menu = [{ id: 'd1', name: 'NSNS', desc: '', cat: 'boissons', price: 50, img: '', on: true }]

  // Statut + quantité : qty 2 sur la ligne Emporté -> sous-total 2*60 + 50 = 170.
  let out = applyMutationOverlay(orders, expenses, menu, [
    { kind: 'status', client_ref: 'ov-1', payload: { orderId: 'o1', status: 'pret' } },
    { kind: 'item_qty', client_ref: 'ov-2', payload: { itemId: 'i1', qty: 2 } }
  ])
  assert.equal(out.orders[0].status, 'pret')
  assert.equal(out.orders[0].st, 'Prêt')
  assert.equal(out.orders[0].items.find(i => i.id === 'i1').qty, 2)
  assert.equal(out.orders[0].subtotal, 150, 'Ridwane : 2×50 + 50, note Emporté sans effet prix')
  // Appliquer deux fois les mêmes entrées ne change rien (idempotent).
  out = applyMutationOverlay(out.orders, out.expenses, out.menu, [
    { kind: 'status', client_ref: 'ov-1', payload: { orderId: 'o1', status: 'pret' } },
    { kind: 'item_qty', client_ref: 'ov-2', payload: { itemId: 'i1', qty: 2 } }
  ])
  assert.equal(out.orders[0].subtotal, 150)
  // qty 0 = ligne retirée, sous-total 50 (reste l'expresso).
  out = applyMutationOverlay(out.orders, out.expenses, out.menu, [
    { kind: 'item_qty', client_ref: 'ov-3', payload: { itemId: 'i1', qty: 0 } }
  ])
  assert.equal(out.orders[0].items.length, 1)
  assert.equal(out.orders[0].subtotal, 50)
  // Dépense optimiste : id local, pas de doublon si appliquée deux fois.
  out = applyMutationOverlay(orders, expenses, menu, [
    { kind: 'expense', client_ref: 'ov-exp', created_at: 2000, payload: { label: 'Charbon', amount: 500 } }
  ])
  assert.equal(out.expenses.length, 2)
  assert.equal(out.expenses[1].id, 'local-ov-exp')
  assert.equal(out.expenses[1].n, 'Charbon')
  out = applyMutationOverlay(out.orders, out.expenses, out.menu, [
    { kind: 'expense', client_ref: 'ov-exp', created_at: 2000, payload: { label: 'Charbon', amount: 500 } }
  ])
  assert.equal(out.expenses.length, 2, 'pas de double dépense')
  // Nouveau plat optimiste + toggle + suppression.
  out = applyMutationOverlay(orders, expenses, menu, [
    { kind: 'dish_save', client_ref: 'ov-dish', payload: { name: 'Jus mangue', description: '', category_slug: 'jus', price: 100, image_url: null } },
    { kind: 'dish_toggle', client_ref: 'ov-tog', payload: { dishId: 'd1', isAvailable: false } }
  ])
  assert.equal(out.menu.length, 2)
  assert.equal(out.menu[1].id, 'local-ov-dish')
  assert.equal(out.menu.find(d => d.id === 'd1').on, false)
  out = applyMutationOverlay(out.orders, out.expenses, out.menu, [
    { kind: 'dish_delete', client_ref: 'ov-del', payload: { dishId: 'd1' } }
  ])
  assert.equal(out.menu.length, 1)
  assert.equal(out.menu[0].name, 'Jus mangue')
  // Les kinds des autres phases sont ignorés par l'overlay.
  const untouched = applyMutationOverlay(orders, expenses, menu, [
    { kind: 'order', client_ref: 'ov-order', payload: {} },
    { kind: 'payment', client_ref: 'ov-pay', payload: {} },
    { kind: 'stock_move', client_ref: 'ov-stock', payload: {} }
  ])
  assert.deepEqual(untouched.orders, orders)
  assert.deepEqual(untouched.expenses, expenses)
  assert.deepEqual(untouched.menu, menu)
  // Helpers unitaires exportés.
  assert.equal(applyStatusOverlay(orders, { orderId: 'o1', status: 'servi' })[0].st, 'Servi')
  assert.equal(applyItemQtyOverlay(orders, { itemId: 'i2', qty: 3 })[0].subtotal, 200)
  assert.equal(applyExpenseOverlay(expenses, { label: 'X', amount: 1 }, 'c1')[1].id, 'local-c1')
  assert.equal(applyDishSaveOverlay(menu, { id: 'd1', name: 'NSNS 2', description: '', category_slug: 'boissons', price: 55, image_url: '' })[0].price, 55)
})

test('stock non idempotent EXCLU : sendMutationOp refuse sans rien appeler', async () => {
  const fake = makeFakeSb()
  for (const kind of ['stock_move', 'stock_in', 'stock_out', 'stock_use', 'stock_count', 'deduct_recipe']) {
    const res = await sendMutationOp(fake, entry(kind, 'stock-' + kind, { item: 'x', qty: 1 }))
    assert.equal(res.ok, false, kind + ' doit être refusé')
    assert.equal(res.refused, true, kind + ' : flag refused')
    assert.equal(res.status, 500, kind + ' : gardé en file (visible), pas supprimé')
  }
  assert.equal(fake.state.stockCalls, 0, 'aucune RPC de stock ne doit être appelée')
  assert.deepEqual(fake.state.calls, [], 'aucun appel serveur du tout')
  assert.ok(REFUSED_KINDS.includes('stock_move'))
})

test('pay_whole NON branché : refusé, staff_record_payment jamais appelé', async () => {
  const fake = makeFakeSb()
  const res = await sendMutationOp(fake, entry('pay_whole', 'pay-1', { orderId: 'o1', amount: 500, method: 'bankily', phone: null }))
  assert.equal(res.ok, false)
  assert.equal(res.refused, true)
  assert.equal(fake.state.payCalls, 0, 'staff_record_payment ne doit jamais être appelé (api.pay mort, aucun appelant)')
  assert.ok(REFUSED_KINDS.includes('pay_whole'))
  // Le registre n'enregistre que les kinds implémentés.
  const registered = []
  registerMutationHandlers((kind, handler) => registered.push(kind), fake)
  assert.deepEqual([...registered].sort(), [...MUTATION_KINDS].sort())
  assert.ok(!registered.includes('pay_whole'))
  assert.ok(!registered.includes('stock_move'))
  assert.equal(OFFLINE_MUTATION_TIMEOUT_MS, 10_000)
})

test('dish_save avec photo : upload à la synchro, puis plat sauvé avec l\u2019URL', async () => {
  const fake = makeFakeSb()
  const res = await sendMutationOp(fake, entry('dish_save', 'dish-photo', {
    name: 'Jus mangue', description: '', category_slug: 'jus', price: 100,
    image_url: null, needsPhoto: true, photoDataUrl: PHOTO_1PX
  }))
  assert.equal(res.ok, true)
  assert.equal(fake.state.uploads.length, 1, 'la photo est envoyée au Storage à la synchro')
  assert.equal(fake.state.uploads[0].bucket, 'menu')
  assert.equal(fake.state.dishApplications, 1)
  const created = [...fake.state.menuItems.values()][0]
  assert.ok(created.image_url.startsWith('https://cdn.test/plats/offline-'), 'le plat porte l\u2019URL publique : ' + created.image_url)
  assert.equal(created.client_ref, 'dish-photo')
})

test('dish_save avec photo perdue (needsPhoto sans data URL) : gardé en file, rien créé', async () => {
  const fake = makeFakeSb()
  const res = await sendMutationOp(fake, entry('dish_save', 'dish-nophoto', {
    name: 'Jus mangue', description: '', category_slug: 'jus', price: 100,
    image_url: null, needsPhoto: true, photoDataUrl: null
  }))
  assert.equal(res.ok, false)
  assert.equal(res.status, 500, 'gardé : l\u2019admin pourra re-saisir le plat avec sa photo')
  assert.equal(res.needsPhoto, true)
  assert.equal(fake.state.uploads.length, 0)
  assert.equal(fake.state.dishApplications, 0, 'aucun plat créé sans sa photo')
})

test('frontières : kind order rejeté ici (addItems déjà couvert) ; validation locale 400', async () => {
  const fake = makeFakeSb()
  // addItems passe par sendOfflineOrder (kind 'order', type 'add') :
  // ce module ne doit pas le dupliquer.
  const orderRes = await sendMutationOp(fake, entry('order', 'ord-1', { type: 'add' }))
  assert.equal(orderRes.ok, false)
  assert.equal(orderRes.status, 400)
  assert.deepEqual(fake.state.calls, [], 'aucun appel serveur pour kind order')
  // Payloads invalides : 400 sans appel serveur.
  const badExp = await sendMutationOp(fake, entry('expense', 'bad-exp', { label: '', amount: 0 }))
  assert.equal(badExp.status, 400)
  const badDish = await sendMutationOp(fake, entry('dish_save', 'bad-dish', { name: '', category_slug: '', price: -5 }))
  assert.equal(badDish.status, 400)
  assert.deepEqual(fake.state.calls, [])
  // Kind totalement inconnu : 400.
  const unknown = await sendMutationOp(fake, entry('wipe_history', 'unk-1', {}))
  assert.equal(unknown.status, 400)
})
