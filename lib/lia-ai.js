/**
 * Lia côté client — exécute l'action JSON renvoyée par /api/lia (Gemini).
 *
 * Lia comprend d'abord par règles (lib/assistant.js, sans clé, hors-ligne).
 * Quand les règles ne comprennent pas, Gemini comprend le français libre et
 * renvoie une action JSON ; c'est CE fichier qui l'exécute, avec les mêmes
 * fonctions PosProvider que les onglets (placeOrder, payItems, setStatus…).
 *
 * Règles de sécurité (appliquées AVANT toute écriture) :
 *  - le rôle est vérifié ici (en plus du prompt Gemini) : une serveuse ne
 *    peut pas toucher au stock, au menu, aux stats, ni supprimer/clôturer ;
 *    la cuisine ne peut pas prendre de commande ni encaisser.
 *  - la table doit exister ; pour ajouter / payer / changer un statut, la
 *    table doit avoir UNE commande ouverte (toutes, pas seulement celles
 *    d'aujourd'hui) ; plusieurs commandes ouvertes = ambigu, on demande.
 *  - les plats doivent exister au menu (résolus par matchItem, comme les
 *    règles) ; pour un paiement, ils doivent être dans la commande, avec
 *    une quantité impayée suffisante.
 *  - le moyen de paiement doit être un des 5 (Bankily, Masrvi, Sedad,
 *    Click, Espèces) ; le montant est recalculé ici au prix carte
 *    (60 MRU le produit « importé »), jamais cru sur parole.
 *  - en cas d'échec de validation, on renvoie un message clair SANS rien
 *    exécuter. On ne devine jamais une table, un plat ou un moyen.
 *
 * executeAiAction(action, api, ctx) -> { text, goto? }.
 *   api : objet PosProvider (placeOrder, addItems, setStatus, payItems…).
 *   ctx : { menu, tables, orders, role, staff } (données déjà chargées).
 */
import { matchItem, normalize } from './assistant'
import { can, countedOrders, OP_CODE, serviceDayKey, TAKEAWAY_ENABLED, TAKEAWAY_PRICE } from './config'

/** Joli nombre en français (10, 1,5…). */
function fmt(n) {
  return Number(n || 0).toLocaleString('fr-FR', { maximumFractionDigits: 3 })
}

/** Niveau d'accès de chaque onglet (comme lib/config.js TABS). */
const TAB_LEVELS = {
  new: 'o', orders: 'g', paylist: 'g', hist: 'g', kds: 'k',
  stock: 'm', kstock: 'k', inventory: 'm', stats: 'a', menu: 'a',
  qr: 'a', delivery: 'm', closing: 'm',
  accounting: 'a', recipes: 'a'
}
const TAB_LABELS = {
  new: 'Nouvelle commande', orders: 'Commandes', paylist: 'Liste paiement',
  hist: 'Historique', kds: 'Écran Cuisine', stock: 'Stock Magasin',
  kstock: 'Stock Cuisine', inventory: 'Inventaire', stats: 'Statistiques',
  menu: 'Menu & Produits', qr: 'QR des tables',
  delivery: 'Livreurs & Quartiers', closing: 'Clôture',
  accounting: 'Comptabilité', recipes: 'Fiches techniques'
}

function describeAction(type) {
  return {
    place_order: 'prendre une commande', add_items: 'ajouter des plats à une commande',
    pay_items: 'encaisser des produits', pay_table: 'encaisser une table',
    set_status: 'changer le statut d’une commande', stats_today: 'voir les statistiques',
    list_orders: 'lister les commandes', order_status: 'voir le détail d’une commande',
    tables_free: 'voir les tables libres', goto: 'naviguer dans l’appli',
    add_dish: 'ajouter un plat au menu'
  }[type] || 'faire ça'
}

/** Ce que chaque rôle peut faire via Lia (en plus de question/answer). */
const KNOWN_TYPES = new Set([
  'place_order', 'add_items', 'pay_items', 'pay_table', 'set_status',
  'list_orders', 'order_status', 'stats_today', 'tables_free', 'goto',
  'question', 'answer', 'forbidden', 'add_dish'
])

function roleAllows(role, type, extra) {
  // Le menu est admin seulement (comme l'onglet Menu & Produits) :
  // ni le gérant, ni les serveuses, ni la cuisine ne peuvent y toucher.
  if (type === 'add_dish') return role === 'admin'
  if (role === 'admin' || role === 'gerant') return true
  if (role === 'cuisine') {
    if (type === 'set_status') return ['pret', 'servi', 'attente'].includes(extra)
    return ['list_orders', 'order_status', 'tables_free', 'goto', 'question', 'answer'].includes(type)
  }
  if (role === 'serveur') {
    // La serveuse sert les plats (Servi) ; c'est la cuisine qui met en Prêt.
    if (type === 'set_status') return extra === 'servi'
    return ['place_order', 'add_items', 'pay_items', 'pay_table', 'list_orders', 'order_status', 'tables_free', 'goto', 'question', 'answer'].includes(type)
  }
  return ['list_orders', 'order_status', 'tables_free', 'goto', 'question', 'answer'].includes(type)
}

/** Retrouve une table par son code ("S8") ou son libellé ("Table 8 · Salle", "la 8"). */
function findTable(ref, tables) {
  const r = normalize(String(ref || ''))
  if (!r) return null
  const byCode = (tables || []).find(t => normalize(t.code) === r)
  if (byCode) return { table: byCode }
  const byLabel = (tables || []).filter(t => normalize(t.label || '').includes(r))
  if (byLabel.length === 1) return { table: byLabel[0] }
  if (byLabel.length > 1) return { ambiguous: byLabel }
  const num = r.match(/(\d+)/)
  if (num) {
    const byNum = (tables || []).filter(t => normalize(t.label || '').includes('table ' + num[1]))
    if (byNum.length === 1) return { table: byNum[0] }
    if (byNum.length > 1) return { ambiguous: byNum }
  }
  return null
}

/** Toutes les commandes ouvertes (une commande d'hier soir compte aussi).
 *  Commandes récap exclues (countedOrders) : un récap resté ouvert après
 *  un échec d'impression n'est pas une vente — Lia ne le liste pas, ne
 *  bloque pas sa table et n'ajoute/encaisse jamais dessus. */
function todayOpenOrders(orders) {
  return countedOrders(orders).filter(o => o && o.status !== 'annule' && !o.closed)
}

/** La commande ouverte d'une table ; { ambiguous } si plusieurs (matin/soir). */
function openOrderFor(tableCode, orders) {
  const list = todayOpenOrders(orders).filter(o => o.tableCode === tableCode).sort((a, b) => b.t - a.t)
  if (!list.length) return null
  if (list.length > 1) return { ambiguous: list }
  return list[0]
}
const ambiguousOrderText = (table, list) =>
  `${table.label} a ${list.length} commandes ouvertes (${list
    .map(o => 'CD-' + String(o.no ?? '').padStart(4, '0') + ' reste ' + fmt(Math.max(0, Number(o.subtotal || 0) - Number(o.paid || 0))) + ' MRU')
    .join(' · ')}) : laquelle ? Précise dans l’onglet Commandes.`

/** Résout des plats nommés par Gemini contre le menu (noms exacts, match flou).
 *  Quantité > 20 (plafond serveur par ligne, doublons fusionnés inclus) :
 *  jamais plafonnée en silence — elle est signalée dans overLimit et
 *  l'appelant refuse l'envoi entier en le disant. */
function resolveMenuItems(items, menu) {
  const lines = []
  const missing = []
  const ambiguous = []
  const overLimit = []
  for (const it of items || []) {
    const m = matchItem(it.name || '', menu)
    if (!m) { missing.push(it.name || '?'); continue }
    if (m.ambiguous) { ambiguous.push({ name: it.name, options: m.ambiguous }); continue }
    const note = typeof it.note === 'string' ? it.note.slice(0, 140) : ''
    const qty = Math.max(1, Math.round(Number(it.qty) || 1))
    const dup = lines.find(l => l.id === m.item.id && l.note === note)
    if (dup) dup.qty += qty
    else lines.push({ id: m.item.id, name: m.item.name, price: m.item.price, qty, note })
  }
  for (const l of lines) {
    if (l.qty > 20) overLimit.push({ name: l.name, qty: l.qty })
  }
  return { lines, missing, ambiguous, overLimit }
}

const overLimitText = overLimit =>
  'Quantité trop grande : ' + overLimit.map(o => `${o.qty} × ${o.name}`).join(', ') +
  ' (maximum 20 par plat et par envoi). Rien n’a été envoyé — corrige la quantité ou divise en deux envois.'

/** Normalise un moyen de paiement vers son libellé français (Bankily, Masrvi, Sedad, Click, Espèces). */
function normalizeMethod(m) {
  const k = normalize(String(m || ''))
  if (!k) return null
  for (const label of Object.keys(OP_CODE)) {
    if (normalize(label) === k) return label
  }
  const aliases = { masrivi: 'Masrvi', especes: 'Espèces', cash: 'Espèces', liquide: 'Espèces', espece: 'Espèces' }
  return aliases[k] || null
}

/** Résout une table nommée par Gemini ; renvoie { table } ou un message d'erreur. */
function resolveTable(ref, tables) {
  const found = findTable(ref, tables)
  if (!found) return { error: `Je ne trouve pas la table « ${ref} ». Vérifie le numéro.` }
  if (found.ambiguous) {
    return { error: 'Quelle table : ' + found.ambiguous.map(t => t.label).join(', ') + ' ?' }
  }
  return { table: found.table }
}

export async function executeAiAction(action, api, ctx = {}) {
  const res = await executeAiActionInner(action, api, ctx)
  if (res?.goto && (!TAB_LEVELS[res.goto] || !can(ctx.role || '', TAB_LEVELS[res.goto]) ||
      (ctx.role === 'cuisine' && res.goto !== 'kds' && res.goto !== 'kstock'))) {
    const { goto, ...rest } = res
    return rest
  }
  return res
}

async function executeAiActionInner(action, api, ctx = {}) {
  try {
    const role = ctx.role || ''
    const menu = ctx.menu || []
    const tables = ctx.tables || []
    const orders = ctx.orders || []
    const type = action?.type
    if (!type) return { text: 'Je n’ai pas compris.' }
    if (type === 'question' || type === 'answer') return { text: action.text || '…' }
    if (type === 'forbidden') return { text: action.text || 'Je ne peux pas faire ça avec ton profil. Demande à l’admin.' }
    // Type inconnu (pas une action Lia) : ce n'est pas un problème de rôle.
    if (!KNOWN_TYPES.has(type)) return { text: 'Je n’ai pas compris.' }

    if (!roleAllows(role, type, action.status)) {
      return { text: `Je ne peux pas : ${describeAction(type)} avec ton profil. Demande à l’admin ou au gérant.` }
    }

    switch (type) {
      case 'place_order': {
        const r = resolveTable(action.table, tables)
        if (r.error) return { text: r.error }
        const table = r.table
        const { lines, missing, ambiguous, overLimit } = resolveMenuItems(action.items, menu)
        if (missing.length) return { text: `Je ne trouve pas au menu : ${missing.join(', ')}. Vérifie le nom.` }
        if (ambiguous.length) return { text: 'Tu parles de quel plat : ' + ambiguous.map(a => `${a.name} (${a.options.map(o => o.name).join(', ')})`).join(' ; ') + ' ?' }
        if (overLimit.length) return { text: overLimitText(overLimit) }
        if (!lines.length) return { text: 'Quels plats veux-tu commander ?' }
        const total = lines.reduce((a, l) => a + l.price * l.qty, 0)
        const desc = lines.map(l => `${l.qty} ${l.name}`).join(', ')
        const open = openOrderFor(table.code, orders)
        if (open?.ambiguous) return { text: ambiguousOrderText(table, open.ambiguous) }
        const payload = lines.map(l => ({ id: l.id, qty: l.qty, note: l.note || null }))
        if (open) {
          // La table a déjà une commande ouverte : on ajoute dedans
          // (staff_place_order fusionne — jamais deux commandes ouvertes).
          const addRes = await api.addItems(open, payload)
          if (addRes?.queued) return { text: `Hors-ligne : ajouté sur ${table.label} (${desc}) — la commande partira seule dès que le réseau revient.`, goto: 'orders' }
          if (!addRes?.ok) return { text: 'Ça n’a pas marché : l’ajout a été refusé.' }
          return { text: `Ajouté à la commande en cours sur ${table.label} : ${desc} (${fmt(total)} MRU).`, goto: 'orders' }
        }
        const orderRes = await api.placeOrder(table.code, payload, null)
        if (orderRes?.queued) return { text: `Hors-ligne : commande gardée pour ${table.label} (${desc}) — elle partira seule dès que le réseau revient.`, goto: 'orders' }
        if (!orderRes?.ok) return { text: 'Ça n’a pas marché : la commande a été refusée.' }
        return { text: `Commande créée pour ${table.label} : ${desc} — total ${fmt(total)} MRU.`, goto: 'orders' }
      }

      case 'add_items': {
        const r = resolveTable(action.table, tables)
        if (r.error) return { text: r.error }
        const table = r.table
        const open = openOrderFor(table.code, orders)
        if (open?.ambiguous) return { text: ambiguousOrderText(table, open.ambiguous) }
        if (!open) return { text: `Aucune commande ouverte sur ${table.label}. Dis-moi « Prends … pour ${table.label} » pour en créer une.` }
        const { lines, missing, ambiguous, overLimit } = resolveMenuItems(action.items, menu)
        if (missing.length) return { text: `Je ne trouve pas au menu : ${missing.join(', ')}. Vérifie le nom.` }
        if (ambiguous.length) return { text: 'Tu parles de quel plat : ' + ambiguous.map(a => `${a.name} (${a.options.map(o => o.name).join(', ')})`).join(' ; ') + ' ?' }
        if (overLimit.length) return { text: overLimitText(overLimit) }
        if (!lines.length) return { text: 'Quels plats veux-tu ajouter ?' }
        const total = lines.reduce((a, l) => a + l.price * l.qty, 0)
        const desc = lines.map(l => `${l.qty} ${l.name}`).join(', ')
        const addRes = await api.addItems(open, lines.map(l => ({ id: l.id, qty: l.qty, note: l.note || null })))
        if (addRes?.queued) return { text: `Hors-ligne : ajouté sur ${table.label} (${desc}) — la commande partira seule dès que le réseau revient.`, goto: 'orders' }
        if (!addRes?.ok) return { text: 'Ça n’a pas marché : l’ajout a été refusé.' }
        return { text: `Ajouté sur ${table.label} : ${desc} (${fmt(total)} MRU).`, goto: 'orders' }
      }

      case 'pay_items': {
        const method = normalizeMethod(action.method)
        if (!method) return { text: 'Par quel moyen ? (Bankily, Masrvi, Sedad, Click ou Espèces)' }
        const r = resolveTable(action.table, tables)
        if (r.error) return { text: r.error }
        const table = r.table
        const open = openOrderFor(table.code, orders)
        if (open?.ambiguous) return { text: ambiguousOrderText(table, open.ambiguous) }
        if (!open) return { text: `Aucune commande ouverte sur ${table.label} — rien à encaisser.` }
        const toPay = []
        const problems = []
        for (const it of action.items || []) {
          const m = matchItem(it.name || '', open.items || [])
          if (!m || (!m.item && !m.ambiguous)) { problems.push(`« ${it.name} » n’est pas dans la commande de ${table.label}`); continue }
          // Même plat sur plusieurs lignes (notes différentes) : on répartit
          // la quantité sur les lignes impayées au lieu de bloquer.
          const candidates = m.ambiguous
            ? (m.ambiguous.every(o => o.name === m.ambiguous[0].name) ? m.ambiguous : null)
            : [m.item]
          if (!candidates) { problems.push(`« ${it.name} » : plusieurs plats possibles (${[...new Set(m.ambiguous.map(o => o.name))].join(', ')})`); continue }
          let qty = Math.max(1, Math.round(Number(it.qty) || 1))
          const unpaidTotal = candidates.reduce((a, l) => a + Math.max(0, l.qty - (l.paidQty || 0)) - toPay.filter(x => x.id === l.id).reduce((b, x) => b + x.qty, 0), 0)
          if (qty > unpaidTotal) { problems.push(`${candidates[0].name} : seulement ${unpaidTotal} impayé(s)`); continue }
          for (const line of candidates) {
            if (!qty) break
            const already = toPay.filter(x => x.id === line.id).reduce((b, x) => b + x.qty, 0)
            const take = Math.min(qty, Math.max(0, line.qty - (line.paidQty || 0) - already))
            if (!take) continue
            const unit = it.takeaway && TAKEAWAY_ENABLED ? TAKEAWAY_PRICE : line.price
            toPay.push({ id: line.id, name: line.name, qty: take, takeaway: !!it.takeaway, unit, amount: take * unit })
            qty -= take
          }
        }
        if (problems.length) return { text: problems.join('\n') }
        if (!toPay.length) return { text: 'Quels produits veux-tu encaisser ?' }
        const total = toPay.reduce((a, l) => a + l.amount, 0)
        const ok = await api.payItems(
          open.id,
          toPay.map(l => ({ id: l.id, qty: l.qty, takeaway: l.takeaway })),
          [{ method, amount: total, phone: action.phone || '' }]
        )
        if (!ok) return { text: 'Ça n’a pas marché : le paiement a été refusé.' }
        const desc = toPay.map(l => `${l.qty} ${l.name}${l.takeaway ? ' (importé)' : ''}`).join(', ')
        const left = Math.max(0, (Number(open.subtotal || 0) - Number(open.paid || 0)) - total)
        return { text: `Payé sur ${table.label} : ${desc} — ${fmt(total)} MRU en ${method}. Reste à payer : ${fmt(left)} MRU.`, goto: 'paylist' }
      }

      case 'pay_table': {
        const method = normalizeMethod(action.method)
        if (!method) return { text: 'Par quel moyen ? (Bankily, Masrvi, Sedad, Click ou Espèces)' }
        const r = resolveTable(action.table, tables)
        if (r.error) return { text: r.error }
        const table = r.table
        const open = openOrderFor(table.code, orders)
        if (open?.ambiguous) return { text: ambiguousOrderText(table, open.ambiguous) }
        if (!open) return { text: `Aucune commande ouverte sur ${table.label} — rien à encaisser.` }
        const toPay = (open.items || [])
          .filter(l => (l.qty - (l.paidQty || 0)) > 0)
          .map(l => ({ id: l.id, name: l.name, qty: l.qty - (l.paidQty || 0), amount: (l.qty - (l.paidQty || 0)) * l.price }))
        if (!toPay.length) return { text: `Tout est déjà payé sur ${table.label}.` }
        const total = toPay.reduce((a, l) => a + l.amount, 0)
        const ok = await api.payItems(
          open.id,
          toPay.map(l => ({ id: l.id, qty: l.qty, takeaway: false })),
          [{ method, amount: total, phone: action.phone || '' }]
        )
        if (!ok) return { text: 'Ça n’a pas marché : le paiement a été refusé.' }
        return { text: `Table ${table.label} soldée : ${fmt(total)} MRU en ${method} (${toPay.map(l => `${l.qty} ${l.name}`).join(', ')}).`, goto: 'paylist' }
      }

      case 'set_status': {
        const r = resolveTable(action.table, tables)
        if (r.error) return { text: r.error }
        const table = r.table
        const open = openOrderFor(table.code, orders)
        if (open?.ambiguous) return { text: ambiguousOrderText(table, open.ambiguous) }
        if (!open) return { text: `Aucune commande ouverte sur ${table.label}.` }
        const label = { pret: 'Prêt', servi: 'Servi', attente: 'Attente' }[action.status]
        if (!label) return { text: 'Statut inconnu (Prêt, Servi ou Attente).' }
        const ok = await api.setStatus(open.id, label)
        if (!ok) return { text: 'Ça n’a pas marché : le statut a été refusé.' }
        const no = open.no ? 'CD-' + String(open.no).padStart(4, '0') : ''
        return { text: `${table.label} : commande ${no} passée en « ${label} ».`, goto: 'orders' }
      }

      case 'list_orders': {
        const list = todayOpenOrders(orders)
        if (!list.length) return { text: 'Aucune commande ouverte pour l’instant.' }
        const lines = list.map(o => `• ${o.table} — ${o.by || '—'} — ${o.st || o.status} — reste ${fmt(Math.max(0, Number(o.subtotal || 0) - Number(o.paid || 0)))} MRU sur ${fmt(o.subtotal)} MRU`).join('\n')
        return { text: `Commandes ouvertes (${list.length}) :\n${lines}`, goto: 'orders' }
      }

      case 'order_status': {
        const r = resolveTable(action.table, tables)
        if (r.error) return { text: r.error }
        const table = r.table
        const open = openOrderFor(table.code, orders)
        if (open?.ambiguous) return { text: ambiguousOrderText(table, open.ambiguous) }
        if (!open) return { text: `Aucune commande ouverte sur ${table.label}.` }
        const lines = (open.items || []).map(i => `• ${i.qty} ${i.name} — ${fmt(i.price)} MRU${i.paidQty ? ` (${i.paidQty} payé(s))` : ''}`).join('\n')
        return {
          text: `${table.label} — ${open.by || ''} — ${open.st || open.status}\n${lines}\nTotal : ${fmt(open.subtotal)} MRU · Payé : ${fmt(open.paid)} MRU · Reste : ${fmt(Math.max(0, Number(open.subtotal || 0) - Number(open.paid || 0)))} MRU.`,
          goto: 'orders'
        }
      }

      case 'stats_today': {
        // Jour de SERVICE de Nouakchott (7h -> 7h, UTC = GMT), classé sur
        // l'heure d'ouverture comme Statistiques : après minuit, la soirée
        // de la veille compte encore, quel que soit le fuseau de l'appareil.
        // Commandes récap exclues (countedOrders).
        const svcToday = serviceDayKey(Date.now())
        const rows = countedOrders(orders).filter(o =>
          o && o.status !== 'annule' && serviceDayKey(o.t) === svcToday
        )
        if (!rows.length) return { text: 'Aucune commande aujourd’hui pour l’instant.' }
        const revenue = rows.reduce((a, o) => a + Number(o.paid || 0), 0)
        const due = rows.reduce((a, o) => a + Math.max(0, Number(o.subtotal || 0) - Number(o.paid || 0)), 0)
        const byMethod = {}
        for (const o of rows) {
          for (const p of o.pays || []) byMethod[p.op || ''] = (byMethod[p.op || ''] || 0) + Number(p.amt || 0)
        }
        const methods = Object.entries(byMethod).map(([k, v]) => `${k} : ${fmt(v)} MRU`).join(' · ')
        return {
          text: `Aujourd’hui : ${rows.length} commande(s), ${fmt(revenue)} MRU encaissés, ${fmt(due)} MRU restent à encaisser.${methods ? '\nPar moyen — ' + methods + '.' : ''}`,
          goto: 'stats'
        }
      }

      case 'tables_free': {
        const busy = new Set(todayOpenOrders(orders).map(o => o.tableCode))
        const free = (tables || []).filter(t => t.is_active !== false && !busy.has(t.code))
        if (!free.length) return { text: 'Aucune table libre pour l’instant.' }
        return { text: `Tables libres (${free.length}) : ${free.map(t => t.label).join(', ')}.` }
      }

      case 'goto': {
        const tab = action.tab
        if (!TAB_LEVELS[tab]) return { text: 'Je ne connais pas cet onglet.' }
        if (!can(role, TAB_LEVELS[tab])) return { text: `Tu n’as pas accès à l’onglet ${TAB_LABELS[tab]} avec ton profil.` }
        return { text: `J’ouvre l’onglet ${TAB_LABELS[tab]}.`, goto: tab }
      }

      case 'add_dish': {
        // Ajouter un plat au menu en français libre (Eod, 26/11 soir :
        // « on parle avec lui pour ajouter des produits… tout tout »).
        // Admin seulement (roleAllows). La catégorie arrive en slug
        // (ex. "jus") ; on accepte aussi le libellé ("Jus").
        const name = String(action.name || '').trim()
        const price = Math.round(Number(action.price) || 0)
        const catRef = String(action.category || '').trim()
        if (!name) return { text: 'Comment s’appelle le nouveau plat ?' }
        if (!price || price <= 0) return { text: `Quel prix pour ${name} ?` }
        if (!catRef) return { text: `Dans quelle rubrique : ${(api.categories || []).map(c => c.label || c.slug).join(', ')} ?` }
        const cats = api.categories || []
        const bySlug = cats.find(c => normalize(c.slug) === normalize(catRef))
        const byLabel = cats.find(c => normalize(c.label || '') === normalize(catRef))
        const cat = bySlug || byLabel
        if (!cat) return { text: `Je ne connais pas la rubrique « ${catRef} ». Rubriques : ${cats.map(c => c.label || c.slug).join(', ')}.` }
        const normName = normalize(name)
        const existing = (menu || []).find(d => normalize(d.name) === normName)
        if (existing) return { text: `${existing.name} existe déjà au menu (${fmt(existing.price)} MRU, ${existing.cat}).` }
        const displayName = name.charAt(0).toUpperCase() + name.slice(1)
        await api.saveDish({ name: displayName, desc: '', cat: cat.slug, price, img: '' }, null)
        await api.refresh()
        return { text: `Plat ajouté au menu : ${displayName} à ${fmt(price)} MRU (${cat.label || cat.slug}).`, goto: 'menu' }
      }

      default:
        return { text: 'Je n’ai pas compris.' }
    }
  } catch (e) {
    return { text: 'Ça n’a pas marché : ' + (e?.message || 'erreur inconnue') }
  }
}
