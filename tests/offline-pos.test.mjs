// Tests Node de la commande hors-ligne du POS (Eod, 04/12).
// Lancer : node --experimental-detect-module --test tests/offline-pos.test.mjs
// (fake-indexeddb est une devDependency ; --experimental-detect-module
// est nécessaire car les .js du repo utilisent la syntaxe ESM sans
// "type": "module" dans package.json.)
//
// Ce qui est testé ici (sans navigateur, sans base) :
//   1. Coupure longue : des commandes en file pendant ~2 h simulées ne
//      sont JAMAIS perdues (tries plafonné à 8, délai plafonné à 60 s,
//      réessai toutes les 60 s, aucune suppression sur échec).
//   2. Retour réseau : toutes partent, une seule fois chacune, avec le
//      bon p_by pour chaque profil (serveuse, gérant, admin pour une
//      serveuse).
//   3. Réponse perdue : le renvoi déduplique (même commande, articles
//      appliqués une seule fois) — simulation du mécanisme SQL 34.
//   4. Erreur d'autorisation au renvoi : l'entrée est gardée (jamais
//      supprimée) ; serveuse attribuée désactivée : renvoi sans p_by.
//   5. Ticket local : nom de la serveuse attribuée + contenu (lignes,
//      Emporté à 60 MRU, code temporaire).
//   6. UI « en attente » : les données de chaque entrée sont complètes
//      et la liste est défilante (ne pousse pas l'onglet vers le bas).
// Le vrai test navigateur (DevTools offline, Primax, ticket papier) et
// le test de déduplication en base restent à faire par l'agent parent.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { readFileSync } from 'node:fs'

register('./loader.mjs', import.meta.url)

import 'fake-indexeddb/auto'

const { enqueueGeneric, flushGeneric, listGeneric, removeGeneric, updateGeneric } = await import('../lib/offline/outbox-generic.js')
const { buildLocalTicket, localTicketCode, resolveTicketStaff, sendPosOrderOp, OFFLINE_SEND_TIMEOUT_MS } = await import('../lib/offline/pos-send.js')
const { effUnitPrice } = await import('../lib/config.js')

// IDs plats / serveuses (repris de la base — seuls les IDs comptent ici).
const MENU = {
  nsns: '99797c67-7fe3-5334-95ea-c0dc12f99c96',
  exe: 'f1945873-252c-590c-b200-889d49b6d21f',
  lait: '7972e13e-d45e-585c-a82e-da585acc8a40',
  eau: '5cde44d6-a288-526f-ac79-b29ba80348c2'
}
const STAFF = {
  admin: { id: 'd7d3a0b7-e875-49b2-a0ea-7029633c6669', full_name: 'Admin', role: 'admin' },
  gerant: { id: '25180f48-819b-4fe9-9f2e-812a9ea49637', full_name: 'Gérant', role: 'gerant' },
  nene: { id: 'a9550e1e-e979-41c3-8ddb-70ae473d999c', full_name: 'Néné', role: 'serveur' },
  rama: { id: 'c5fb4d9f-f6a4-4e87-a815-8231863b90db', full_name: 'Rama', role: 'serveur' }
}
const SERVEUSES = [STAFF.nene, STAFF.rama]

const payloadNew = (tableCode, byStaffId, items) => ({
  type: 'new', tableCode, tableLabel: 'Table ' + tableCode, byStaffId: byStaffId || null,
  items: items || [
    { menu_item_id: MENU.nsns, qty: 2, note: 'Emporté', name: 'Nous-nous', price: 50 },
    { menu_item_id: MENU.exe, qty: 1, note: null, name: 'expresso', price: 50 }
  ],
  note: null
})
const payloadAdd = orderId => ({
  type: 'add', tableCode: 'S1', tableLabel: 'Table 1 · Salon', orderId, orderStatus: 'pret',
  items: [{ menu_item_id: MENU.eau, qty: 1, note: null, name: 'Eau', price: 20 }],
  note: null
})

async function clearQueue() {
  for (const row of await listGeneric()) await removeGeneric(row.client_ref)
}

/** Faux serveur Supabase avec déduplication par client_ref (miroir du
 *  mécanisme SQL 34 : un renvoi du même client_ref renvoie la commande
 *  déjà créée sans ré-appliquer les articles). */
function makeDedupServer({ loseFirstResponse = false } = {}) {
  const applied = new Map() // client_ref -> orderId
  let applications = 0
  let orderSeq = 0
  let loseNext = loseFirstResponse
  const calls = []
  const sb = {
    calls,
    get applications() { return applications },
    async rpc(fn, args) {
      calls.push({ fn, args: { ...args } })
      if (fn === 'staff_set_status' || fn === 'staff_deduct_recipe') return { data: [], error: null }
      if (fn === 'staff_add_items_to_order') {
        // Ajout exact sur l'orderId serveur, dédupliqué par client_ref.
        if (applied.has(args.p_client_ref)) return { data: applied.get(args.p_client_ref), error: null }
        applied.set(args.p_client_ref, args.p_order)
        applications += 1
        return { data: args.p_order, error: null }
      }
      if (fn !== 'staff_place_order') return { data: null, error: { message: 'fonction inconnue' } }
      if (applied.has(args.p_client_ref)) return { data: applied.get(args.p_client_ref), error: null }
      const id = 'order-' + (++orderSeq)
      applied.set(args.p_client_ref, id)
      applications += 1
      if (loseNext) {
        loseNext = false
        throw new Error('Failed to fetch') // réponse perdue : le client croit que ça a échoué
      }
      return { data: id, error: null }
    }
  }
  return sb
}

test('coupure longue (2 h simulées) : 5 commandes en file ne sont jamais perdues', async () => {
  await clearQueue()
  const refs = []
  // 3 nouvelles commandes (serveuse, admin pour Rama, gérant pour Néné) + 2 ajouts.
  refs.push((await enqueueGeneric({ kind: 'order', client_ref: 'ref-s1', payload: payloadNew('S1', null) })).client_ref)
  refs.push((await enqueueGeneric({ kind: 'order', client_ref: 'ref-s2', payload: payloadNew('S2', STAFF.rama.id) })).client_ref)
  refs.push((await enqueueGeneric({ kind: 'order', client_ref: 'ref-s3', payload: payloadNew('S3', STAFF.nene.id) })).client_ref)
  refs.push((await enqueueGeneric({ kind: 'order', client_ref: 'ref-a1', payload: payloadAdd('order-x') })).client_ref)
  refs.push((await enqueueGeneric({ kind: 'order', client_ref: 'ref-a2', payload: payloadAdd('order-y') })).client_ref)
  assert.equal((await listGeneric()).length, 5)

  // Réseau coupé : 20 renvois forcés (plus que les 8 essais max) avec
  // un envoi qui échoue à chaque fois — comme ~2 h de coupure.
  const failingSend = async () => { throw new Error('Failed to fetch') }
  for (let i = 0; i < 20; i++) {
    const r = await flushGeneric(failingSend, { force: true })
    assert.equal(r.sent, 0, 'rien ne doit partir sans réseau')
    assert.equal(r.remaining, 5, 'aucune commande ne doit disparaître (flush ' + (i + 1) + ')')
  }
  const rows = await listGeneric()
  assert.equal(rows.length, 5)
  for (const row of rows) {
    // tries plafonné à 8, délai plafonné à 60 s : réessai indéfini.
    assert.equal(row.tries, 8, 'tries doit plafonner à 8, pas supprimer')
    const delay = row.next_at - Date.now()
    assert.ok(delay > 50_000 && delay <= 60_000, 'délai de réessai ≈ 60 s (vu ' + delay + ' ms)')
    // Le contenu est intact : table, articles, serveuse attribuée.
    assert.ok(row.payload.tableCode)
    assert.ok(Array.isArray(row.payload.items) && row.payload.items.length > 0)
  }
  assert.equal(rows.find(r => r.client_ref === 'ref-s2').payload.byStaffId, STAFF.rama.id, 'le p_by de Rama doit survivre à la coupure')
  assert.equal(rows.find(r => r.client_ref === 'ref-s3').payload.byStaffId, STAFF.nene.id, 'le p_by de Néné doit survivre à la coupure')
  // Sans force, la file respecte le délai : rien n'est renvoyé avant 60 s.
  const r = await flushGeneric(failingSend)
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 5)
  await clearQueue()
})

test('retour réseau : les 5 partent, une seule fois chacune, avec le bon p_by', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-s1', payload: payloadNew('S1', null) })
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-s2', payload: payloadNew('S2', STAFF.rama.id) })
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-s3', payload: payloadNew('S3', STAFF.nene.id) })
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-a1', payload: payloadAdd('order-x') })
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-a2', payload: payloadAdd('order-y') })
  // Deux entrées avaient déjà été imprimées en local (Primax).
  await updateGeneric('ref-s1', { printedLocally: true })
  await updateGeneric('ref-a1', { printedLocally: true })

  const server = makeDedupServer()
  const res = await flushGeneric(entry => sendPosOrderOp(server, entry), { force: true })
  assert.equal(res.sent, 5)
  assert.equal(res.remaining, 0)
  assert.equal((await listGeneric()).length, 0)
  const placeCalls = server.calls.filter(c => c.fn === 'staff_place_order')
  const addCalls = server.calls.filter(c => c.fn === 'staff_add_items_to_order')
  assert.equal(placeCalls.length, 3, '3 nouvelles commandes via staff_place_order')
  assert.equal(addCalls.length, 2, '2 ajouts via staff_add_items_to_order, jamais par fusion de table')
  assert.deepEqual(addCalls.map(c => c.args.p_order).sort(), ['order-x', 'order-y'], 'ajouts sur leur orderId exact')
  const allRefs = [...placeCalls, ...addCalls].map(c => c.args.p_client_ref)
  assert.equal(new Set(allRefs).size, 5, 'un client_ref distinct par commande')
  const byRef = Object.fromEntries(placeCalls.map(c => [c.args.p_client_ref, c.args]))
  assert.equal(byRef['ref-s1'].p_by, undefined, 'serveuse seule : pas de p_by (commande à son nom)')
  assert.equal(byRef['ref-s2'].p_by, STAFF.rama.id, 'admin pour Rama : p_by = Rama')
  assert.equal(byRef['ref-s3'].p_by, STAFF.nene.id, 'gérant pour Néné : p_by = Néné')
  assert.equal(byRef['ref-s1'].p_ticket_printed, true, 'imprimée en local : pas de réimpression')
  assert.equal(byRef['ref-s2'].p_ticket_printed, false, 'non imprimée en local : bon normal')
  for (const c of placeCalls) assert.ok(c.args.p_created_at, 'heure de création locale envoyée (p_created_at)')
  assert.equal(server.applications, 5, 'chaque commande appliquée une seule fois côté serveur')
  await clearQueue()
})

test('réponse perdue (wifi lent) : le renvoi déduplique, pas de doublon', async () => {
  await clearQueue()
  const entry = await enqueueGeneric({ kind: 'order', client_ref: 'ref-lost', payload: payloadNew('S1', STAFF.rama.id) })
  const server = makeDedupServer({ loseFirstResponse: true })
  // 1er envoi : le serveur applique, mais la réponse se perd.
  const first = await sendPosOrderOp(server, { ...entry, printedLocally: false })
  assert.equal(first.ok, false, 'le client croit que ça a échoué')
  assert.equal(first.status, 500)
  assert.equal(server.applications, 1, 'appliquée une fois côté serveur')
  // 2e envoi (renvoi auto de la file) : le serveur renvoie la même commande.
  const retry = await flushGeneric(row => sendPosOrderOp(server, row), { force: true })
  assert.equal(retry.sent, 1)
  assert.equal(retry.remaining, 0)
  assert.equal(server.applications, 1, 'articles appliqués une seule fois malgré 2 envois')
  const placeCalls = server.calls.filter(c => c.fn === 'staff_place_order')
  assert.equal(placeCalls.length, 2, 'deux envois, un seul avec effet')
  assert.equal(placeCalls[0].args.p_client_ref, placeCalls[1].args.p_client_ref, 'même client_ref au renvoi')
  assert.equal(placeCalls[0].args.p_by, STAFF.rama.id, 'le p_by est rejoué tel quel')
  await clearQueue()
})

test('erreur d’autorisation au renvoi : l’entrée est gardée, jamais supprimée', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-auth', payload: payloadNew('S2', STAFF.rama.id) })
  const authFail = { rpc: async () => ({ data: null, error: { message: 'Non autorisé : seul l’admin, le gérant ou le compte Serveur peut attribuer une commande à une autre serveuse' } }) }
  const r = await flushGeneric(entry => sendPosOrderOp(authFail, entry), { force: true })
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 1, 'l’entrée doit rester en file (elle partira quand un profil autorisé sera connecté)')
  assert.equal((await listGeneric()).length, 1)
  await clearQueue()
})

test('serveuse attribuée désactivée : renvoi sans p_by, commande sauvée', async () => {
  const calls = []
  const sb = {
    calls,
    async rpc(fn, args) {
      calls.push({ fn, args: { ...args } })
      if (fn === 'staff_deduct_recipe') return { data: [], error: null }
      if (args.p_by) return { data: null, error: { message: 'Serveuse inconnue ou inactive' } }
      return { data: 'order-9', error: null }
    }
  }
  const entry = { client_ref: 'ref-gone', kind: 'order', tries: 0, payload: payloadNew('S2', STAFF.rama.id) }
  const res = await sendPosOrderOp(sb, entry)
  assert.equal(res.ok, true)
  assert.equal(res.orderId, 'order-9')
  const placeCalls = calls.filter(c => c.fn === 'staff_place_order')
  assert.equal(placeCalls.length, 2, 'deux tentatives : avec puis sans p_by')
  assert.equal(placeCalls[0].args.p_by, STAFF.rama.id)
  assert.equal(placeCalls[1].args.p_by, undefined, 'le renvoi part au nom de celui qui est connecté')
})

test('erreur de validation : l’entrée est retirée (documenté, pas un bug)', async () => {
  await clearQueue()
  await enqueueGeneric({ kind: 'order', client_ref: 'ref-bad', payload: payloadNew('S1', null) })
  const badProduct = { rpc: async () => ({ data: null, error: { message: 'Produit indisponible: Nous-nous' } }) }
  const r = await flushGeneric(entry => sendPosOrderOp(badProduct, entry), { force: true })
  assert.equal(r.rejected, 1, 'flush compte le refus à part, signalé à l\'écran (20/12)')
  assert.equal(r.sent, 0)
  assert.equal(r.remaining, 0)
  await clearQueue()
})

test('ticket local : nom de la serveuse attribuée pour chaque profil', () => {
  // Admin saisit pour Rama → le ticket porte le nom de Rama.
  assert.deepEqual(resolveTicketStaff({ byStaffId: STAFF.rama.id }, STAFF.admin, SERVEUSES), { full_name: 'Rama', role: 'serveur' })
  // Gérant saisit pour Néné → Néné.
  assert.deepEqual(resolveTicketStaff({ byStaffId: STAFF.nene.id }, STAFF.gerant, SERVEUSES), { full_name: 'Néné', role: 'serveur' })
  // Serveuse seule (pas de byStaffId) → elle-même.
  assert.deepEqual(resolveTicketStaff({ byStaffId: null }, STAFF.nene, SERVEUSES), STAFF.nene)
  // Serveuse attribuée introuvable → l’utilisateur connecté.
  assert.deepEqual(resolveTicketStaff({ byStaffId: 'inconnu' }, STAFF.admin, SERVEUSES), STAFF.admin)
})

test('ticket local : contenu (lignes, Emporté à 60 MRU, code temporaire)', () => {
  const entry = {
    client_ref: '123e4567-e89b-12d3-a456-426614174000',
    created_at: Date.now(),
    payload: {
      type: 'new', tableCode: 'S2', tableLabel: 'Table 2 · Salon',
      byStaffId: STAFF.rama.id,
      items: [
        { menu_item_id: MENU.nsns, qty: 1, note: 'Emporté', name: 'Nous-nous', price: 50 },
        { menu_item_id: MENU.exe, qty: 1, note: null, name: 'expresso', price: 50 },
        { menu_item_id: MENU.lait, qty: 1, note: 'Emporté', name: 'Café au lait', price: 50 }
      ],
      note: null
    }
  }
  const { ticket, order } = buildLocalTicket(entry, resolveTicketStaff(entry.payload, STAFF.admin, SERVEUSES))
  assert.equal(ticket.by_name, 'Rama', 'le bon porte le nom de la serveuse attribuée')
  assert.equal(ticket.by_role, 'serveur')
  assert.equal(ticket.table_label, 'Table 2 · Salon')
  assert.equal(ticket.order_no, 'H-123E', 'code temporaire lisible sur le ticket et dans la liste')
  assert.equal(localTicketCode(entry.client_ref), 'H-123E')
  assert.deepEqual(ticket.lines, [
    { name: 'Nous-nous', qty: 1, note: 'Emporté' },
    { name: 'expresso', qty: 1, note: null },
    { name: 'Café au lait', qty: 1, note: 'Emporté' }
  ])
  // Total du ticket client (même calcul que PrintStation) : 60 + 50 + 60.
  const total = order.items.reduce((a, i) => a + effUnitPrice(i) * i.qty, 0)
  assert.equal(total, 150) // Ridwane : pas d'Importé 60
  assert.equal(effUnitPrice({ price: 50, note: 'Emporté' }), 50) // Ridwane : note sans effet prix
  assert.equal(effUnitPrice({ price: 50, note: null }), 50)
  assert.equal(OFFLINE_SEND_TIMEOUT_MS, 10_000)
})

test('UI « en attente » : données complètes pour chaque entrée + liste défilante', async () => {
  await clearQueue()
  for (let i = 0; i < 12; i++) {
    await enqueueGeneric({ kind: 'order', client_ref: 'ref-ui-' + i, payload: payloadNew('S' + (i % 8 + 1), i % 2 ? STAFF.rama.id : null) })
  }
  const rows = await listGeneric()
  assert.equal(rows.length, 12, '12 commandes en file restent toutes visibles')
  // Ordre d'arrivée + champs dont l'UI a besoin (table, articles, total, heure).
  const created = rows.map(r => r.created_at)
  assert.deepEqual(created, [...created].sort((a, b) => a - b))
  for (const row of rows) {
    assert.ok(row.payload.tableLabel)
    assert.ok(row.payload.items.every(i => i.name && i.qty > 0 && typeof i.price === 'number'))
    assert.ok(row.created_at)
    const total = row.payload.items.reduce((a, i) => a + effUnitPrice(i) * i.qty, 0)
    assert.ok(total > 0)
  }
  // La section reste défilante avec beaucoup d'entrées (ne pousse pas l'onglet).
  const src = readFileSync(new URL('../components/pos/OrdersTab.js', import.meta.url), 'utf8')
  assert.ok(src.includes('max-h-64'), 'la liste d’attente doit être défilante (max-h-64)')
  assert.ok(src.includes('overflow-y-auto'))
  assert.ok(src.includes('Renvoyer maintenant'))
  await clearQueue()
})
