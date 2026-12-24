// Opérations de gestion hors-ligne (stock, clôture, livreurs…), 24/12/2026.
// Lancer : node --test tests/offline-ops.test.mjs
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./loader.mjs', import.meta.url)
import 'fake-indexeddb/auto'

const store = new Map()
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) }
const net = v => Object.defineProperty(globalThis, 'navigator', { value: { onLine: v }, configurable: true })

const { enqueueGeneric, flushGeneric, listGeneric, removeGeneric, resolveLocalOrderDependents } = await import('../lib/offline/outbox-generic.js')
const { probeOps, readList, runOp, sendOp } = await import('../lib/offline/ops.js')

const ITEM = '11111111-1111-4111-8111-111111111111'

/** Fausse base : retient les numéros d'opération, comme staff_apply_op. */
function fakeDb({ qty = 0 } = {}) {
  const db = { qty, refs: new Set(), calls: [], loseReplies: 0, missing: false }
  db.rpc = async (_fn, { p_ref, p_op, p_args }) => {
    if (db.missing) return { error: { code: 'PGRST202', message: 'Could not find the function' } }
    if (p_op === 'ping') return { data: { ok: true }, error: null }
    db.calls.push({ op: p_op, args: p_args })
    if (!db.refs.has(p_ref)) {
      if (p_op === 'stock_out' && p_args.qty > db.qty) return { error: { code: 'P0001', message: 'Stock magasin insuffisant' } }
      db.refs.add(p_ref)
      if (p_op === 'stock_in') db.qty += p_args.qty
      if (p_op === 'stock_out') db.qty -= p_args.qty
    }
    if (db.loseReplies > 0) { db.loseReplies--; throw new TypeError('Failed to fetch') }
    return { data: { ok: true }, error: null }
  }
  return db
}
const flush = db => flushGeneric(e => sendOp(db, e), { force: true })

beforeEach(async () => {
  for (const e of await listGeneric()) await removeGeneric(e.client_ref)
  store.clear()
  net(true)
})

test('en ligne : envoyé tout de suite, rien en file', async () => {
  const db = fakeDb()
  assert.deepEqual(await runOp(db, 'stock_in', { id: ITEM, qty: 5 }), { queued: false })
  assert.equal(db.qty, 5)
  assert.equal((await listGeneric()).length, 0)
})

test('réponse perdue puis renvoi : le stock ne bouge qu’une fois', async () => {
  const db = fakeDb()
  await probeOps(db)
  db.loseReplies = 2
  assert.equal((await runOp(db, 'stock_in', { id: ITEM, qty: 5 })).queued, true)
  await flush(db)
  assert.equal((await listGeneric()).length, 1)
  await flush(db)
  assert.equal((await listGeneric()).length, 0)
  assert.equal(db.qty, 5)
})

test('sortie bloquée tant que l’entrée du même article n’est pas passée', async () => {
  const db = fakeDb()
  await probeOps(db)
  net(false)
  await runOp(db, 'stock_in', { id: ITEM, qty: 5 })
  await runOp(db, 'stock_out', { id: ITEM, qty: 4 })
  net(true)
  let first = true
  await flushGeneric(e => (first ? ((first = false), { ok: false, status: 500 }) : sendOp(db, e)), { force: true })
  assert.equal(db.calls.length, 0)
  await flush(db)
  assert.deepEqual(db.calls.map(c => c.op), ['stock_in', 'stock_out'])
  assert.equal(db.qty, 1)
})

test('refus de la base : gardé et signalé, retiré de l’affichage, jamais perdu', async () => {
  const db = fakeDb({ qty: 2 })
  await probeOps(db)
  const rows = [{ id: ITEM, name: 'Farine', qty_on_hand: 2, qty_cuisine: 0 }]
  await readList('stock', async () => rows)
  net(false)
  await runOp(db, 'stock_out', { id: ITEM, qty: 3 })
  assert.equal((await readList('stock', async () => rows))[0].qty_cuisine, 3)
  net(true)
  await flush(db)
  const [entry] = await listGeneric()
  assert.equal(entry.conflict, true)
  assert.match(entry.conflictDetail, /insuffisant/)
  assert.equal((await readList('stock', async () => rows))[0].qty_on_hand, 2)
})

test('livreur attribué à une commande prise sans réseau : attend le vrai numéro', async () => {
  const db = fakeDb()
  await probeOps(db)
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-commande', payload: {} })
  await runOp(db, 'courier_assign', { courier_id: ITEM, zone_id: null }, { orderId: 'local-ref-commande' })
  assert.equal(db.calls.length, 0)
  await flushGeneric(e => (e.kind === 'order' ? { ok: true, status: 200, orderId: ITEM } : sendOp(db, e)), { force: true })
  assert.equal(db.calls[0].args.order_id, ITEM)
  assert.equal((await listGeneric()).length, 0)
  assert.deepEqual(await resolveLocalOrderDependents('ref-commande', ITEM), [])
})

test('SQL pas installé : ancien chemin en ligne, refus clair sans réseau', async () => {
  const db = fakeDb()
  db.missing = true
  let legacy = 0
  await runOp(db, 'stock_in', { id: ITEM, qty: 1 }, { legacy: async () => { legacy++ } })
  assert.equal(legacy, 1)
  net(false)
  await assert.rejects(runOp(db, 'stock_in', { id: ITEM, qty: 1 }), /Pas de connexion/)
  assert.equal((await listGeneric()).length, 0)
})
