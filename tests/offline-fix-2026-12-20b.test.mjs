// Correctifs 20/12/2026 (b) — concurrence et gardes, domaine hors-ligne :
//  1. pending-orders : dédup par clientRef (entrée lue deux fois,
//     commande déjà synchronisée sous le même clientRef, ajout en double).
//  2. Overlay paiement : dédup par clientRef, doublons d'articles cumulés
//     et plafonnés à la quantité de la ligne.
//  3. flushGeneric : un seul flush à la fois (appels concurrents
//     sérialisés, chaque entrée envoyée une fois) ; les entrées en
//     conflit ne sont plus retentées.
//  4. Paiement d'une commande locale FUSIONNÉE : résolution exacte par
//     staff_resolve_offline_order ; orphelin -> conflit abandonable
//     (jamais waiting éternel) ; repli table + jour de service borné
//     si le RPC n'est pas encore déployé ; dépendance encore en file
//     -> waiting légitime.
//  5. mutation-send : commande fermée / produit déjà payé = validation
//     (400, retirée) ; refus serveur « Non autorisé » = gardée (500).
//  6. SQL b : garde-fous présents dans le fichier (pas de Postgres ici :
//     vérification statique des verrous/cumuls/bornes).
// Lancer : node --experimental-detect-module --test tests/offline-fix-2026-12-20b.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { readFileSync } from 'node:fs'
register('./loader.mjs', import.meta.url)
import 'fake-indexeddb/auto'

const { enqueueGeneric, flushGeneric, listGeneric, removeGeneric, updateGeneric } =
  await import('../lib/offline/outbox-generic.js')
const { mergePendingOrders } = await import('../lib/offline/pending-orders.js')
const { applyPaymentOverlays } = await import('../lib/offline/overlay.js')
const { sendPaymentOp, serviceWindowOf } = await import('../lib/offline/pay-send.js')
const { sendMutationOp } = await import('../lib/offline/mutation-send.js')

async function clearQueue() {
  for (const row of await listGeneric()) await removeGeneric(row.client_ref)
}

const basic = { menu_item_id: 'm-basic', qty: 1, note: null, name: 'Menu Basic', price: 180 }
const orderEntry = (ref, extra = {}) => ({
  client_ref: ref, kind: 'order', created_at: Date.now(),
  payload: { type: 'new', tableCode: 'S1', tableLabel: 'Table 1', items: [basic], ...extra }
})

// ---------------------------------------------------------------- pending
test('pending-orders : même clientRef deux fois = une seule commande affichée', () => {
  const e = orderEntry('dup-ref-1')
  const out = mergePendingOrders([], [e, { ...e }, e], {})
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'local-dup-ref-1')
})

test('pending-orders : commande serveur déjà synchronisée (clientRef) pas réaffichée en local', () => {
  const server = [{
    id: 'srv-1', clientRef: 'sync-ref-1', table: 'Table 1', tableCode: 'S1',
    items: [{ id: 'i1', menu_item_id: 'm-basic', name: 'Menu Basic', price: 180, qty: 1, paidQty: 0, note: '' }],
    pays: [], subtotal: 180, closed: false, t: Date.now()
  }]
  const out = mergePendingOrders(server, [orderEntry('sync-ref-1')], {})
  assert.equal(out.length, 1, 'pas de doublon local à côté de la vraie commande')
  assert.equal(out[0].id, 'srv-1')
})

test('pending-orders : ajout en double ne double pas les articles', () => {
  const server = [{
    id: 'srv-2', table: 'Table 1', tableCode: 'S1',
    items: [{ id: 'i1', menu_item_id: 'm-basic', name: 'Menu Basic', price: 180, qty: 1, paidQty: 0, note: '' }],
    pays: [], subtotal: 180, closed: false, t: Date.now()
  }]
  const add = orderEntry('add-dup-1', { type: 'add', orderId: 'srv-2' })
  const out = mergePendingOrders(server, [add, { ...add }], {})
  assert.equal(out[0].items.length, 2, '1 serveur + 1 ajout, pas 3')
  assert.equal(out[0].subtotal, 360)
})

// ---------------------------------------------------------------- overlay
test('overlay paiement : entrée en double appliquée une fois, articles cumulés plafonnés', () => {
  const order = {
    id: 'srv-ov', tableCode: 'S1', subtotal: 360, paid: 0, pays: [],
    items: [{ id: 'line-ov', menu_item_id: 'm-basic', name: 'Menu Basic', price: 180, qty: 2, paidQty: 0, paidMethods: [], takeawayFlags: [], note: '' }]
  }
  const pay = {
    client_ref: 'pay-ov-1', kind: 'payment', created_at: Date.now(),
    payload: {
      orderId: 'srv-ov',
      // Doublon de la même ligne : 2 + 2 sur une ligne de 2.
      items: [{ id: 'line-ov', qty: 2 }, { id: 'line-ov', qty: 2 }],
      payments: [{ method: 'especes', amount: 360 }]
    }
  }
  const shown = applyPaymentOverlays(order, [pay, { ...pay }, pay])
  assert.equal(shown.items[0].paidQty, 2, 'jamais plus que la quantité de la ligne')
  assert.equal(shown.items[0].paidMethods.length, 2)
  assert.equal(shown.pays.length, 1, 'un seul encaissement affiché')
  assert.equal(shown.paid, 360, 'pas de double comptage')
})

// ------------------------------------------------------------------- flush
test('flushGeneric : appels concurrents sérialisés, chaque entrée envoyée une fois', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'expense', client_ref: 'flush-a', payload: { label: 'A', amount: 1 } })
  await enqueueGeneric({ kind: 'expense', client_ref: 'flush-b', payload: { label: 'B', amount: 2 } })
  let concurrent = 0
  let maxConcurrent = 0
  const sentRefs = []
  const send = async e => {
    concurrent += 1
    maxConcurrent = Math.max(maxConcurrent, concurrent)
    await new Promise(r => setTimeout(r, 30))
    sentRefs.push(e.client_ref)
    concurrent -= 1
    return { ok: true, status: 200 }
  }
  const results = await Promise.all([
    flushGeneric(send, { force: true }),
    flushGeneric(send, { force: true }),
    flushGeneric(send, { force: true })
  ])
  assert.equal(maxConcurrent, 1, 'un seul envoi à la fois')
  assert.deepEqual(sentRefs.sort(), ['flush-a', 'flush-b'], 'chaque entrée une seule fois')
  assert.equal(results.reduce((a, r) => a + r.sent, 0), 2)
  assert.equal((await listGeneric()).length, 0)
  await clearQueue()
})

test('flushGeneric : entrée en conflit jamais retentée, gardée en file', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-conf-b', payload: { orderId: 'srv-x', items: [], payments: [] } })
  await updateGeneric('pay-conf-b', { conflict: true, conflictDetail: 'Produit déjà payé' })
  let calls = 0
  const r = await flushGeneric(async () => { calls += 1; return { ok: true, status: 200 } }, { force: true })
  assert.equal(calls, 0, 'aucun renvoi du paiement en conflit')
  assert.equal(r.sent, 0)
  assert.equal(r.failed, 0, 'aucun essai consommé')
  assert.equal(r.waiting, 1)
  assert.equal(r.remaining, 1, 'gardée pour abandon manuel')
  await clearQueue()
})

// ------------------------------------------------- paiement commande locale
const localPay = (ref, extra = {}) => ({
  orderId: 'local-' + ref,
  orderClientRef: ref,
  tableCode: 'S1',
  tableLabel: 'Table 1',
  items: [{ id: `local-${ref}-0`, menu_item_id: 'm-basic', note: '', qty: 1, name: 'Menu Basic', price: 180 }],
  payments: [{ method: 'especes', amount: 180 }],
  ...extra
})

/** Faux serveur : v_orders_full filtrée par la colonne demandée, RPC journalisées. */
const fakeSb = (serverOrders, rpcImpl, log) => ({
  from: () => ({
    select: () => ({
      eq: (col, val) => ({
        limit: async n => ({ data: serverOrders.filter(o => o[col] === val).slice(0, n), error: null })
      })
    })
  }),
  rpc: async (fn, args) => { log.push({ fn, args }); return rpcImpl(fn, args) }
})

const mergedOrder = {
  id: 'srv-merged', client_ref: 'ref-commande-creee', table_code: 'S1',
  status: 'attente', closed_at: null, opened_at: '2026-12-20T17:00:00Z',
  items: [{ id: 'line-merged', menu_item_id: 'm-basic', qty: 3, paid_qty: 1, note: '' }]
}

test('paiement fusionné : résolution exacte par staff_resolve_offline_order', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-merged-1', payload: localPay('ref-locale-fusionnee') })
  const log = []
  const sb = fakeSb([mergedOrder], async fn => {
    if (fn === 'staff_resolve_offline_order') return { data: 'srv-merged', error: null }
    return { data: { paid: 360, left: 180 }, error: null }
  }, log)
  const [entry] = await listGeneric()
  const res = await sendPaymentOp(sb, entry)
  assert.equal(res.ok, true, 'le paiement part, plus de waiting éternel')
  const pay = log.find(c => c.fn === 'staff_pay_items')
  assert.equal(pay.args.p_order, 'srv-merged')
  assert.deepEqual(pay.args.p_items, [{ item_id: 'line-merged', qty: 1, takeaway: false }])
  await clearQueue()
})

test('paiement orphelin : commande jamais synchronisée -> conflit abandonable', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-orphan-1', payload: localPay('ref-orpheline') })
  await updateGeneric('pay-orphan-1', { created_at: Date.now() - 10 * 60_000 })
  const log = []
  const sb = fakeSb([mergedOrder], async fn => {
    if (fn === 'staff_resolve_offline_order') return { data: null, error: null }
    return { data: { paid: 180, left: 0 }, error: null }
  }, log)
  const [entry] = await listGeneric()
  const res = await sendPaymentOp(sb, entry)
  assert.equal(res.ok, false)
  assert.equal(res.conflict, true, 'conflit visible, pas waiting éternel')
  assert.equal(log.filter(c => c.fn === 'staff_pay_items').length, 0, 'jamais payé sur l’autre commande de la table')
  const rows = await listGeneric()
  assert.equal(rows[0].conflict, true, 'marqué en file, abandonable')
  await clearQueue()
})

test('paiement local : dépendance encore en file -> waiting, pas conflit', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-en-file', payload: { type: 'new', tableCode: 'S1', items: [basic] } })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-wait-1', payload: localPay('ref-en-file') })
  await updateGeneric('pay-wait-1', { created_at: Date.now() - 10 * 60_000 })
  const log = []
  const sb = fakeSb([], async fn => {
    if (fn === 'staff_resolve_offline_order') return { data: null, error: null }
    return { data: { paid: 180, left: 0 }, error: null }
  }, log)
  const entry = (await listGeneric()).find(e => e.client_ref === 'pay-wait-1')
  const res = await sendPaymentOp(sb, entry)
  assert.equal(res.waiting, true, 'sa commande peut encore se synchroniser')
  assert.notEqual(res.conflict, true)
  await clearQueue()
})

test('paiement fusionné sans RPC de résolution : repli table + jour de service unique', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-fallback-1', payload: localPay('ref-fallback') })
  // Paiement pris le 20/12 à 18h (soir) ; commande fusionnée ouverte à 17h, même service.
  await updateGeneric('pay-fallback-1', { created_at: Date.parse('2026-12-20T18:00:00Z') })
  const log = []
  const sb = fakeSb([mergedOrder], async fn => {
    if (fn === 'staff_resolve_offline_order') {
      return { data: null, error: { code: 'PGRST202', message: 'Could not find the function staff_resolve_offline_order' } }
    }
    return { data: { paid: 360, left: 180 }, error: null }
  }, log)
  const [entry] = await listGeneric()
  const res = await sendPaymentOp(sb, entry)
  assert.equal(res.ok, true)
  assert.equal(log.find(c => c.fn === 'staff_pay_items').args.p_order, 'srv-merged')
  await clearQueue()
})

test('repli table/période : candidat de la veille refusé, deux candidats refusés', async () => {
  const rpcMissing = async fn => fn === 'staff_resolve_offline_order'
    ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
    : { data: { paid: 180, left: 0 }, error: null }
  // Candidat ouvert la veille au soir : hors fenêtre du service du paiement.
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-fallback-2', payload: localPay('ref-fallback-2') })
  await updateGeneric('pay-fallback-2', { created_at: Date.parse('2026-12-20T18:00:00Z') })
  const log1 = []
  const veille = { ...mergedOrder, id: 'srv-veille', opened_at: '2026-12-19T17:00:00Z' }
  let [entry] = await listGeneric()
  let res = await sendPaymentOp(fakeSb([veille], rpcMissing, log1), entry)
  assert.equal(res.conflict, true, 'jamais la commande de la veille')
  assert.equal(log1.filter(c => c.fn === 'staff_pay_items').length, 0)
  await clearQueue()
  // Deux candidats du même service : ambigu, jamais deviné.
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-fallback-3', payload: localPay('ref-fallback-3') })
  await updateGeneric('pay-fallback-3', { created_at: Date.parse('2026-12-20T18:00:00Z') })
  const log2 = []
  const autre = { ...mergedOrder, id: 'srv-autre-service', opened_at: '2026-12-20T16:30:00Z' }
  ;[entry] = await listGeneric()
  res = await sendPaymentOp(fakeSb([mergedOrder, autre], rpcMissing, log2), entry)
  assert.equal(res.conflict, true)
  assert.equal(log2.filter(c => c.fn === 'staff_pay_items').length, 0)
  await clearQueue()
})

test('serviceWindowOf : matin 2h-16h, soir 16h-2h (lendemain inclus)', () => {
  const soir = serviceWindowOf(Date.parse('2026-12-20T18:00:00Z'))
  assert.equal(new Date(soir.start).toISOString(), '2026-12-20T16:00:00.000Z')
  assert.equal(new Date(soir.end).toISOString(), '2026-12-21T02:00:00.000Z')
  const nuit = serviceWindowOf(Date.parse('2026-12-21T01:00:00Z'))
  assert.equal(nuit.start, soir.start, '1h du matin = même service que la veille au soir')
  const matin = serviceWindowOf(Date.parse('2026-12-20T10:00:00Z'))
  assert.equal(new Date(matin.start).toISOString(), '2026-12-20T02:00:00.000Z')
  assert.equal(new Date(matin.end).toISOString(), '2026-12-20T16:00:00.000Z')
})

// ------------------------------------------------------------- mutation-send
test('mutation-send : fermée/déjà payé = 400 retirée, Non autorisé = 500 gardée', async () => {
  const sbErr = message => ({ rpc: async () => ({ data: null, error: { message } }) })
  let r = await sendMutationOp(
    sbErr('Commande fermée ou annulée : quantité non modifiable'),
    { client_ref: 'm1', kind: 'item_qty', payload: { itemId: 'i1', qty: 1 } })
  assert.equal(r.status, 400)
  r = await sendMutationOp(
    sbErr('Produit déjà payé : quantité inférieure à la quantité payée (2)'),
    { client_ref: 'm2', kind: 'item_qty', payload: { itemId: 'i1', qty: 1 } })
  assert.equal(r.status, 400)
  r = await sendMutationOp(
    sbErr('Non autorisé : commande déjà payée'),
    { client_ref: 'm3', kind: 'status', payload: { orderId: 'o1', status: 'servi' } })
  assert.equal(r.status, 500, 'gardée : un gérant/admin pourra l’appliquer')
})

// ------------------------------------------------------------------ SQL b
test('SQL b : verrous, cumuls, bornes et gardes présents', () => {
  const sql = readFileSync(new URL('../supabase/ridwane_fix_2026_12_20b.sql', import.meta.url), 'utf8')
  // staff_pay_items : verrou commande + lignes, cumul doublons, paid_qty<=qty
  assert.match(sql, /from public\.orders o where o\.id = p_order and o\.status <> 'annule'\s+for update/)
  assert.match(sql, /order by i\.id\s+for update/)
  assert.match(sql, /sum\(\(x->>'qty'\)::int\)::int as qty/)
  assert.match(sql, /paid_qty \+ r\.qty <= qty/)
  assert.match(sql, /order_items_paid_qty_check/)
  assert.match(sql, /check \(paid_qty >= 0 and paid_qty <= qty\) not valid/)
  // staff_set_item_qty : plafond 999 + garde paid_qty/fermé
  assert.match(sql, /least\(p_qty::int, 999\)/)
  assert.match(sql, /quantité inférieure à la quantité payée/)
  assert.match(sql, /Commande fermée ou annulée : quantité non modifiable/)
  // staff_set_status : serveur ni annulation ni commande payée/fermée
  assert.match(sql, /seul un gérant ou un admin peut annuler/)
  assert.match(sql, /seul annuler est réservé/)
  assert.match(sql, /restent permis/)
  // Fusion bornée au jour de service
  assert.match(sql, /opened_at >= v_start and opened_at < v_end/)
  // Ticket cuisine idempotent
  assert.match(sql, /order_tickets_client_ref_uq/)
  assert.equal((sql.match(/on conflict \(client_ref\) where client_ref is not null do nothing/g) || []).length, 3,
    'ticket idempotent : place_order, add_items, client QR')
  assert.match(sql, /offline_order_' \|\| p_client_ref/)
  // Déstockage verrouillé/idempotent
  assert.match(sql, /ridwane_deduct_' \|\| p_order/)
  assert.match(sql, /greatest\(public\.recipe_deductions\.qty_deducted, excluded\.qty_deducted\)/)
  // Résolution exacte du client_ref fusionné
  assert.match(sql, /staff_resolve_offline_order/)
  assert.match(sql, /from public\.offline_idempotency where client_ref = p_client_ref/)
})
