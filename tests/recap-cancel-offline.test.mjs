// Corrections sûres 20/12 : commande récap exclue des chiffres,
// récap tickets à l'heure de Nouakchott, Inventaire coupé à 16 h,
// annulation hors-ligne commande + produit sans orphelin.
// Lancer : TZ=Europe/Berlin node --experimental-detect-module --test tests/recap-cancel-offline.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
register('./loader.mjs', import.meta.url)
const { isRecapOrder, countedOrders, recapWindow } = await import('../lib/config.js')
const { SOLD_SPLIT_HOUR, soldToday } = await import('../lib/assistant.js')
const { cancelLocalOrderRefs, setLocalItemQtyPayload, mergePendingOrders } = await import('../lib/offline/pending-orders.js')
const { applyCancelOverlay, applyItemQtyOverlay } = await import('../lib/offline/overlay-mutations.js')

const recap = { id: 'r1', note: 'Recap soir 16h-6h du 20/12/2026 - 8 commandes', status: 'attente', closed: false, t: Date.UTC(2026, 11, 20, 17), items: [{ name: 'Menu Basic', qty: 8, price: 180 }], pays: [] }
const real = { id: 'o1', note: '', status: 'attente', closed: false, t: Date.UTC(2026, 11, 20, 17), items: [{ name: 'Menu Basic', qty: 1, price: 180 }], pays: [] }

test('commande récap reconnue et exclue des chiffres', () => {
  assert.equal(isRecapOrder(recap), true)
  assert.equal(isRecapOrder({ note: 'Réimpression du soir' }), false)
  assert.equal(isRecapOrder(real), false)
  assert.deepEqual(countedOrders([real, recap]).map(o => o.id), ['o1'])
})

test('récap tickets : fenêtres UTC Nouakchott, fuseau appareil ignoré', () => {
  assert.deepEqual(recapWindow(2026, 11, 20, 'matin'), { start: Date.UTC(2026, 11, 20, 7), end: Date.UTC(2026, 11, 20, 16) })
  assert.deepEqual(recapWindow(2026, 11, 20, 'soir'), { start: Date.UTC(2026, 11, 20, 16), end: Date.UTC(2026, 11, 21, 6) })
})

test('inventaire : coupure 16 h et récap exclu', () => {
  assert.equal(SOLD_SPLIT_HOUR, 16)
  const now = Date.UTC(2026, 11, 20, 18)
  const at15 = { ...real, id: 'a', t: Date.UTC(2026, 11, 20, 15), items: [{ name: 'Café', qty: 2, price: 50 }] }
  const at16 = { ...real, id: 'b', t: Date.UTC(2026, 11, 20, 16), items: [{ name: 'Café', qty: 3, price: 50 }] }
  const { rows, orderCount } = soldToday([at15, at16, recap], now)
  assert.equal(orderCount, 2)
  assert.deepEqual(rows.map(r => [r.name, r.matin, r.soir]), [['Café', 2, 3]])
})

test('annuler une commande en file retire aussi paiements et ajouts, sans toucher aux autres', () => {
  const entries = [
    { client_ref: 'ref-1', kind: 'order', payload: { type: 'new', items: [{}] } },
    { client_ref: 'ref-2', kind: 'order', payload: { type: 'add', orderId: 'local-ref-1', items: [{}] } },
    { client_ref: 'pay-1', kind: 'payment', payload: { orderId: 'local-ref-1', orderClientRef: 'ref-1' } },
    { client_ref: 'mut-1', kind: 'item_qty', payload: { itemId: 'local-ref-1-0', qty: 0 } },
    { client_ref: 'other', kind: 'order', payload: { type: 'new', items: [{}] } },
    { client_ref: 'pay-2', kind: 'payment', payload: { orderId: 'srv-9' } }
  ]
  assert.deepEqual(cancelLocalOrderRefs(entries, 'local-ref-1').sort(), ['mut-1', 'pay-1', 'ref-1', 'ref-2'])
  assert.deepEqual(cancelLocalOrderRefs(entries, 'srv-9'), [])
})

test('annuler un produit en file : quantité absolue, dernier article = entrée vide', () => {
  const entry = { client_ref: 'ref-1', kind: 'order', payload: { type: 'new', items: [
    { menu_item_id: 'm1', name: 'Menu Basic', qty: 2, price: 180 },
    { menu_item_id: 'm2', name: 'Menu Premium', qty: 1, price: 350 }
  ] } }
  const p1 = setLocalItemQtyPayload(entry, 'local-ref-1-0', 1)
  assert.equal(p1.items[0].qty, 1)
  assert.equal(p1.items.length, 2)
  const p2 = setLocalItemQtyPayload(entry, 'local-ref-1-1', 0)
  assert.deepEqual(p2.items.map(i => i.name), ['Menu Basic'])
  const single = { client_ref: 'ref-9', kind: 'order', payload: { items: [{ name: 'Café', qty: 1 }] } }
  assert.equal(setLocalItemQtyPayload(single, 'local-ref-9-0', 0), null)
  assert.equal(setLocalItemQtyPayload(entry, 'local-autre-0', 0), undefined)
  // L'écran suit : la commande locale fusionnée perd l'article annulé.
  const shown = mergePendingOrders([], [{ ...entry, payload: p2, created_at: Date.now() }], {})
  assert.equal(shown[0].subtotal, 360)
})

test('annulation serveur hors-ligne : overlay retire commande et produit', () => {
  const orders = [{ id: 'srv-1', subtotal: 530, items: [
    { id: 'i1', name: 'Menu Basic', qty: 1, price: 180 },
    { id: 'i2', name: 'Menu Premium', qty: 1, price: 350 }
  ] }]
  assert.deepEqual(applyCancelOverlay(orders, { orderId: 'srv-1' }), [])
  const after = applyItemQtyOverlay(orders, { itemId: 'i2', qty: 0 })
  assert.deepEqual(after[0].items.map(i => i.id), ['i1'])
  assert.equal(after[0].subtotal, 180)
})
