// Commandes hors-ligne visibles + payables (Eod, 20/12) :
// fusion file -> Commandes/Liste paiement, overlay paiement,
// résolution des lignes serveur à la synchro, sans doublon.
// Lancer : node --experimental-detect-module --test tests/offline-pending-orders.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
register('./loader.mjs', import.meta.url)
import 'fake-indexeddb/auto'
const { mergePendingOrders } = await import('../lib/offline/pending-orders.js')
const { applyPaymentOverlays } = await import('../lib/offline/overlay.js')
const { sendPaymentOp } = await import('../lib/offline/pay-send.js')
const { enqueueGeneric, flushGeneric, listGeneric } = await import('../lib/offline/outbox-generic.js')
const { tot, rest } = await import('../lib/config.js')

const entry = (ref, items, extra = {}) => ({
  client_ref: ref, kind: 'order', created_at: Date.now(),
  payload: { type: 'new', tableCode: 'S1', tableLabel: 'Table 1', items, ...extra }
})
const basic = { menu_item_id: 'm-basic', qty: 1, note: null, name: 'Menu Basic', price: 180 }
const premium = { menu_item_id: 'm-premium', qty: 2, note: null, name: 'Menu Premium', price: 350 }

test('commande en file = commande affichée avec total, période du soir', () => {
  const [o] = mergePendingOrders([], [entry('aaaa1111', [basic, premium])], { staffName: 'Serveuse 1' })
  assert.equal(o.table, 'Table 1')
  assert.equal(o.by, 'Serveuse 1')
  assert.equal(tot(o), 880)
  assert.equal(o.subtotal, 880)
  assert.ok(o.pendingCode.startsWith('H-'))
  assert.equal(o.closed, false)
})

test('paiement hors-ligne sur commande locale : overlay payé, reste juste', () => {
  const [o] = mergePendingOrders([], [entry('bbbb2222', [basic, premium])], {})
  const pay = { client_ref: 'pay1', kind: 'payment', created_at: Date.now(), payload: {
    orderId: o.id, orderClientRef: 'bbbb2222', tableCode: 'S1',
    items: [{ id: o.items[0].id, menu_item_id: 'm-basic', note: '', qty: 1, name: 'Menu Basic', price: 180 }],
    payments: [{ method: 'especes', amount: 180 }]
  } }
  const [shown] = [applyPaymentOverlays(o, [pay])]
  assert.equal(shown.items[0].paidQty, 1)
  assert.equal(rest(shown), 700)
})

test('ajout en file fusionne dans la commande serveur connue', () => {
  const server = [{ id: 'srv1', table: 'Table 1', tableCode: 'S1', items: [{ id: 'i1', menu_item_id: 'm-basic', name: 'Menu Basic', price: 180, qty: 1, paidQty: 0, note: '' }], pays: [], subtotal: 180, closed: false, t: Date.now() }]
  const add = entry('cccc3333', [premium], { type: 'add', orderId: 'srv1' })
  const [o] = mergePendingOrders(server, [add], {})
  assert.equal(o.items.length, 2)
  assert.equal(o.subtotal, 880)
})

// Faux serveur : la lecture filtre par la colonne demandée (id ou
// client_ref exacts) — jamais par table.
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

test('synchro paiement local : retrouve les vraies lignes serveur', async () => {
  const log = []
  const sb = fakeSb([{ id: 'srv9', client_ref: 'dddd4444', table_code: 'S1', status: 'attente', closed_at: null, items: [
    { id: 'line1', menu_item_id: 'm-basic', qty: 1, paid_qty: 0, note: '' },
    { id: 'line2', menu_item_id: 'm-premium', qty: 2, paid_qty: 0, note: '' }
  ] }], log)
  const res = await sendPaymentOp(sb, { client_ref: 'pay9', kind: 'payment', payload: {
    orderId: 'local-dddd4444', orderClientRef: 'dddd4444', tableCode: 'S1',
    items: [{ id: 'local-dddd4444-0', menu_item_id: 'm-basic', note: '', qty: 1 }],
    payments: [{ method: 'especes', amount: 180 }]
  } })
  assert.equal(res.ok, true)
  assert.equal(log[0].args.p_order, 'srv9')
  assert.deepEqual(log[0].args.p_items, [{ item_id: 'line1', qty: 1, takeaway: false }])
})

test('commande pas encore synchronisée : paiement gardé en file (500, jamais 400)', async () => {
  const sb = fakeSb([], [])
  const res = await sendPaymentOp(sb, { client_ref: 'pay10', kind: 'payment', payload: {
    orderId: 'local-eeee5555', orderClientRef: 'eeee5555', tableCode: 'S1',
    items: [{ id: 'local-eeee5555-0', menu_item_id: 'm-basic', note: '', qty: 1 }],
    payments: [{ method: 'especes', amount: 180 }]
  } })
  assert.equal(res.ok, false)
  assert.equal(res.status, 500)
})

test('file complète : commande puis paiement partent dans l’ordre, une fois', async () => {
  await enqueueGeneric({ kind: 'order', client_ref: 'ord-full-1', payload: { type: 'new', tableCode: 'S1', items: [basic] } })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-full-1', payload: {
    orderId: 'local-ord-full-1', orderClientRef: 'ord-full-1', tableCode: 'S1',
    items: [{ id: 'local-ord-full-1-0', menu_item_id: 'm-basic', note: '', qty: 1 }],
    payments: [{ method: 'bankily', amount: 180 }]
  } })
  const sent = []
  const log = []
  const sb = fakeSb([{ id: 'srvFull', client_ref: 'ord-full-1', table_code: 'S1', status: 'attente', closed_at: null, items: [
    { id: 'lineFull', menu_item_id: 'm-basic', qty: 1, paid_qty: 0, note: '' }
  ] }], log)
  const r = await flushGeneric(async e => {
    sent.push(e.kind)
    if (e.kind === 'order') return { ok: true, status: 200, orderId: 'srvFull' }
    return sendPaymentOp(sb, e)
  }, { force: true })
  assert.deepEqual(sent, ['order', 'payment'])
  assert.equal(r.remaining, 0)
  assert.equal((await listGeneric()).length, 0)
  assert.equal(log[0].args.p_items[0].item_id, 'lineFull')
})
