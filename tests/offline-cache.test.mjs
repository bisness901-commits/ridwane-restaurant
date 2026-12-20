// Tests Node du cache local des lectures hors-ligne (Phase 2, Eod 05/12).
// Lancer : node --experimental-detect-module --test tests/offline-cache.test.mjs
// (fake-indexeddb est une devDependency ; loader.mjs résout les imports
// relatifs sans extension, alias-loader.mjs résout l'alias Next.js '@/'
// dont lib/orders.js a besoin.)
//
// Ce qui est testé ici (sans navigateur, sans base) :
//   1. Upgrade v2 → v3 sans perte : la file outbox_generic (v2) survit à
//      l'ouverture en v3, et le nouveau store 'offline_cache' apparaît.
//   2. Save/load round-trip pour les 9 clés de snapshot.
//   3. clearSnapshots() efface les snapshots sans toucher aux files.
//   4. Fallback : lecture serveur en échec (erreur OU exception) → le
//      snapshot est servi, mappé avec le vrai mapOrder.
//   5. En ligne (succès serveur) → le snapshot n'est JAMAIS lu (lectures
//      comptées) ; l'écriture write-through a bien lieu, sans await.
//   6. Âge / affichage HH:MM (snapshotAge, isStale).
//   7. Snapshot très vieux (> 24 h) : toujours servi, avec son âge affiché
//      — jamais de refus silencieux.
// Le vrai test navigateur (DevTools offline, Primax) et le branchement
// dans PosProvider restent à faire par le coordinateur (voir spec).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./loader.mjs', import.meta.url)
register('./alias-loader.mjs', import.meta.url)

import 'fake-indexeddb/auto'

const {
  CACHE_KEYS, STALE_AFTER_MS, clearSnapshots, isStale,
  loadSnapshot, saveSnapshot, snapshotAge
} = await import('../lib/offline/cache.js')
const { listGeneric, removeGeneric } = await import('../lib/offline/outbox-generic.js')
const { mapDish, mapExpense, mapOrder } = await import('../lib/orders.js')
const { rest } = await import('../lib/config.js')

// Ligne brute v_orders_full (forme réelle, 30 j) : deux commandes, dont
// une avec un paiement — pour vérifier le mapping ET les calculs StatsTab.
const RAW_ORDERS = [
  {
    id: 'ord-1', order_no: 'CD-1001', table_label: 'Table 1 · Salon', table_code: 'S1',
    status: 'attente', closed_at: null, opened_at: new Date(Date.now() - 3600e3).toISOString(),
    created_by_name: 'Rama', note: '', channel: 'serveur', subtotal: 170, paid: 50,
    items: [
      { id: 'it-1', menu_item_id: 'm-nsns', name: 'Nous-nous', price: 50, qty: 2, paid_qty: 1, paid_methods: ['especes'], takeaway_flags: [false], note: '' },
      { id: 'it-2', menu_item_id: 'm-exe', name: 'expresso', price: 50, qty: 1, paid_qty: 0, paid_methods: [], takeaway_flags: [], note: 'Emporté' }
    ],
    pays: [{ amt: 50, op: 'especes', ph: '', by: 'Rama', t: new Date(Date.now() - 1800e3).toISOString() }]
  },
  {
    id: 'ord-2', order_no: 'CD-1002', table_label: 'Table 2 · Salon', table_code: 'S2',
    status: 'pret', closed_at: null, opened_at: new Date(Date.now() - 1800e3).toISOString(),
    created_by_name: 'Néné', note: '', channel: 'serveur', subtotal: 60, paid: 0,
    items: [
      { id: 'it-3', menu_item_id: 'm-nsns', name: 'Nous-nous', price: 50, qty: 1, paid_qty: 0, paid_methods: [], takeaway_flags: [], note: 'Emporté' }
    ],
    pays: []
  }
]
const RAW_MENU = [
  { id: 'm-nsns', name: 'Nous-nous', description: '', category_slug: 'cafes', price: 50, image_url: '', is_available: true },
  { id: 'm-exe', name: 'expresso', description: '', category_slug: 'cafes', price: 50, image_url: '', is_available: true }
]
const RAW_EXPENSES = [{ id: 'e-1', label: 'Gaz', amount: 500, spent_at: new Date().toISOString() }]

const fakeSbOk = rows => ({
  from: () => ({ select: () => Promise.resolve({ data: rows, error: null }) })
})
const fakeSbFail = () => ({
  from: () => ({ select: () => Promise.resolve({ data: null, error: { message: 'Failed to fetch' } }) })
})
const fakeSbThrow = () => ({
  from: () => ({ select: () => { throw new Error('Failed to fetch') } })
})

/** Miroir de la logique de loadOrders() telle que la spec la branche dans
 *  PosProvider : succès serveur → write-through fire-and-forget (sans
 *  await) ; échec (erreur OU exception) → snapshot, mappé avec mapOrder. */
async function loadOrdersSimulated(sb, { loadSnap = loadSnapshot, saveSnap = saveSnapshot } = {}) {
  let res
  try {
    res = await sb.from('v_orders_full').select('*')
  } catch (e) {
    res = { error: e, data: null }
  }
  if (res.error) {
    const snap = await loadSnap('orders')
    if (!snap?.data) return { ok: false, source: 'none', orders: [] }
    return { ok: true, source: 'cache', orders: snap.data.map(mapOrder), saved_at: snap.saved_at }
  }
  saveSnap('orders', res.data) // fire-and-forget, sans await (comme PosProvider)
  return { ok: true, source: 'server', orders: res.data.map(mapOrder) }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

test('upgrade v2 → v4 sans perte : file conservée + nouveau store créé', async () => {
  // Base en v2 (schéma outbox-generic) avec une opération en file, créée
  // à la main pour contrôler la version — puis fermée avant l'upgrade.
  const db2 = await new Promise((resolve, reject) => {
    const req = indexedDB.open('cafe-dugout', 2)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('outbox')) {
        const st = db.createObjectStore('outbox', { keyPath: 'client_ref' })
        st.createIndex('next_at', 'next_at')
      }
      if (!db.objectStoreNames.contains('outbox_generic')) {
        const st = db.createObjectStore('outbox_generic', { keyPath: 'client_ref' })
        st.createIndex('next_at', 'next_at')
        st.createIndex('kind', 'kind')
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  await new Promise((resolve, reject) => {
    const t = db2.transaction('outbox_generic', 'readwrite')
    t.objectStore('outbox_generic').put({
      client_ref: 'ref-v2', kind: 'order',
      payload: { type: 'new', tableCode: 'S1', items: [] },
      created_at: Date.now(), tries: 0, next_at: Date.now()
    })
    t.oncomplete = () => resolve()
    t.onerror = () => reject(t.error)
  })
  db2.close()

  // Première ouverture via le cache (v4) : upgrade, nouveau store créé.
  await saveSnapshot('orders', RAW_ORDERS)
  const snap = await loadSnapshot('orders')
  assert.ok(snap, 'le nouveau store offline_cache doit fonctionner après upgrade')
  assert.equal(snap.data.length, 2)

  // La file v2 est intacte (données + store) — lue en v4 directement :
  // tous les modules sont alignés en v4, donc l'upgrade ne casse pas
  // l'ouverture (une ouverture en version inférieure lèverait
  // VersionError, spec IndexedDB — voir test ci-dessous).
  const queued = await new Promise((resolve, reject) => {
    const req = indexedDB.open('cafe-dugout', 4)
    req.onsuccess = () => {
      const t = req.result.transaction('outbox_generic', 'readonly')
      const get = t.objectStore('outbox_generic').getAll()
      get.onsuccess = () => resolve(get.result || [])
      get.onerror = () => reject(get.error)
    }
    req.onerror = () => reject(req.error)
  })
  assert.equal(queued.length, 1, 'la file v2 doit survivre à l’upgrade v4')
  assert.equal(queued[0].client_ref, 'ref-v2')
  assert.equal(queued[0].payload.tableCode, 'S1')

  // Les 3 stores existent.
  const db3 = await new Promise((resolve, reject) => {
    const req = indexedDB.open('cafe-dugout', 4)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  assert.ok(db3.objectStoreNames.contains('outbox'))
  assert.ok(db3.objectStoreNames.contains('outbox_generic'))
  assert.ok(db3.objectStoreNames.contains('offline_cache'))
  db3.close()
  await clearSnapshots()
})

test('après upgrade v4, une ouverture en v2 échoue (VersionError)', async () => {
  // Contrainte IndexedDB (spec, vérifiée en navigateur comme dans
  // fake-indexeddb) : ouvrir avec une version inférieure à la version
  // actuelle lève VersionError. La base est en v4 depuis le test
  // d'upgrade ci-dessus — toute ouverture brute en v2 échoue.
  await assert.rejects(
    new Promise((resolve, reject) => {
      const req = indexedDB.open('cafe-dugout', 2)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    }),
    e => e.name === 'VersionError'
  )
  // §0 APPLIQUÉ (coordinateur, 05/12) : outbox-generic.js est passé en
  // v3 — listGeneric() ouvre donc en v3 et voit la file survivante.
  // Avant l'alignement, il avalait l'erreur et rendait une file vide
  // (les commandes en attente devenaient invisibles).
  const rows = await listGeneric()
  assert.equal(rows.length, 1, 'la file doit rester visible après alignement v4')
  assert.equal(rows[0].client_ref, 'ref-v2')
  await removeGeneric('ref-v2')
  assert.deepEqual(await listGeneric(), [])
})

test('save/load round-trip pour les 9 clés', async () => {
  await clearSnapshots()
  const fixtures = {
    orders: RAW_ORDERS,
    menu: RAW_MENU,
    categories: [{ slug: 'cafes', label: 'Cafés', icon_url: null, sort_order: 1 }],
    tables: [{ code: 'S1', label: 'Table 1 · Salon', seats: 4, zone: 'SALLE', pos_x: 0, pos_z: 0, is_active: true, credit_customer_id: null }],
    tables_public: [{ code: 'S1', label: 'Table 1 · Salon' }],
    expenses: RAW_EXPENSES,
    serveuses: [{ id: 's-1', full_name: 'Rama' }],
    qrTables: [{ code: 'S1', label: 'Table 1 · Salon', qr_token: 'tok-1' }],
    lowStock: [{ ingredient: 'Lait', remaining: 2, unit: 'L' }]
  }
  for (const key of Object.keys(CACHE_KEYS)) {
    await saveSnapshot(key, fixtures[key])
    const snap = await loadSnapshot(key)
    assert.ok(snap, 'snapshot ' + key + ' lu')
    assert.deepEqual(snap.data, fixtures[key], 'round-trip ' + key)
    assert.ok(typeof snap.saved_at === 'number' && snap.saved_at <= Date.now())
  }
  // Clé inconnue → null, pas d'exception.
  assert.equal(await loadSnapshot('inexistante'), null)
  await clearSnapshots()
})

test('clearSnapshots() efface les snapshots sans toucher aux files', async () => {
  await saveSnapshot('orders', RAW_ORDERS)
  await saveSnapshot('menu', RAW_MENU)
  assert.ok(await loadSnapshot('orders'))
  await clearSnapshots()
  assert.equal(await loadSnapshot('orders'), null)
  assert.equal(await loadSnapshot('menu'), null)
})

test('fallback : erreur serveur → snapshot servi, mappé avec le vrai mapOrder', async () => {
  await clearSnapshots()
  await saveSnapshot('orders', RAW_ORDERS)
  const r = await loadOrdersSimulated(fakeSbFail())
  assert.equal(r.ok, true)
  assert.equal(r.source, 'cache')
  assert.equal(r.orders.length, 2)
  const o1 = r.orders[0]
  assert.equal(o1.no, 'CD-1001')
  assert.equal(o1.tableCode, 'S1')
  assert.equal(o1.status, 'attente')
  assert.equal(o1.closed, false)
  assert.equal(o1.items.length, 2)
  assert.equal(o1.items[0].name, 'Nous-nous')
  assert.equal(o1.pays.length, 1)
  assert.equal(o1.pays[0].amt, 50)
  // Les calculs StatsTab tournent tels quels sur ces données mappées :
  // Reste à encaisser CD-1001 = (2×50 + 1×60 Emporté) − 50 payés = 110 ;
  // CD-1002 = 1×60 Emporté = 60.
  assert.equal(rest(o1), 100) // Ridwane : note « Emporté » ne change pas le prix
  assert.equal(rest(r.orders[1]), 50)
  await clearSnapshots()
})

test('fallback : exception réseau (throw) → snapshot servi aussi', async () => {
  await clearSnapshots()
  await saveSnapshot('orders', RAW_ORDERS)
  const r = await loadOrdersSimulated(fakeSbThrow())
  assert.equal(r.ok, true)
  assert.equal(r.source, 'cache')
  assert.equal(r.orders.length, 2)
  await clearSnapshots()
})

test('fallback sans snapshot : échec signalé, pas de données inventées', async () => {
  await clearSnapshots()
  const r = await loadOrdersSimulated(fakeSbFail())
  assert.equal(r.ok, false)
  assert.equal(r.source, 'none')
  assert.deepEqual(r.orders, [])
})

test('en ligne : succès serveur → le snapshot n’est JAMAIS lu', async () => {
  await clearSnapshots()
  await saveSnapshot('orders', RAW_ORDERS) // un snapshot existe déjà
  let reads = 0
  const countingLoad = async key => {
    reads += 1
    return loadSnapshot(key)
  }
  const r = await loadOrdersSimulated(fakeSbOk(RAW_ORDERS), { loadSnap: countingLoad })
  assert.equal(r.ok, true)
  assert.equal(r.source, 'server')
  assert.equal(r.orders.length, 2)
  assert.equal(reads, 0, 'aucune lecture cache quand le serveur répond')
  // …mais l’écriture write-through a bien eu lieu (sans await côté appelant).
  await sleep(50)
  const snap = await loadSnapshot('orders')
  assert.ok(snap)
  assert.equal(snap.data.length, 2)
  await clearSnapshots()
})

test('âge / affichage HH:MM', () => {
  const now = Date.now()
  const { hhmm, ageMinutes } = snapshotAge(now)
  assert.match(hhmm, /^\d{2}:\d{2}$/, 'HH:MM sur 24 h, ex. ' + hhmm)
  assert.equal(
    hhmm,
    new Date(now).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
    'même heure locale que l’horloge de l’appareil'
  )
  assert.equal(ageMinutes, 0)
  const old = snapshotAge(now - 65 * 60000)
  assert.equal(old.ageMinutes, 65)
  assert.equal(isStale(now), false)
  assert.equal(isStale(now - STALE_AFTER_MS - 1000), true)
  assert.equal(isStale(now - 25 * 3600e3), true)
})

test('snapshot très vieux (> 24 h) : toujours servi, avec son âge affiché', async () => {
  await clearSnapshots()
  const savedAt = Date.now() - 25 * 3600e3 // hier, 25 h
  await saveSnapshot('orders', RAW_ORDERS, { savedAt })
  const snap = await loadSnapshot('orders')
  assert.ok(snap, 'le vieux snapshot doit être servi, pas refusé')
  assert.equal(snap.saved_at, savedAt)
  const { hhmm, ageMinutes } = snapshotAge(snap.saved_at)
  assert.match(hhmm, /^\d{2}:\d{2}$/)
  assert.ok(ageMinutes > 24 * 60, 'âge affiché > 24 h (vu ' + ageMinutes + ' min)')
  assert.equal(isStale(snap.saved_at), true)
  // Le fallback le sert quand même (pas de refus silencieux).
  const r = await loadOrdersSimulated(fakeSbFail())
  assert.equal(r.ok, true)
  assert.equal(r.source, 'cache')
  assert.equal(r.orders.length, 2)
  assert.equal(r.saved_at, savedAt)
  await clearSnapshots()
})

test('mapping menu / dépenses depuis les snapshots (vrais mapDish / mapExpense)', async () => {
  await clearSnapshots()
  await saveSnapshot('menu', RAW_MENU)
  await saveSnapshot('expenses', RAW_EXPENSES)
  const menuSnap = await loadSnapshot('menu')
  const dishes = menuSnap.data.map(mapDish)
  assert.equal(dishes[0].name, 'Nous-nous')
  assert.equal(dishes[0].price, 50)
  assert.equal(dishes[0].on, true)
  const expSnap = await loadSnapshot('expenses')
  const expenses = expSnap.data.map(mapExpense)
  assert.equal(expenses[0].n, 'Gaz')
  assert.equal(expenses[0].p, 500)
  assert.ok(typeof expenses[0].t === 'number')
  await clearSnapshots()
})
