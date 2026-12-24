// Correctifs 20/12/2026 (c) — doublons après synchro, pièges PWA :
//  1. overlay paiement : ids locaux après synchro de la commande ->
//     repli menu_item_id + note, plafonné aux unités impayées.
//  2. pending-orders : ajout/commande synchronisés mais entrée encore
//     en file (stockPending, syncedOrderId) -> pas de doublon, y compris
//     commande fusionnée ; jamais de fusion dans une cible fermée/annulée.
//  3. pos-send : ajout sur orderId local -> résolution exacte par
//     client_ref (staff_resolve_offline_order), orphelin -> 400 signalé,
//     jamais waiting éternel ; marquage syncedOrderId au stockPending.
//  4. VersionWatcher : marqueur sessionStorage posé avant reload ne
//     piège plus l'ancienne page (réessais bornés).
//  5. sw.js : précache shell incomplet -> installation reportée (ancien
//     SW/cache conservés), pas de skipWaiting ; activate ne supprime
//     les anciens caches que si le shell critique est complet.
// Lancer : node --experimental-detect-module --test tests/offline-fix-2026-12-20c.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
register('./loader.mjs', import.meta.url)
import 'fake-indexeddb/auto'

const { applyPaymentOverlays } = await import('../lib/offline/overlay.js')
const { mergePendingOrders } = await import('../lib/offline/pending-orders.js')
const { sendPosOrderOp } = await import('../lib/offline/pos-send.js')
const { enqueueGeneric, listGeneric, removeGeneric } = await import('../lib/offline/outbox-generic.js')
const { rest } = await import('../lib/config.js')
const { decideVersionReload, parseReloadMarker } = await import('../components/VersionWatcher.js')

async function clearQueue() {
  for (const row of await listGeneric()) await removeGeneric(row.client_ref)
}

const basic = { menu_item_id: 'm-basic', qty: 1, note: null, name: 'Menu Basic', price: 180 }
const premium = { menu_item_id: 'm-premium', qty: 1, note: null, name: 'Menu Premium', price: 350 }
const line = (id, menu_item_id, qty, extra = {}) => ({
  id, menu_item_id, name: menu_item_id, price: menu_item_id === 'm-basic' ? 180 : 350,
  qty, paidQty: 0, paidMethods: [], takeawayFlags: [], note: '', ...extra
})
const serverOrder = (id, items, extra = {}) => ({
  id, table: 'Table 1', tableCode: 'S1', status: 'attente', st: 'Attente',
  items, pays: [], subtotal: items.reduce((a, i) => a + i.price * i.qty, 0),
  paid: 0, closed: false, t: Date.now(), ...extra
})
const orderEntry = (ref, items, extra = {}, entryExtra = {}) => ({
  client_ref: ref, kind: 'order', created_at: Date.now(),
  payload: { type: 'new', tableCode: 'S1', tableLabel: 'Table 1', items, ...extra },
  ...entryExtra
})

// ------------------------------------------------------------------ overlay
test('overlay : paiement local après synchro de la commande, repli menu+note', () => {
  // Commande synchronisée : lignes serveur. Paiement encore en file,
  // pris sur les ids locaux : sans repli, l'article réapparaissait
  // impayé (double encaissement).
  const order = serverOrder('srv-ov1', [line('line-1', 'm-basic', 1), line('line-2', 'm-premium', 2)], { clientRef: 'ref-ov1' })
  const pay = {
    client_ref: 'pay-ov1', kind: 'payment', created_at: Date.now(),
    payload: {
      orderId: 'local-ref-ov1', orderClientRef: 'ref-ov1', resolvedOrderId: 'srv-ov1',
      items: [{ id: 'local-ref-ov1-0', menu_item_id: 'm-basic', note: '', qty: 1 }],
      payments: [{ method: 'especes', amount: 180 }]
    }
  }
  const shown = applyPaymentOverlays(order, [pay])
  assert.equal(shown.items[0].paidQty, 1, 'payé affiché malgré l’id local')
  assert.deepEqual(shown.items[0].paidMethods, ['especes'])
  assert.equal(shown.items[1].paidQty, 0)
  assert.equal(rest(shown), 700)
})

test('overlay repli : plafonné aux unités impayées, note exacte, lignes réparties', () => {
  const order = serverOrder('srv-ov2', [
    line('l1', 'm-basic', 2, { paidQty: 1, paidMethods: ['bankily'], takeawayFlags: [false] }),
    line('l2', 'm-basic', 1, { note: 'sans oignon' }),
    line('l3', 'm-premium', 1),
    line('l4', 'm-premium', 1)
  ])
  const pay = {
    client_ref: 'pay-ov2', kind: 'payment', created_at: Date.now(),
    payload: {
      orderId: 'srv-ov2',
      items: [
        // 2 demandées sur une ligne dont 1 déjà payée : plafond impayé.
        { id: 'local-x-0', menu_item_id: 'm-basic', note: '', qty: 2 },
        // Note différente : ne touche pas la ligne sans note.
        { id: 'local-x-1', menu_item_id: 'm-basic', note: 'sans oignon', qty: 1 },
        // Réparti sur les deux lignes du même plat/note.
        { id: 'local-x-2', menu_item_id: 'm-premium', note: '', qty: 2 }
      ],
      payments: [{ method: 'especes', amount: 180 + 180 + 700 }]
    }
  }
  const shown = applyPaymentOverlays(order, [pay])
  assert.equal(shown.items[0].paidQty, 2, 'jamais plus que la quantité de la ligne')
  assert.equal(shown.items[0].paidMethods.length, 2, 'une seule unité ajoutée par l’overlay')
  assert.equal(shown.items[1].paidQty, 1)
  assert.equal(shown.items[2].paidQty, 1)
  assert.equal(shown.items[3].paidQty, 1)
})

// ------------------------------------------------------------ pending-orders
test('pending : ajout synchronisé (stockPending) pas doublé dans la cible', () => {
  // La base a déjà fondu l'ajout dans la ligne (qty 2) ; l'entrée reste
  // en file pour le déstockage.
  const server = [serverOrder('srv-p1', [line('i1', 'm-basic', 2)])]
  const add = orderEntry('add-sync-1', [basic], { type: 'add', orderId: 'srv-p1' },
    { syncedOrderId: 'srv-p1', stockPending: true })
  const out = mergePendingOrders(server, [add], {})
  assert.equal(out.length, 1)
  assert.equal(out[0].items.length, 1, 'pas de ligne locale en double')
  assert.equal(out[0].items[0].qty, 2)
  assert.equal(out[0].subtotal, 360, 'total pas doublé')
})

test('pending : ajout synchronisé d’un nouveau plat déjà en base pas doublé', () => {
  const server = [serverOrder('srv-p2', [line('i1', 'm-basic', 1), line('i2', 'm-premium', 1)])]
  const add = orderEntry('add-sync-2', [premium], { type: 'add', orderId: 'srv-p2' },
    { syncedOrderId: 'srv-p2', stockPending: true })
  const out = mergePendingOrders(server, [add], {})
  assert.equal(out[0].items.length, 2)
  assert.equal(out[0].subtotal, 530)
})

test('pending : commande fusionnée synchronisée pas réaffichée en local', () => {
  // Fusionnée dans la commande ouverte de la table : son clientRef
  // n'est pas celui de l'entrée, seul syncedOrderId la rattache.
  const server = [serverOrder('srv-merged', [line('i1', 'm-basic', 3)], { clientRef: 'ref-creee' })]
  const entry = orderEntry('ref-fusionnee', [basic], {}, { syncedOrderId: 'srv-merged', stockPending: true })
  const out = mergePendingOrders(server, [entry], {})
  assert.equal(out.length, 1, 'pas de doublon local à côté de la commande fusionnée')
  assert.equal(out[0].id, 'srv-merged')
})

test('pending : synchronisée pas encore relue = locale résolue vers l’id exact', () => {
  const entry = orderEntry('ref-lag', [basic], {}, { syncedOrderId: 'srv-lag', stockPending: true })
  const out = mergePendingOrders([], [entry], {})
  assert.equal(out.length, 1)
  assert.equal(out[0].resolvedOrderId, 'srv-lag')
})

test('pending : ajout jamais fusionné dans une cible fermée ou annulée', () => {
  for (const target of [
    serverOrder('srv-closed', [line('i1', 'm-basic', 1)], { closed: true, status: 'servi', st: 'Servi' }),
    serverOrder('srv-annule', [line('i1', 'm-basic', 1)], { status: 'annule', st: 'Annulé' })
  ]) {
    const add = orderEntry('add-' + target.id, [premium], { type: 'add', orderId: target.id })
    const out = mergePendingOrders([target], [add], {})
    const shownTarget = out.find(o => o.id === target.id)
    assert.equal(shownTarget.items.length, 1, 'cible intacte : ' + target.id)
    assert.equal(shownTarget.subtotal, 180)
    const local = out.find(o => o.id === 'local-add-' + target.id)
    assert.ok(local, 'articles visibles en attente, pas perdus dans la cible')
    assert.equal(local.items[0].menu_item_id, 'm-premium')
    assert.equal(local.resolvedOrderId, target.id)
  }
})

test('pending : ajout synchronisé sur cible fermée déjà en base, rien réaffiché', () => {
  const server = [serverOrder('srv-cf', [line('i1', 'm-basic', 1), line('i2', 'm-premium', 1)],
    { closed: true, status: 'servi', st: 'Servi' })]
  const add = orderEntry('add-cf', [premium], { type: 'add', orderId: 'srv-cf' },
    { syncedOrderId: 'srv-cf', stockPending: true })
  const out = mergePendingOrders(server, [add], {})
  assert.equal(out.length, 1)
  assert.equal(out[0].items.length, 2)
})

// ------------------------------------------------------------------ pos-send
const rpcSb = (impl, log) => ({
  rpc: async (fn, args) => { log.push({ fn, args }); return impl(fn, args) }
})

test('pos-send : ajout sur orderId local résolu par client_ref après synchro', async () => {
  await clearQueue()
  const log = []
  const sb = rpcSb(async fn => {
    if (fn === 'staff_resolve_offline_order') return { data: 'srv-parent', error: null }
    if (fn === 'staff_add_items_to_order') return { data: 'srv-parent', error: null }
    return { data: [], error: null } // déstockage
  }, log)
  const res = await sendPosOrderOp(sb, {
    client_ref: 'add-local-1', kind: 'order', created_at: Date.now(),
    payload: { type: 'add', tableCode: 'S1', orderId: 'local-ref-parent', items: [premium] }
  })
  assert.equal(res.ok, true, 'plus de waiting éternel')
  assert.equal(log[0].fn, 'staff_resolve_offline_order')
  assert.equal(log[0].args.p_client_ref, 'ref-parent')
  const add = log.find(c => c.fn === 'staff_add_items_to_order')
  assert.equal(add.args.p_order, 'srv-parent', 'ajout sur la commande exacte résolue')
})

test('pos-send : ajout local, commande encore en file = waiting ; orphelin = 400', async () => {
  await clearQueue()
  const log = []
  const sb = rpcSb(async fn => {
    if (fn === 'staff_resolve_offline_order') return { data: null, error: null }
    return { data: 'srv-x', error: null }
  }, log)
  const old = Date.now() - 10 * 60_000
  // Commande locale encore en file : elle peut encore se synchroniser.
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-parent-file', payload: { type: 'new', tableCode: 'S1', items: [basic] } })
  let res = await sendPosOrderOp(sb, {
    client_ref: 'add-local-2', kind: 'order', created_at: old,
    payload: { type: 'add', tableCode: 'S1', orderId: 'local-ref-parent-file', items: [premium] }
  })
  assert.equal(res.waiting, true)
  assert.equal(log.filter(c => c.fn === 'staff_add_items_to_order').length, 0)
  // Commande disparue de la file et jamais synchronisée : refus signalé.
  await clearQueue()
  res = await sendPosOrderOp(sb, {
    client_ref: 'add-local-3', kind: 'order', created_at: old,
    payload: { type: 'add', tableCode: 'S1', orderId: 'local-ref-disparue', items: [premium] }
  })
  assert.equal(res.ok, false)
  assert.equal(res.status, 400, 'orphelin refusé, pas waiting éternel')
  assert.equal(log.filter(c => c.fn === 'staff_add_items_to_order').length, 0,
    'jamais fusionné dans une autre commande')
  await clearQueue()
})

test('pos-send : stockPending marque syncedOrderId, affichage sans doublon', async () => {
  await clearQueue()
  await enqueueGeneric({
    kind: 'order', client_ref: 'add-stock-1',
    payload: { type: 'add', tableCode: 'S1', orderId: 'srv-stock', items: [premium] }
  })
  const [entry] = await listGeneric()
  const log = []
  const sb = rpcSb(async fn => {
    if (fn === 'staff_add_items_to_order') return { data: 'srv-stock', error: null }
    if (fn === 'staff_deduct_recipe') throw new Error('Failed to fetch')
    return { data: [], error: null }
  }, log)
  const res = await sendPosOrderOp(sb, entry)
  assert.equal(res.ok, false)
  assert.equal(res.stockPending, true)
  const [kept] = await listGeneric()
  assert.equal(kept.syncedOrderId, 'srv-stock', 'entrée marquée synchronisée')
  // La base contient déjà l'ajout : l'affichage ne le double pas.
  const server = [serverOrder('srv-stock', [line('i1', 'm-basic', 1), line('i2', 'm-premium', 1)])]
  const out = mergePendingOrders(server, [kept], {})
  assert.equal(out[0].items.length, 2)
  assert.equal(out[0].subtotal, 530)
  await clearQueue()
})

// ------------------------------------------------------------- VersionWatcher
test('VersionWatcher : marqueur avant reload ne piège plus l’ancienne page', () => {
  const now = Date.parse('2026-12-20T21:00:00Z')
  // À jour : marqueur effacé.
  assert.deepEqual(
    decideVersionReload({ currentBuild: 'b2', serverBuild: 'b2', marker: { build: 'b2', at: now, tries: 1 }, now }),
    { reload: false, marker: null, clearMarker: true })
  // Nouveau build, pas de marqueur : reload.
  let d = decideVersionReload({ currentBuild: 'b1', serverBuild: 'b2', marker: null, now })
  assert.equal(d.reload, true)
  assert.deepEqual(d.marker, { build: 'b2', at: now, tries: 1 })
  // Piège d'origine : reload tenté pour b2 (ancien format), page
  // toujours en b1 (vieux cache) -> on réessaie au lieu de bloquer.
  const legacy = parseReloadMarker('b2')
  assert.deepEqual(legacy, { build: 'b2', at: 0, tries: 1 })
  d = decideVersionReload({ currentBuild: 'b1', serverBuild: 'b2', marker: legacy, now })
  assert.equal(d.reload, true, 'pas de blocage définitif')
  assert.equal(d.marker.tries, 2)
  // Anti-boucle : essai tout récent -> on attend le prochain contrôle.
  d = decideVersionReload({ currentBuild: 'b1', serverBuild: 'b2', marker: { build: 'b2', at: now - 5_000, tries: 2 }, now })
  assert.equal(d.reload, false)
  // Essais épuisés : longue pause, puis nouvel essai (jamais définitif).
  d = decideVersionReload({ currentBuild: 'b1', serverBuild: 'b2', marker: { build: 'b2', at: now - 120_000, tries: 5 }, now })
  assert.equal(d.reload, false)
  d = decideVersionReload({ currentBuild: 'b1', serverBuild: 'b2', marker: { build: 'b2', at: now - 11 * 60_000, tries: 5 }, now })
  assert.equal(d.reload, true)
  assert.equal(d.marker.tries, 1)
  // Reload réussi pour le build courant, serveur encore plus récent :
  // le marqueur ne bloque pas la mise à jour suivante.
  d = decideVersionReload({ currentBuild: 'b2', serverBuild: 'b3', marker: { build: 'b2', at: now - 5_000, tries: 1 }, now })
  assert.equal(d.reload, true)
  assert.deepEqual(d.marker, { build: 'b3', at: now, tries: 1 })
})

// --------------------------------------------------------------------- sw.js
function loadSw({ failAdds = new Set() } = {}) {
  const src = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
  const version = /const VERSION = '([^']+)'/.exec(src)[1]
  const handlers = {}
  const stores = new Map()
  const pathOf = req => new URL(typeof req === 'string' ? req : req.url, 'http://ridwane.test').pathname
  const makeCache = () => {
    const entries = new Map()
    return {
      entries,
      async add(req) {
        const p = pathOf(req)
        if (failAdds.has(p)) throw new Error('add failed ' + p)
        entries.set(p, { marker: p })
      },
      async match(req) { return entries.get(pathOf(req)) || undefined },
      async put(req, res) { entries.set(pathOf(req), res) },
      async delete(req) { return entries.delete(pathOf(req)) },
      async keys() { return [...entries.keys()].map(p => ({ url: 'http://ridwane.test' + p })) }
    }
  }
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, makeCache())
      return stores.get(name)
    },
    async keys() { return [...stores.keys()] },
    async delete(name) { return stores.delete(name) },
    async match(req) {
      for (const cache of stores.values()) {
        const hit = await cache.match(req)
        if (hit) return hit
      }
      return undefined
    }
  }
  let skipWaitingCalls = 0
  const self = {
    addEventListener: (type, fn) => { handlers[type] = fn },
    location: { origin: 'http://ridwane.test' },
    registration: {},
    clients: { claim: async () => {} },
    skipWaiting: async () => { skipWaitingCalls += 1 }
  }
  // Dans un SW, Request accepte les URL relatives ; Node non : on émule.
  class SwRequest {
    constructor(url, init) { this.url = new URL(url, 'http://ridwane.test').href; this.cache = init?.cache }
  }
  const sandbox = {
    self, caches, Request: SwRequest, Response, URL, console, setTimeout, clearTimeout,
    // Précache des pages (cache: 'reload') : servi ; le reste est hors-ligne.
    fetch: async req => {
      const p = pathOf(req)
      if (req?.cache !== 'reload' || failAdds.has(p)) throw new Error('offline')
      const res = new Response('<script src="/_next/static/app.js"></script>', { status: 200 })
      Object.defineProperty(res, 'redirected', { value: p === '/pos' })
      return res
    }
  }
  vm.runInNewContext(src, sandbox)
  const fire = type => {
    const event = { waitUntil(p) { this.promise = p }, respondWith(p) { this.response = p } }
    handlers[type](event)
    return event
  }
  return { handlers, stores, caches, version, fire, skipWaiting: () => skipWaitingCalls }
}

test('sw.js : précache shell incomplet = installation reportée, pas de skipWaiting', async () => {
  const sw = loadSw({ failAdds: new Set(['/pos']) })
  const event = sw.fire('install')
  await assert.rejects(event.promise, /Précache shell incomplet/)
  assert.equal(sw.skipWaiting(), 0, 'l’ancien SW continue de contrôler')
})

test('sw.js : échec best-effort (photo) n’empêche pas l’installation', async () => {
  const sw = loadSw({ failAdds: new Set(['/produits/cafe.webp', '/favicon.png']) })
  const event = sw.fire('install')
  await event.promise
  assert.equal(sw.skipWaiting(), 1)
  const cache = sw.stores.get(sw.version)
  for (const p of ['/', '/login', '/pos', '/offline.html']) {
    assert.ok(cache.entries.has(p), 'shell critique précaché : ' + p)
  }
  // Redirection recopiée (sinon le navigateur refuse la page hors-ligne) + JS de la page.
  assert.equal(cache.entries.get('/pos').redirected, false)
  assert.ok(cache.entries.has('/_next/static/app.js'))
})

test('sw.js : activate ne supprime l’ancien cache que si le shell est complet', async () => {
  // Nouveau cache incomplet : l'ancien est conservé (secours hors-ligne).
  let sw = loadSw()
  const old = await sw.caches.open('ridwane-offline-v8')
  await old.add('/pos')
  await sw.caches.open(sw.version) // vide : précache raté
  await sw.fire('activate').promise
  assert.ok(sw.stores.has('ridwane-offline-v8'), 'ancien cache conservé')

  // Nouveau cache complet : l'ancien est supprimé.
  sw = loadSw()
  const old2 = await sw.caches.open('ridwane-offline-v8')
  await old2.add('/pos')
  const fresh = await sw.caches.open(sw.version)
  for (const p of ['/', '/login', '/pos', '/offline.html']) await fresh.add(p)
  await sw.fire('activate').promise
  assert.equal(sw.stores.has('ridwane-offline-v8'), false, 'ancien cache supprimé')
})

test('sw.js : navigation hors-ligne retombe sur l’ancien cache conservé', async () => {
  const sw = loadSw()
  const old = await sw.caches.open('ridwane-offline-v8')
  old.entries.set('/pos', { marker: 'ancienne-page-pos' })
  await sw.caches.open(sw.version) // nouveau cache sans la page
  const event = { request: { method: 'GET', mode: 'navigate', url: 'http://ridwane.test/pos' } }
  event.respondWith = p => { event.response = p }
  event.waitUntil = () => {}
  sw.handlers.fetch(event)
  const res = await event.response
  assert.equal(res.marker, 'ancienne-page-pos')
})
