// Tests Node du paiement hors-ligne du POS (Eod, 05/12, phase 1).
// Lancer : node --experimental-detect-module --test tests/offline-pay.test.mjs
// (fake-indexeddb est une devDependency ; --experimental-detect-module
// est nécessaire car les .js du repo utilisent la syntaxe ESM sans
// "type": "module" dans package.json.)
//
// Ce qui est testé ici (sans navigateur, sans base) :
//   1. Coupure longue : des paiements en file pendant ~2 h simulées ne
//      sont JAMAIS perdus (tries plafonné à 8, délai plafonné à 60 s,
//      réessai toutes les 60 s, aucune suppression sur échec).
//   2. Retour réseau : tous partent, une seule fois chacun, chaque
//      paiement appliqué une seule fois côté serveur.
//   3. Réponse perdue : le renvoi déduplique (même paiement, encaissé
//      une seule fois) — simulation du mécanisme SQL 35.
//   4. Erreur de validation : l'entrée est retirée.
//   5. Erreur de session : l'entrée est gardée.
//   6. Conflit « déjà payé » : l'entrée est gardée + flag conflict,
//      la RPC n'est plus jamais rappelée, jamais repayée, jamais
//      supprimée — abandon manuel possible (removeGeneric).
//   7. Overlay : paidQty / Reste / Emporté à 60 MRU / répartition des
//      moyens par unité (comme SQL 19) ; les entrées en conflit ne sont
//      pas appliquées ; une fois l'entrée envoyée, l'overlay disparaît
//      (pas de double comptage).
//   8. Tiroir-caisse : openCashDrawer() appelle bien le pont local
//      (localhost:8787) — il marche hors-ligne.
//   9. Dispatch : routage par kind + registerOpHandler pour les phases
//      suivantes ; KINDS contient toute la liste prévue.
// Le vrai test navigateur (DevTools offline, Primax, ticket papier) et
// le test de déduplication en base restent à faire par l'agent parent.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { readFileSync } from 'node:fs'

register('./loader.mjs', import.meta.url)

import 'fake-indexeddb/auto'

const { enqueueGeneric, flushGeneric, listGeneric, removeGeneric, updateGeneric, KINDS } = await import('../lib/offline/outbox-generic.js')
const { sendPaymentOp, OFFLINE_SEND_TIMEOUT_MS } = await import('../lib/offline/pay-send.js')
const { sendOfflineOp, registerOpHandler, getOpHandler } = await import('../lib/offline/dispatch.js')
const { applyPaymentOverlay, applyPaymentOverlays } = await import('../lib/offline/overlay.js')
const { openCashDrawer } = await import('../lib/drawer.js')
const { effUnitPrice, tot, paid, rest, OP_LABEL } = await import('../lib/config.js')

// IDs plats (repris de la base — seuls les IDs comptent ici).
const MENU = {
  nsns: '99797c67-7fe3-5334-95ea-c0dc12f99c96',
  exe: 'f1945873-252c-590c-b200-889d49b6d21f',
  eau: '5cde44d6-a288-526f-ac79-b29ba80348c2'
}
const ORDER_ID = '11111111-2222-3333-4444-555555555555'

const paymentPayload = (items, payments) => ({
  orderId: ORDER_ID,
  tableCode: 'S1',
  tableLabel: 'Table 1 · Salon',
  byName: 'Néné',
  items: items || [
    { id: MENU.nsns, qty: 1, takeaway: true, name: 'Nous-nous', price: 50 },
    { id: MENU.exe, qty: 1, takeaway: false, name: 'expresso', price: 50 }
  ],
  payments: payments || [
    { method: 'especes', amount: 110, phone: null }
  ]
})

async function clearQueue() {
  for (const row of await listGeneric()) await removeGeneric(row.client_ref)
}

/** Faux serveur Supabase avec déduplication par client_ref (miroir du
 *  mécanisme SQL 35 : un renvoi du même client_ref renvoie le résultat
 *  déjà enregistré sans ré-appliquer le paiement). */
function makePayServer({ loseFirstResponse = false, sessionError = false } = {}) {
  const applied = new Map() // client_ref -> { paid, left }
  const orders = new Map() // orderId -> { items: Map itemId -> { price, qty, paid_qty, paid_methods, takeaway_flags }, paid }
  let applications = 0
  let paySeq = 0
  let loseNext = loseFirstResponse
  const calls = []
  const seedOrder = (orderId, items) => {
    orders.set(orderId, {
      items: new Map(items.map(i => [i.id, { price: i.price, qty: i.qty, paid_qty: 0, paid_methods: [], takeaway_flags: [] }])),
      paid: 0
    })
  }
  seedOrder(ORDER_ID, [
    { id: MENU.nsns, price: 50, qty: 2 },
    { id: MENU.exe, price: 50, qty: 2 },
    { id: MENU.eau, price: 20, qty: 3 }
  ])
  const sb = {
    calls,
    orders,
    get applications() { return applications },
    // Paiement direct, hors file : simule un article payé ailleurs
    // (un autre appareil, la caisse, Lia…) entre la mise en file et le renvoi.
    payDirect(orderId, itemId, qty) {
      const line = orders.get(orderId)?.items.get(itemId)
      if (!line) throw new Error('ligne inconnue')
      line.paid_qty += qty
      orders.get(orderId).paid += line.price * qty
    },
    async rpc(fn, args) {
      calls.push({ fn, args: JSON.parse(JSON.stringify(args)) })
      if (fn !== 'staff_pay_items') return { data: null, error: { message: 'fonction inconnue' } }
      if (sessionError) return { data: null, error: { message: 'JWT expired' } }
      if (args.p_client_ref && applied.has(args.p_client_ref)) {
        return { data: applied.get(args.p_client_ref), error: null }
      }
      const order = orders.get(args.p_order)
      if (!order) return { data: null, error: { message: 'Commande inconnue ou annulée' } }
      // Validations (miroir SQL 19/35).
      let itemsTotal = 0
      for (const e of args.p_items) {
        const line = order.items.get(e.item_id)
        if (!line) return { data: null, error: { message: 'Produit inconnu dans cette commande' } }
        if (!e.qty || e.qty < 1) return { data: null, error: { message: 'Quantité invalide' } }
        if (line.paid_qty + e.qty > line.qty) return { data: null, error: { message: 'Produit déjà payé (quantité dépassée)' } }
        itemsTotal += (e.takeaway ? 60 : line.price) * e.qty
      }
      let payTotal = 0
      for (const p of args.p_payments) {
        if (!p.amount || p.amount <= 0) return { data: null, error: { message: 'Montant invalide' } }
        if (!['bankily', 'masrivi', 'sedad', 'click', 'especes'].includes(p.method)) return { data: null, error: { message: 'Moyen de paiement inconnu' } }
        payTotal += p.amount
      }
      if (Math.abs(payTotal - itemsTotal) > 0.01) return { data: null, error: { message: `Le total des moyens (${payTotal}) doit être égal au total des produits (${itemsTotal})` } }
      // Application (miroir SQL 19 : répartition des moyens par unité).
      const methods = args.p_payments.map(p => p.method)
      const remaining = args.p_payments.map(p => p.amount)
      for (const e of args.p_items) {
        const line = order.items.get(e.item_id)
        const unitPrice = e.takeaway ? 60 : line.price
        for (let u = 0; u < e.qty; u++) {
          let m = null
          for (let k = 0; k < methods.length; k++) {
            if (remaining[k] >= unitPrice - 0.01) { m = methods[k]; remaining[k] -= unitPrice; break }
          }
          line.paid_methods.push(m || methods[0])
          line.takeaway_flags.push(!!e.takeaway)
        }
        line.paid_qty += e.qty
      }
      const paymentIds = args.p_payments.map(() => 'pay-' + (++paySeq))
      order.paid += payTotal
      const result = { paid: order.paid, left: 0 }
      applications += 1
      if (args.p_client_ref) applied.set(args.p_client_ref, result)
      if (loseNext) {
        loseNext = false
        throw new Error('Failed to fetch') // réponse perdue : le client croit que ça a échoué
      }
      return { data: result, error: null }
    }
  }
  return sb
}

test('coupure longue (2 h simulées) : 5 paiements en file ne sont jamais perdus', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-1', payload: paymentPayload() })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-2', payload: paymentPayload([{ id: MENU.eau, qty: 2, takeaway: false, name: 'Eau', price: 20 }], [{ method: 'bankily', amount: 40, phone: '22000000' }]) })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-3', payload: paymentPayload([{ id: MENU.nsns, qty: 1, takeaway: true, name: 'Nous-nous', price: 50 }], [{ method: 'masrivi', amount: 60, phone: null }]) })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-4', payload: paymentPayload([{ id: MENU.exe, qty: 1, takeaway: false, name: 'expresso', price: 50 }], [{ method: 'especes', amount: 50, phone: null }]) })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-5', payload: paymentPayload([{ id: MENU.eau, qty: 1, takeaway: false, name: 'Eau', price: 20 }], [{ method: 'click', amount: 20, phone: null }]) })
  assert.equal((await listGeneric()).length, 5)

  // Réseau coupé : 20 renvois forcés (plus que les 8 essais max) avec
  // un envoi qui échoue à chaque fois — comme ~2 h de coupure.
  const failingSend = async () => { throw new Error('Failed to fetch') }
  for (let i = 0; i < 20; i++) {
    const r = await flushGeneric(failingSend, { force: true })
    assert.equal(r.sent, 0, 'rien ne doit partir sans réseau')
    assert.equal(r.remaining, 5, 'aucun paiement ne doit disparaître (flush ' + (i + 1) + ')')
  }
  const rows = await listGeneric()
  assert.equal(rows.length, 5)
  for (const row of rows) {
    assert.equal(row.tries, 8, 'tries doit plafonner à 8, pas supprimer')
    const delay = row.next_at - Date.now()
    assert.ok(delay > 50_000 && delay <= 60_000, 'délai de réessai ≈ 60 s (vu ' + delay + ' ms)')
    assert.ok(row.payload.orderId)
    assert.ok(Array.isArray(row.payload.items) && row.payload.items.length > 0)
    assert.ok(Array.isArray(row.payload.payments) && row.payload.payments.length > 0)
  }
  // Sans force, la file respecte le délai : rien n'est renvoyé avant 60 s.
  const r = await flushGeneric(failingSend)
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 5)
  await clearQueue()
})

test('retour réseau : les 5 partent, une seule fois chacun, sans double encaissement', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-1', payload: paymentPayload() })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-2', payload: paymentPayload([{ id: MENU.eau, qty: 2, takeaway: false, name: 'Eau', price: 20 }], [{ method: 'bankily', amount: 40, phone: '22000000' }]) })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-3', payload: paymentPayload([{ id: MENU.nsns, qty: 1, takeaway: true, name: 'Nous-nous', price: 50 }], [{ method: 'masrivi', amount: 60, phone: null }]) })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-4', payload: paymentPayload([{ id: MENU.exe, qty: 1, takeaway: false, name: 'expresso', price: 50 }], [{ method: 'especes', amount: 50, phone: null }]) })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ref-5', payload: paymentPayload([{ id: MENU.eau, qty: 1, takeaway: false, name: 'Eau', price: 20 }], [{ method: 'click', amount: 20, phone: null }]) })

  const server = makePayServer()
  const res = await flushGeneric(entry => sendPaymentOp(server, entry), { force: true })
  assert.equal(res.sent, 5)
  assert.equal(res.remaining, 0)
  assert.equal((await listGeneric()).length, 0)
  const payCalls = server.calls.filter(c => c.fn === 'staff_pay_items')
  assert.equal(payCalls.length, 5, 'un seul envoi par paiement')
  assert.equal(new Set(payCalls.map(c => c.args.p_client_ref)).size, 5, 'un client_ref distinct par paiement')
  assert.equal(server.applications, 5, 'chaque paiement appliqué une seule fois côté serveur')
  // Totaux serveur : 110 + 40 + 60 + 50 + 20 = 280 MRU encaissés.
  assert.equal(server.orders.get(ORDER_ID).paid, 280)
  assert.equal(server.orders.get(ORDER_ID).items.get(MENU.nsns).paid_qty, 2, '1 NSNS (ref-1) + 1 NSNS (ref-3)')
  assert.equal(server.orders.get(ORDER_ID).items.get(MENU.exe).paid_qty, 2, '1 expresso (ref-1) + 1 expresso (ref-4)')
  assert.equal(server.orders.get(ORDER_ID).items.get(MENU.eau).paid_qty, 3)
  await clearQueue()
})

test('réponse perdue (wifi lent) : le renvoi déduplique, pas de double encaissement', async () => {
  await clearQueue()
  const entry = await enqueueGeneric({ kind: 'payment', client_ref: 'pay-lost', payload: paymentPayload() })
  const server = makePayServer({ loseFirstResponse: true })
  // 1er envoi : le serveur applique, mais la réponse se perd.
  const first = await sendPaymentOp(server, { ...entry })
  assert.equal(first.ok, false, 'le client croit que ça a échoué')
  assert.equal(first.status, 500)
  assert.equal(server.applications, 1, 'appliqué une fois côté serveur')
  assert.equal(server.orders.get(ORDER_ID).paid, 110, '110 MRU encaissés une seule fois')
  // 2e envoi (renvoi auto de la file) : le serveur renvoie le résultat stocké.
  const retry = await flushGeneric(row => sendPaymentOp(server, row), { force: true })
  assert.equal(retry.sent, 1)
  assert.equal(retry.remaining, 0)
  assert.equal(server.applications, 1, 'paiement appliqué une seule fois malgré 2 envois')
  assert.equal(server.orders.get(ORDER_ID).paid, 110, 'toujours 110 MRU, pas 220')
  const payCalls = server.calls.filter(c => c.fn === 'staff_pay_items')
  assert.equal(payCalls.length, 2, 'deux envois, un seul avec effet')
  assert.equal(payCalls[0].args.p_client_ref, payCalls[1].args.p_client_ref, 'même client_ref au renvoi')
  assert.deepEqual(payCalls[0].args.p_payments, [{ method: 'especes', amount: 110, phone: null }])
  await clearQueue()
})

test('erreur de validation : l’entrée est retirée', async () => {
  await clearQueue()
  // Montant invalide (0) : la validation serveur refuse.
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-bad', payload: paymentPayload([{ id: MENU.exe, qty: 1, takeaway: false, name: 'expresso', price: 50 }], [{ method: 'especes', amount: 0, phone: null }]) })
  const server = makePayServer()
  const r = await flushGeneric(entry => sendPaymentOp(server, entry), { force: true })
  assert.equal(r.rejected, 1, 'flush compte le refus à part, signalé à l\'écran (20/12)')
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 0)
  assert.equal(server.applications, 0, 'rien appliqué côté serveur')
  await clearQueue()
})

test('erreur de session : l’entrée est gardée', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-sess', payload: paymentPayload() })
  const server = makePayServer({ sessionError: true })
  const res = await sendPaymentOp(server, (await listGeneric())[0])
  assert.equal(res.ok, false)
  assert.equal(res.status, 401)
  assert.equal(res.sessionError, true)
  const r = await flushGeneric(entry => sendPaymentOp(server, entry), { force: true })
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 1, 'l’entrée doit rester en file (elle partira après reconnexion)')
  assert.equal(server.applications, 0)
  await clearQueue()
})

test('conflit « déjà payé » : gardé + flag, jamais repayé, jamais supprimé', async () => {
  await clearQueue()
  const entry = await enqueueGeneric({ kind: 'payment', client_ref: 'pay-conflict', payload: paymentPayload([{ id: MENU.nsns, qty: 1, takeaway: true, name: 'Nous-nous', price: 50 }], [{ method: 'especes', amount: 60, phone: null }]) })
  const server = makePayServer()
  // Entre-temps, l'article est payé ailleurs (autre appareil).
  server.payDirect(ORDER_ID, MENU.nsns, 2) // les 2 NSNS sont payés ailleurs
  // 1er renvoi : le serveur refuse « Produit déjà payé ».
  const first = await sendPaymentOp(server, { ...entry })
  assert.equal(first.ok, false)
  assert.equal(first.status, 500)
  assert.equal(first.conflict, true)
  assert.match(first.conflictDetail || '', /déjà payé/i)
  // L'entrée est marquée en conflit dans la file, et gardée.
  const rows = await listGeneric()
  assert.equal(rows.length, 1, 'l’entrée reste en file')
  assert.equal(rows[0].conflict, true, 'flag conflict posé')
  assert.match(rows[0].conflictDetail || '', /déjà payé/i)
  assert.equal(server.orders.get(ORDER_ID).paid, 100, 'seul le paiement d’ailleurs est encaissé (2× 50)')
  const callsAfterFirst = server.calls.length
  // 2e renvoi (bouton « Renvoyer maintenant », force) : la RPC n'est
  // PLUS appelée — court-circuit sur le flag.
  const retry = await flushGeneric(row => sendPaymentOp(server, row), { force: true })
  assert.equal(retry.sent, 0)
  assert.equal(retry.remaining, 1, 'l’entrée n’est jamais supprimée')
  assert.equal(server.calls.length, callsAfterFirst, 'aucun nouvel appel RPC après le conflit')
  assert.equal(server.applications, 0, 'le paiement en conflit n’est jamais appliqué')
  // 3e renvoi : toujours rien.
  await flushGeneric(row => sendPaymentOp(server, row), { force: true })
  assert.equal(server.calls.length, callsAfterFirst)
  assert.equal((await listGeneric()).length, 1)
  // Abandon manuel (bouton « Abandonner », après vérification) : l'entrée part.
  await removeGeneric('pay-conflict')
  assert.equal((await listGeneric()).length, 0)
  await clearQueue()
})

test('statuts sendPaymentOp : 200 / 400 / 401 / 500', async () => {
  const server = makePayServer()
  const base = { client_ref: 'pay-st', kind: 'payment', tries: 0, payload: paymentPayload() }
  const ok = await sendPaymentOp(server, base)
  assert.equal(ok.ok, true)
  assert.equal(ok.status, 200)
  assert.equal(ok.paid, 110)
  // Validation : moyen inconnu.
  const badMethod = { rpc: async () => ({ data: null, error: { message: 'Moyen de paiement inconnu' } }) }
  const r400 = await sendPaymentOp(badMethod, base)
  assert.deepEqual([r400.ok, r400.status], [false, 400])
  // Session.
  const sess = { rpc: async () => ({ data: null, error: { message: 'JWT expired' } }) }
  const r401 = await sendPaymentOp(sess, base)
  assert.deepEqual([r401.ok, r401.status, r401.sessionError], [false, 401, true])
  // Réseau.
  const down = { rpc: async () => { throw new Error('Failed to fetch') } }
  const r500 = await sendPaymentOp(down, base)
  assert.deepEqual([r500.ok, r500.status], [false, 500])
  assert.equal(OFFLINE_SEND_TIMEOUT_MS, 10_000)
})

test('overlay : paidQty / Reste / Emporté à 60 / moyens par unité', () => {
  const order = {
    id: ORDER_ID,
    items: [
      { id: MENU.nsns, name: 'Nous-nous', price: 50, qty: 2, paidQty: 0, paidMethods: [], takeawayFlags: [], note: 'Emporté' },
      { id: MENU.exe, name: 'expresso', price: 50, qty: 1, paidQty: 0, paidMethods: [], takeawayFlags: [], note: '' }
    ],
    pays: []
  }
  // Total : 2× 60 (Emporté) + 50 = 170. Paiement en file : 1 NSNS importé
  // (60, Bankily) + 1 expresso (50, Espèces) = 110.
  const entry = {
    client_ref: 'pay-ov',
    kind: 'payment',
    created_at: Date.now(),
    payload: paymentPayload(
      [
        { id: MENU.nsns, qty: 1, takeaway: true, name: 'Nous-nous', price: 50 },
        { id: MENU.exe, qty: 1, takeaway: false, name: 'expresso', price: 50 }
      ],
      [
        { method: 'bankily', amount: 60, phone: null },
        { method: 'especes', amount: 50, phone: null }
      ]
    )
  }
  const over = applyPaymentOverlay(order, entry)
  assert.notEqual(over, order, 'une copie est renvoyée')
  assert.equal(order.items[0].paidQty, 0, 'l’originale n’est pas modifiée')
  const nsns = over.items.find(i => i.id === MENU.nsns)
  const exe = over.items.find(i => i.id === MENU.exe)
  assert.equal(nsns.paidQty, 1)
  assert.deepEqual(nsns.paidMethods, ['bankily'], 'l’unité importée prend le premier moyen qui couvre 60')
  assert.deepEqual(nsns.takeawayFlags, [true])
  assert.equal(exe.paidQty, 1)
  assert.deepEqual(exe.paidMethods, ['especes'])
  assert.deepEqual(exe.takeawayFlags, [false])
  assert.equal(tot(over), 150, 'total Ridwane : 2×50 + 50')
  assert.equal(paid(over), 110)
  assert.equal(rest(over), 40, 'Reste = 150 − 110')
  assert.equal(over.paid, 110, 'order.paid mis à jour par l’overlay (subtotal - paid = reste)')
  assert.equal(order.paid, undefined, 'l’originale n’est pas modifiée')
  assert.equal(over.pays.length, 2)
  assert.equal(over.pays[0].amt, 60)
  assert.equal(over.pays[0].op, 'Bankily', 'libellé FR du moyen')
  assert.equal(over.pays[1].op, 'Espèces')
  assert.equal(over.pays[0].by, 'Néné')
  assert.ok(over.pays[0].t)
  // Répartition sur 2 unités avec 2 moyens (comme SQL 19).
  const entry2 = {
    client_ref: 'pay-ov2', kind: 'payment', created_at: Date.now(),
    payload: paymentPayload(
      [{ id: MENU.nsns, qty: 2, takeaway: true, name: 'Nous-nous', price: 50 }],
      [{ method: 'bankily', amount: 60, phone: null }, { method: 'especes', amount: 60, phone: null }]
    )
  }
  const over2 = applyPaymentOverlay(order, entry2)
  const nsns2 = over2.items.find(i => i.id === MENU.nsns)
  assert.equal(nsns2.paidQty, 2)
  assert.deepEqual(nsns2.paidMethods, ['bankily', 'especes'], 'chaque unité prend le premier moyen qui couvre encore son prix')
  assert.deepEqual(nsns2.takeawayFlags, [true, true])
  assert.equal(rest(over2), 30, 'Reste = 150 − 120')
})

test('overlay : conflit ignoré, et pas de double comptage une fois envoyé', () => {
  const order = {
    id: ORDER_ID,
    items: [{ id: MENU.nsns, name: 'Nous-nous', price: 50, qty: 2, paidQty: 0, paidMethods: [], takeawayFlags: [], note: '' }],
    pays: []
  }
  const entry = {
    client_ref: 'pay-ov3', kind: 'payment', created_at: Date.now(),
    payload: paymentPayload(
      [{ id: MENU.nsns, qty: 1, takeaway: false, name: 'Nous-nous', price: 50 }],
      [{ method: 'especes', amount: 50, phone: null }]
    )
  }
  // Entrée en conflit : jamais appliquée.
  const conflicted = { ...entry, conflict: true, conflictDetail: 'Produit déjà payé (quantité dépassée)' }
  const overConflict = applyPaymentOverlays(order, [conflicted])
  assert.equal(overConflict.items[0].paidQty, 0, 'un paiement en conflit ne doit pas compter')
  assert.equal(overConflict.pays.length, 0)
  // Entrée d'une autre commande : ignorée.
  const other = { ...entry, payload: { ...entry.payload, orderId: 'autre-commande' } }
  assert.equal(applyPaymentOverlays(order, [other]).items[0].paidQty, 0)
  // Paiement en file : payé ; une fois l'entrée envoyée (retirée de la
  // file), l'overlay disparaît — la base connaît alors le paiement.
  const over = applyPaymentOverlays(order, [entry])
  assert.equal(over.items[0].paidQty, 1)
  assert.equal(paid(over), 50)
  const afterSend = applyPaymentOverlays(order, [])
  assert.equal(afterSend.items[0].paidQty, 0, 'sans entrée en file, pas d’overlay : pas de double comptage')
  assert.equal(paid(afterSend), 0)
})

test('tiroir : openCashDrawer() appelle le pont local (marche hors-ligne)', async () => {
  const calls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method })
    return { ok: true }
  }
  try {
    await openCashDrawer()
  } finally {
    globalThis.fetch = origFetch
  }
  assert.equal(calls.length, 1, 'un seul appel au pont')
  assert.equal(calls[0].url, 'http://localhost:8787/open-drawer')
  assert.equal(calls[0].method, 'POST')
})

test('dispatch : routage par kind + registerOpHandler pour les phases suivantes', async () => {
  assert.equal(typeof getOpHandler('order'), 'function')
  assert.equal(typeof getOpHandler('payment'), 'function')
  assert.equal(typeof getOpHandler('stock_move'), 'function', 'stock : handler de refus, jamais un envoyeur')
  assert.equal(getOpHandler('nimporte-quoi'), null)

  const payServer = makePayServer()
  const payEntry = { client_ref: 'pay-disp', kind: 'payment', tries: 0, payload: paymentPayload() }
  const rPay = await sendOfflineOp(payServer, payEntry)
  assert.equal(rPay.ok, true)
  assert.equal(payServer.calls.filter(c => c.fn === 'staff_pay_items').length, 1)

  const orderCalls = []
  const orderSb = { rpc: async (fn, args) => { orderCalls.push(fn); return { data: 'order-1', error: null } } }
  const rOrder = await sendOfflineOp(orderSb, { client_ref: 'ord-disp', kind: 'order', tries: 0, payload: { type: 'new', tableCode: 'S1', items: [{ menu_item_id: MENU.exe, qty: 1, note: null, name: 'expresso', price: 50 }], note: null } })
  assert.equal(rOrder.ok, true)
  assert.equal(orderCalls[0], 'staff_place_order')
  assert.ok(orderCalls.includes('staff_deduct_recipe'), 'le déstockage suit la création (pos-send)')

  const rUnknown = await sendOfflineOp(payServer, { client_ref: 'x', kind: 'nimporte-quoi', tries: 0, payload: {} })
  assert.deepEqual([rUnknown.ok, rUnknown.status], [false, 400])

  // Le stock reste EXCLU hors-ligne : impossible de brancher un
  // envoyeur dessus, l'entrée est refusée (500, gardée) sans aucun appel.
  let stockCalled = 0
  registerOpHandler('stock_move', async () => { stockCalled += 1; return { ok: true, status: 200 } })
  const rStock = await sendOfflineOp(payServer, { client_ref: 'stk-1', kind: 'stock_move', tries: 0, payload: {} })
  assert.equal(rStock.ok, false)
  assert.equal(rStock.status, 500, 'gardé en file, jamais supprimé, jamais envoyé')
  assert.equal(rStock.refused, true)
  assert.equal(stockCalled, 0, 'aucun envoyeur de stock ne doit être branché')
})

test('KINDS : toute la liste prévue (phases 1 à 3)', async () => {
  assert.deepEqual(KINDS, ['order', 'payment', 'stock_move', 'status', 'item_qty', 'cancel_order', 'expense', 'expense_delete', 'dish_save', 'dish_toggle', 'dish_delete', 'close_order', 'move_order', 'reassign_order', 'set_note', 'pay_whole', 'op'])
})

test('UI « Paiements en attente » : section, conflit, abandon, liste défilante', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ui-1', payload: paymentPayload() })
  await enqueueGeneric({ kind: 'payment', client_ref: 'pay-ui-2', payload: paymentPayload([{ id: MENU.eau, qty: 1, takeaway: false, name: 'Eau', price: 20 }], [{ method: 'bankily', amount: 20, phone: null }]) })
  await updateGeneric('pay-ui-2', { conflict: true, conflictDetail: 'Produit déjà payé (quantité dépassée)' })
  const rows = await listGeneric()
  assert.equal(rows.length, 2)
  assert.equal(rows.filter(r => r.kind === 'payment').length, 2)
  assert.equal(rows.find(r => r.client_ref === 'pay-ui-2').conflict, true)
  // Données complètes pour l'affichage (table, articles, moyens, heure).
  for (const row of rows) {
    assert.ok(row.payload.tableLabel)
    assert.ok(row.payload.items.every(i => i.name && i.qty > 0 && typeof i.price === 'number'))
    assert.ok(row.payload.payments.every(p => p.method && p.amount > 0))
    assert.ok(row.created_at)
    assert.ok(OP_LABEL[row.payload.payments[0].method], 'moyen affichable en FR')
  }
  const src = readFileSync(new URL('../components/pos/OrdersTab.js', import.meta.url), 'utf8')
  assert.ok(src.includes('Paiements en attente'), 'la section doit exister')
  assert.ok(src.includes('PendingPaymentsSection'))
  assert.ok(src.includes('Abandonner'), 'bouton Abandonner (conflit uniquement)')
  assert.ok(src.includes('Conflit'), 'badge Conflit')
  assert.ok(src.includes('Renvoyer maintenant'))
  assert.ok(src.includes('max-h-64'), 'la liste d’attente doit être défilante (max-h-64)')
  await clearQueue()
})
