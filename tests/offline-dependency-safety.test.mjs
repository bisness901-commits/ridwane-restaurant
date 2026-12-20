// Sécurité des dépendances hors-ligne (20/12) :
//  1. Un paiement local ne paie JAMAIS une autre commande (même table,
//     même plat) : résolution par orderId/client_ref exacts seulement,
//     jamais une commande fermée, jamais des unités déjà payées.
//  2. Dépendance en file : si la commande échoue / est refusée / n'est
//     pas synchronisée, paiement et ajout restent en file (waiting,
//     aucun essai consommé) ; quand elle part, l'id serveur exact est
//     réécrit dans les dépendants.
//  3. Heure de création locale -> p_created_at (staff_place_order).
//  4. Ajout : staff_add_items_to_order(p_order,p_items,p_client_ref)
//     si orderId serveur, sinon file (aucun appel, pas de fusion table).
//  5. Dépense/plat direct : même client_ref que la file (anti-doublon).
//  6. Déstockage rejoué au renvoi (pas tries==0, RPC idempotent supposé).
//  7. Overlay : order.paid à jour. Erreur IndexedDB : affichage conservé
//     (listGeneric lève, flush storageError, rien envoyé/supprimé).
//  8. Chargement : ouvertes toujours + 30 j ; dépenses limite relevée.
//  9. Stock hors-ligne : toujours exclu (jamais en file, jamais envoyé).
// Lancer : node --experimental-detect-module --test tests/offline-dependency-safety.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { readFileSync } from 'node:fs'
register('./loader.mjs', import.meta.url)
import 'fake-indexeddb/auto'

const { enqueueGeneric, flushGeneric, listGeneric, removeGeneric, dependencyRefsOf } =
  await import('../lib/offline/outbox-generic.js')
const { sendPaymentOp } = await import('../lib/offline/pay-send.js')
const { sendPosOrderOp } = await import('../lib/offline/pos-send.js')
const { sendMutationOp } = await import('../lib/offline/mutation-send.js')
const { applyPaymentOverlay } = await import('../lib/offline/overlay.js')
const { applyExpenseOverlay, applyDishSaveOverlay } = await import('../lib/offline/overlay-mutations.js')
const { mergeLoadedOrders, EXPENSES_LOAD_LIMIT } = await import('../lib/offline/cache.js')
const { paymentDependencyRefs, cancelLocalOrderRefs } = await import('../lib/offline/pending-orders.js')

async function clearQueue() {
  for (const row of await listGeneric()) await removeGeneric(row.client_ref)
}

const basic = { menu_item_id: 'm-basic', qty: 1, note: null, name: 'Menu Basic', price: 180 }

/** Faux serveur : lecture v_orders_full filtrée par la colonne exacte
 *  demandée (id / client_ref), RPC journalisées. */
const fakeSb = (serverOrders, rpcLog) => ({
  from: () => ({
    select: () => ({
      eq: (col, val) => ({
        limit: async () => ({ data: serverOrders.filter(o => o[col] === val), error: null })
      })
    })
  }),
  rpc: async (fn, args) => { rpcLog.push({ fn, args }); return { data: { paid: 180, left: 0 }, error: null } }
})

const localPayPayload = (ref, extra = {}) => ({
  orderId: 'local-' + ref,
  orderClientRef: ref,
  tableCode: 'S1',
  tableLabel: 'Table 1',
  items: [{ id: `local-${ref}-0`, menu_item_id: 'm-basic', note: '', qty: 1, name: 'Menu Basic', price: 180 }],
  payments: [{ method: 'especes', amount: 180 }],
  ...extra
})

test('paiement local : autre commande même table/même plat jamais payée', async () => {
  // La commande exacte n'est pas encore en base ; une AUTRE commande
  // ouverte de la même table a le même plat non payé.
  const log = []
  const sb = fakeSb([
    { id: 'srv-autre', client_ref: 'autre-ref', table_code: 'S1', status: 'attente', closed_at: null,
      items: [{ id: 'line-autre', menu_item_id: 'm-basic', qty: 1, paid_qty: 0, note: '' }] }
  ], log)
  const res = await sendPaymentOp(sb, { client_ref: 'pay-x1', kind: 'payment', payload: localPayPayload('ref-exacte') })
  assert.equal(res.ok, false)
  assert.equal(res.status, 500)
  assert.equal(res.waiting, true, 'en attente de SA commande, pas envoyé ailleurs')
  // Seule la résolution exacte par client_ref peut être tentée
  // (staff_resolve_offline_order, 20/12 b) — jamais un paiement.
  assert.equal(log.filter(c => c.fn === 'staff_pay_items').length, 0, 'aucune RPC de paiement')
})

test('paiement local : résolution par client_ref exact seulement', async () => {
  const log = []
  const sb = fakeSb([
    { id: 'srv-autre', client_ref: 'autre-ref', table_code: 'S1', status: 'attente', closed_at: null,
      items: [{ id: 'line-autre', menu_item_id: 'm-basic', qty: 1, paid_qty: 0, note: '' }] },
    { id: 'srv-exacte', client_ref: 'ref-exacte', table_code: 'S1', status: 'attente', closed_at: null,
      items: [{ id: 'line-exacte', menu_item_id: 'm-basic', qty: 1, paid_qty: 0, note: '' }] }
  ], log)
  const res = await sendPaymentOp(sb, { client_ref: 'pay-x2', kind: 'payment', payload: localPayPayload('ref-exacte') })
  assert.equal(res.ok, true)
  assert.equal(log[0].args.p_order, 'srv-exacte')
  assert.deepEqual(log[0].args.p_items, [{ item_id: 'line-exacte', qty: 1, takeaway: false }])
})

test('paiement local : commande exacte fermée -> conflit, jamais autre commande', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-x3', payload: localPayPayload('ref-fermee') })
  const log = []
  const sb = fakeSb([
    { id: 'srv-autre', client_ref: 'autre-ref', table_code: 'S1', status: 'attente', closed_at: null,
      items: [{ id: 'line-autre', menu_item_id: 'm-basic', qty: 1, paid_qty: 0, note: '' }] },
    { id: 'srv-fermee', client_ref: 'ref-fermee', table_code: 'S1', status: 'servi', closed_at: '2026-12-20T18:00:00Z',
      items: [{ id: 'line-fermee', menu_item_id: 'm-basic', qty: 1, paid_qty: 1, note: '' }] }
  ], log)
  const [entry] = await listGeneric()
  const res = await sendPaymentOp(sb, entry)
  assert.equal(res.ok, false)
  assert.equal(res.conflict, true)
  assert.equal(log.length, 0, 'aucune RPC : ni la fermée, ni l’autre commande')
  const rows = await listGeneric()
  assert.equal(rows.length, 1, 'gardé en file, jamais supprimé')
  assert.equal(rows[0].conflict, true, 'marqué en conflit, visible')
  await clearQueue()
})

test('paiement local : unités déjà payées dans SA commande -> conflit, pas de re-paiement', async () => {
  const log = []
  const sb = fakeSb([
    { id: 'srv-exacte', client_ref: 'ref-exacte', table_code: 'S1', status: 'attente', closed_at: null,
      items: [{ id: 'line-exacte', menu_item_id: 'm-basic', qty: 1, paid_qty: 1, note: '' }] }
  ], log)
  const res = await sendPaymentOp(sb, {
    client_ref: 'pay-x4', kind: 'payment',
    payload: localPayPayload('ref-exacte', { resolvedOrderId: 'srv-exacte' })
  })
  assert.equal(res.ok, false)
  assert.equal(res.conflict, true)
  assert.equal(log.length, 0)
})

test('file : commande en échec -> paiement et ajout restent en file, aucun envoi', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'order', client_ref: 'ord-dep-1', payload: { type: 'new', tableCode: 'S1', items: [basic] } })
  await enqueueGeneric({ kind: 'order', client_ref: 'add-dep-1', payload: { type: 'add', tableCode: 'S1', orderId: 'local-ord-dep-1', items: [basic] } })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-dep-1', payload: localPayPayload('ord-dep-1', { dependencyClientRefs: ['ord-dep-1', 'add-dep-1'] }) })
  const sent = []
  const r = await flushGeneric(async e => {
    sent.push(e.client_ref)
    return { ok: false, status: 500 } // la commande ne se synchronise pas
  }, { force: true })
  assert.deepEqual(sent, ['ord-dep-1'], 'seule la commande est tentée')
  assert.equal(r.waiting, 2, 'ajout + paiement en attente de dépendance')
  assert.equal(r.remaining, 3, 'rien de perdu')
  const rows = await listGeneric()
  assert.equal(rows.find(x => x.client_ref === 'pay-dep-1').tries, 0, 'aucun essai consommé par le paiement')
  assert.equal(rows.find(x => x.client_ref === 'add-dep-1').tries, 0)
  await clearQueue()
})

test('file : commande refusée (400) -> paiement reste en file, jamais envoyé', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'order', client_ref: 'ord-dep-2', payload: { type: 'new', tableCode: 'S1', items: [basic] } })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-dep-2', payload: localPayPayload('ord-dep-2') })
  const sent = []
  const r = await flushGeneric(async e => {
    sent.push(e.client_ref)
    return { ok: false, status: 400 }
  }, { force: true })
  assert.deepEqual(sent, ['ord-dep-2'])
  assert.equal(r.rejected, 1)
  assert.equal(r.waiting, 1)
  assert.deepEqual((await listGeneric()).map(x => x.client_ref), ['pay-dep-2'], 'paiement conservé')
  await clearQueue()
})

test('file : commande synchronisée -> id serveur exact réécrit dans ajout + paiement', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'order', client_ref: 'ord-dep-3', payload: { type: 'new', tableCode: 'S1', items: [basic] } })
  await enqueueGeneric({ kind: 'order', client_ref: 'add-dep-3', payload: { type: 'add', tableCode: 'S1', orderId: 'local-ord-dep-3', items: [basic] } })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-dep-3', payload: localPayPayload('ord-dep-3', { dependencyClientRefs: ['ord-dep-3', 'add-dep-3'] }) })
  const seen = []
  const r = await flushGeneric(async e => {
    seen.push({ ref: e.client_ref, payload: { ...e.payload } })
    if (e.client_ref === 'ord-dep-3') return { ok: true, status: 200, orderId: 'srv-dep-3' }
    if (e.client_ref === 'add-dep-3') return { ok: true, status: 200, orderId: e.payload.orderId }
    return { ok: true, status: 200 }
  }, { force: true })
  assert.equal(r.sent, 3)
  assert.equal(r.remaining, 0)
  const add = seen.find(x => x.ref === 'add-dep-3')
  assert.equal(add.payload.orderId, 'srv-dep-3', 'ajout réécrit sur l’id serveur exact')
  const pay = seen.find(x => x.ref === 'pay-dep-3')
  assert.equal(pay.payload.resolvedOrderId, 'srv-dep-3', 'paiement résolu sur l’id serveur exact')
  assert.equal(pay.payload.orderId, 'srv-dep-3')
  await clearQueue()
})

test('dépendances : extraction depuis orderClientRef, items locaux, dependencyClientRefs', () => {
  const entry = {
    client_ref: 'pay-dep-4', kind: 'payment',
    payload: {
      orderId: 'local-ord-a', orderClientRef: 'ord-a',
      dependencyClientRefs: ['add-a'],
      items: [{ id: 'local-ord-a-0' }, { id: 'local-add-a-1' }, { id: 'srv-line' }]
    }
  }
  assert.deepEqual(dependencyRefsOf(entry).sort(), ['add-a', 'ord-a'])
  assert.deepEqual(
    paymentDependencyRefs(entry.payload.items, [{ client_ref: 'ord-a' }, { client_ref: 'add-a' }]).sort(),
    ['add-a', 'ord-a']
  )
  // Annuler la commande locale retire aussi ses paiements dépendants.
  const refs = cancelLocalOrderRefs([
    { client_ref: 'ord-a', kind: 'order', payload: {} },
    { client_ref: 'pay-dep-4', kind: 'payment', payload: entry.payload },
    { client_ref: 'autre', kind: 'payment', payload: { orderId: 'srv-9', items: [] } }
  ], 'local-ord-a')
  assert.deepEqual(refs.sort(), ['ord-a', 'pay-dep-4'])
})

test('pos-send : p_created_at = heure de création locale', async () => {
  const calls = []
  const sb = { rpc: async (fn, args) => { calls.push({ fn, args }); return { data: fn === 'staff_place_order' ? 'srv-1' : [], error: null } } }
  const created = Date.parse('2026-12-20T15:50:00.000Z')
  const res = await sendPosOrderOp(sb, {
    client_ref: 'ord-time', kind: 'order', tries: 2, created_at: created,
    payload: { type: 'new', tableCode: 'S1', items: [basic], note: null }
  })
  assert.equal(res.ok, true)
  const place = calls.find(c => c.fn === 'staff_place_order')
  assert.equal(place.args.p_created_at, '2026-12-20T15:50:00.000Z', 'période de la prise de commande, pas de la synchro')
})

test('pos-send ajout : orderId serveur -> staff_add_items_to_order exact, pas de fusion', async () => {
  const calls = []
  const sb = { rpc: async (fn, args) => { calls.push({ fn, args }); return { data: fn === 'staff_add_items_to_order' ? args.p_order : [], error: null } } }
  const res = await sendPosOrderOp(sb, {
    client_ref: 'add-exact', kind: 'order', tries: 0, created_at: Date.now(),
    payload: { type: 'add', tableCode: 'S1', orderId: 'srv-exacte', orderStatus: 'attente', items: [basic], note: null }
  })
  assert.equal(res.ok, true)
  assert.equal(res.orderId, 'srv-exacte')
  const add = calls.find(c => c.fn === 'staff_add_items_to_order')
  assert.deepEqual(Object.keys(add.args).sort(), ['p_client_ref', 'p_items', 'p_order'])
  assert.equal(add.args.p_order, 'srv-exacte')
  assert.equal(add.args.p_client_ref, 'add-exact')
  assert.ok(!calls.some(c => c.fn === 'staff_place_order'), 'jamais staff_place_order (fusion par table) pour un ajout')
})

test('pos-send ajout : sans orderId serveur -> file, résolution seule, aucun ajout deviné', async () => {
  const calls = []
  const sb = { rpc: async (fn, args) => { calls.push({ fn, args }); return { data: null, error: null } } }
  for (const orderId of ['local-ord-a', null, undefined]) {
    const res = await sendPosOrderOp(sb, {
      client_ref: 'add-wait', kind: 'order', tries: 0,
      payload: { type: 'add', tableCode: 'S1', orderId, items: [basic], note: null }
    })
    assert.equal(res.ok, false)
    assert.equal(res.status, 500)
    assert.equal(res.waiting, true)
  }
  // 20/12 c : l'orderId local tente la résolution exacte par client_ref
  // (staff_resolve_offline_order, réponse null ici = pas synchronisée) ;
  // sans identité du tout, aucun appel. Jamais staff_add_items_to_order
  // ni staff_place_order (fusion par table) tant que ce n'est pas résolu.
  assert.deepEqual(calls.map(c => c.fn), ['staff_resolve_offline_order'])
  assert.equal(calls[0].args.p_client_ref, 'ord-a')
})

test('déstockage : rejoué au renvoi (tries > 0), échec réseau -> entrée gardée', async () => {
  const calls = []
  let deductFails = true
  const sb = {
    rpc: async (fn, args) => {
      calls.push(fn)
      if (fn === 'staff_place_order') return { data: 'srv-stock', error: null }
      if (fn === 'staff_deduct_recipe') {
        if (deductFails) return { data: null, error: { message: 'Failed to fetch' } }
        return { data: [], error: null }
      }
      return { data: [], error: null }
    }
  }
  const entry = {
    client_ref: 'ord-stock', kind: 'order', tries: 3, created_at: Date.now(),
    payload: { type: 'new', tableCode: 'S1', items: [basic], note: null }
  }
  const first = await sendPosOrderOp(sb, entry)
  assert.equal(first.ok, false, 'déstockage en échec réseau : pas un succès complet')
  assert.equal(first.stockPending, true)
  assert.equal(first.orderId, 'srv-stock', 'id livré aux dépendants malgré le déstockage en attente')
  deductFails = false
  const retry = await sendPosOrderOp(sb, { ...entry, tries: 4 })
  assert.equal(retry.ok, true)
  assert.equal(calls.filter(f => f === 'staff_deduct_recipe').length, 2,
    'déstockage tenté à chaque envoi, renvois compris (idempotent supposé)')
})

test('dépense/plat : direct puis file avec le même client_ref = pas de doublon', async () => {
  // Simulation : insert direct réussi (réponse perdue) avec client_ref X,
  // puis synchro de l’entrée en file portant le même X -> upsert, 1 ligne.
  const tables = { expenses: new Map(), menu_items: new Map() }
  const fake = {
    from: table => ({
      upsert: async (row, opts) => {
        assert.equal(opts.onConflict, 'client_ref')
        const existing = [...tables[table].values()].find(r => r.client_ref === row.client_ref)
        if (!existing) tables[table].set(row.client_ref, { ...row })
        return { error: null }
      }
    }),
    rpc: async () => ({ data: null, error: null })
  }
  tables.expenses.set('exp-direct', { label: 'Gaz', amount: 500, client_ref: 'exp-direct' })
  tables.menu_items.set('dish-direct', { name: 'Jus', client_ref: 'dish-direct' })
  const r1 = await sendMutationOp(fake, { client_ref: 'exp-direct', kind: 'expense', payload: { label: 'Gaz', amount: 500 } })
  const r2 = await sendMutationOp(fake, {
    client_ref: 'dish-direct', kind: 'dish_save',
    payload: { name: 'Jus', description: '', category_slug: 'jus', price: 100, image_url: null }
  })
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(tables.expenses.size, 1, 'une seule dépense')
  assert.equal(tables.menu_items.size, 1, 'un seul plat')
  // Overlay : pas de doublon d’affichage si la base connaît déjà le client_ref.
  assert.equal(applyExpenseOverlay([{ id: 'e1', n: 'Gaz', p: 500, t: 1, clientRef: 'exp-direct' }],
    { label: 'Gaz', amount: 500 }, 'exp-direct').length, 1)
  assert.equal(applyDishSaveOverlay([{ id: 'd1', name: 'Jus', clientRef: 'dish-direct' }],
    { name: 'Jus', category_slug: 'jus', price: 100 }, 'dish-direct').length, 1)
  // PosProvider : le même client_ref part en direct (fn(clientRef)) et en file.
  const src = readFileSync(new URL('../components/pos/PosProvider.js', import.meta.url), 'utf8')
  assert.ok(src.includes('const direct = fn(clientRef)'), 'client_ref tiré avant l’essai direct')
  assert.ok(src.includes('enqueueGeneric({ kind, client_ref: clientRef, payload })'), 'même client_ref en file')
  assert.ok(src.includes("sb.from('expenses').insert({ label, amount: Number(amount), client_ref: clientRef })"))
  assert.ok(src.includes('sb.from(\'menu_items\').insert({ ...row, client_ref: clientRef })'))
})

test('overlay paiement : order.paid à jour, identité résolue reconnue', () => {
  const order = {
    id: 'srv-1', subtotal: 360, paid: 180,
    items: [{ id: 'l1', price: 180, qty: 2, paidQty: 1, paidMethods: ['especes'], takeawayFlags: [false], note: '' }],
    pays: [{ amt: 180, op: 'Espèces', ph: '', by: 'Néné', t: 1 }]
  }
  const entry = {
    client_ref: 'pay-ov-paid', kind: 'payment', created_at: 2,
    payload: {
      orderId: 'local-ord-a', orderClientRef: 'ord-a', resolvedOrderId: 'srv-1',
      items: [{ id: 'local-ord-a-0', qty: 1 }],
      payments: [{ method: 'bankily', amount: 180 }]
    }
  }
  // La commande affichée est déjà la version serveur (id résolu) et la
  // ligne locale n’y est pas : paid/pays comptent quand même.
  const over = applyPaymentOverlay(order, entry)
  assert.equal(over.paid, 360)
  assert.equal(over.subtotal - over.paid, 0, 'reste juste via subtotal - paid')
  assert.equal(order.paid, 180, 'originale non mutée')
})

test('erreur IndexedDB : listGeneric lève, flush n’envoie/supprime rien', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'order', client_ref: 'ord-idb', payload: { type: 'new', tableCode: 'S1', items: [basic] } })
  const realIDB = globalThis.indexedDB
  globalThis.indexedDB = { open: () => { throw new Error('IndexedDB en panne') } }
  try {
    await assert.rejects(() => listGeneric(), 'pas de [] silencieux qui effacerait l’écran')
    let sendCalled = 0
    const r = await flushGeneric(async () => { sendCalled += 1; return { ok: true, status: 200 } }, { force: true })
    assert.equal(sendCalled, 0)
    assert.equal(r.storageError, true)
    assert.equal(r.remaining, null, 'inconnu : l’affichage actuel doit être conservé')
  } finally {
    globalThis.indexedDB = realIDB
  }
  assert.equal((await listGeneric()).length, 1, 'entrée toujours là après la panne')
  await clearQueue()
  // PosProvider conserve l’affichage : refreshPending ne vide pas sur erreur.
  const src = readFileSync(new URL('../components/pos/PosProvider.js', import.meta.url), 'utf8')
  assert.ok(src.includes('GARDE l\'affichage actuel'))
})

test('chargement : commandes ouvertes toujours + 30 j, dépenses limite relevée', () => {
  const recent = [
    { id: 'r1', opened_at: '2026-12-20T10:00:00Z', closed_at: '2026-12-20T11:00:00Z' },
    { id: 'open-recent', opened_at: '2026-12-19T10:00:00Z', closed_at: null }
  ]
  const open = [
    { id: 'open-recent', opened_at: '2026-12-19T10:00:00Z', closed_at: null },
    { id: 'open-vieille', opened_at: '2026-10-01T10:00:00Z', closed_at: null }
  ]
  const merged = mergeLoadedOrders(recent, open)
  assert.deepEqual(merged.map(o => o.id), ['r1', 'open-recent', 'open-vieille'],
    'ouverte de plus de 30 jours conservée, dédupliquée, triée')
  assert.ok(EXPENSES_LOAD_LIMIT >= 2000, 'limite dépenses relevée (était 200)')
  const src = readFileSync(new URL('../components/pos/PosProvider.js', import.meta.url), 'utf8')
  assert.ok(src.includes(".is('closed_at', null)"), 'lecture des ouvertes sans borne de date')
  assert.ok(src.includes('EXPENSES_LOAD_LIMIT'), 'limite dépenses utilisée au chargement')
  assert.ok(src.includes('expensesTruncated'), 'avertissement si limite atteinte')
})

test('stock hors-ligne : toujours exclu, jamais en file, jamais envoyé', async () => {
  await clearQueue()
  await assert.rejects(
    () => enqueueGeneric({ kind: 'stock_move', client_ref: 'stk-x', payload: { qty: 1 } }),
    /refusé hors-ligne/
  )
  await assert.rejects(
    () => enqueueGeneric({ kind: 'pay_whole', client_ref: 'pw-x', payload: {} }),
    /refusé hors-ligne/
  )
  const calls = []
  const fake = { rpc: async fn => { calls.push(fn); return { data: null, error: null } }, from: () => { throw new Error('ne doit pas être appelé') } }
  for (const kind of ['stock_move', 'stock_in', 'stock_out', 'stock_use', 'stock_count', 'deduct_recipe', 'pay_whole']) {
    const res = await sendMutationOp(fake, { client_ref: 'stk-' + kind, kind, payload: {} })
    assert.equal(res.ok, false, kind)
    assert.equal(res.refused, true, kind)
    assert.equal(res.status, 500, kind + ' : gardé visible, pas supprimé')
  }
  assert.deepEqual(calls, [], 'aucune RPC de stock')
  assert.equal((await listGeneric()).length, 0)
})
