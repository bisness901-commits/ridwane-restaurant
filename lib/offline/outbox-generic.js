/**
 * File d'attente hors-ligne GÉNÉRIQUE (IndexedDB) — Pilier 6.
 *
 * Extension de lib/offline/outbox.js (qui ne gère que les commandes) : cette
 * file accepte les opérations à rejouer quand le réseau revient —
 * commande, paiement, mutations — avec le même contrat. Le STOCK en est
 * EXCLU (mouvements non idempotents : un rejeu doublerait l'effet) :
 *   - `client_ref` unique (idempotence côté serveur, comme outbox.js)
 *   - backoff exponentiel (2 s, 4 s, 8 s … 60 s max), 8 essais max
 *   - `flushGeneric(send)` renvoie tout dans l'ordre d'arrivée
 *   - `startAutoSyncGeneric` : relance sur l'event 'online' + toutes les 30 s
 *
 * Stockage : même base IndexedDB 'cafe-dugout' que outbox.js, mais version 2
 * (nouvel object store 'outbox_generic'). L'upgrade crée les deux stores
 * s'ils manquent, donc l'ordre d'import des deux modules n'a pas d'importance.
 *
 * Entrée : { client_ref, kind, payload, created_at, tries, next_at }
 * `payload` est libre : c'est exactement ce que `send` recevra (ex. pour un
 * paiement : { order_id, amount, method, phone } ; le `send` fourni par
 * PosProvider choisit l'endpoint / la RPC à appeler selon `kind`).
 * KINDS liste TOUTES les opérations prévues (phases 1 à 3 du « tout
 * hors-ligne », Eod 05/12) pour que les phases 2 et 3 n'aient pas à y
 * toucher : seuls les handlers (lib/offline/dispatch.js) restent à
 * brancher — 'order' et 'payment' sont branchés, les autres attendent
 * leur phase (un kind sans handler est refusé en 400 par le dispatch).
 *
 * DÉPENDANCES (20/12) : une entrée qui vise une commande encore en file
 * (paiement, ajout, mutation sur id local-…) ne part JAMAIS avant elle.
 * Si la commande échoue, est refusée ou n'est pas encore due, le
 * dépendant reste en file sans consommer d'essai — un paiement local ne
 * doit jamais payer une autre commande (même table, même plat) parce que
 * la sienne ne s'est pas synchronisée. Quand la commande part, son id
 * serveur est réécrit dans les dépendants (resolvedOrderId / orderId).
 */

import { newClientRef } from './outbox'

const DB_NAME = 'cafe-dugout'
const DB_VERSION = 4
const STORE = 'outbox_generic'
const LEGACY_STORE = 'outbox'
const CACHE_STORE = 'offline_cache'
const MAX_TRIES = 8

export const KINDS = ['order', 'payment', 'stock_move', 'status', 'item_qty', 'cancel_order', 'expense', 'expense_delete', 'dish_save', 'dish_toggle', 'dish_delete', 'close_order', 'move_order', 'reassign_order', 'set_note', 'pay_whole', 'op']

/** Kinds REFUSÉS hors-ligne, jamais mis en file, jamais envoyés : le
 *  stock (mouvements delta non idempotents — un rejeu doublerait le
 *  mouvement ; seul staff_deduct_recipe, supposé idempotent côté SQL,
 *  est rappelé par pos-send après une commande) et pay_whole (chemin
 *  de paiement mort, non branché). KINDS les garde pour reconnaître
 *  d'éventuelles anciennes entrées : le dispatch les refuse en 500
 *  (gardées, visibles), enqueueGeneric refuse de les créer. */
export const REFUSED_KINDS = [
  'pay_whole',
  'stock_move', 'stock_in', 'stock_out', 'stock_use', 'stock_count',
  'deduct_recipe'
]

const isLocalId = id => typeof id === 'string' && id.startsWith('local-')

/** client_ref propriétaire d'un id local d'article (local-<ref>-<n>) ou
 *  de commande (local-<ref>). Le ref peut contenir des tirets (UUID) :
 *  pour un article on retire le dernier segment numérique. */
export function localOwnerRef(id) {
  if (!isLocalId(id)) return null
  const rest = id.slice(6)
  const m = /^(.+)-(\d+)$/.exec(rest)
  return m ? m[1] : rest
}

/**
 * client_ref des entrées de file dont celle-ci DÉPEND : la commande
 * locale qu'elle vise (orderClientRef, orderId local-…, dependencyClientRefs
 * explicites posés par PosProvider) et les entrées propriétaires des
 * articles locaux qu'elle paie / modifie (items[].id, itemId local-…).
 * Tant qu'une de ces entrées est en file sans avoir réussi, celle-ci
 * attend (voir flushGeneric).
 */
export function dependencyRefsOf(entry) {
  const p = entry?.payload || {}
  const refs = new Set()
  if (p.orderClientRef) refs.add(p.orderClientRef)
  for (const r of p.dependencyClientRefs || []) if (r) refs.add(r)
  if (isLocalId(p.orderId)) refs.add(p.orderId.slice(6))
  const itemRef = localOwnerRef(p.itemId)
  if (itemRef) refs.add(itemRef)
  for (const it of p.items || []) {
    const r = localOwnerRef(it?.id)
    if (r) refs.add(r)
  }
  refs.delete(entry?.client_ref)
  return [...refs]
}

const hasIDB = () => typeof indexedDB !== 'undefined'

function openDb() {
  return new Promise((resolve, reject) => {
    if (!hasIDB()) return reject(new Error('IndexedDB indisponible'))
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      // Recrée le store historique si la base n'existait pas encore.
      if (!db.objectStoreNames.contains(LEGACY_STORE)) {
        const st = db.createObjectStore(LEGACY_STORE, { keyPath: 'client_ref' })
        st.createIndex('next_at', 'next_at')
      }
      if (!db.objectStoreNames.contains(STORE)) {
        const st = db.createObjectStore(STORE, { keyPath: 'client_ref' })
        st.createIndex('next_at', 'next_at')
        st.createIndex('kind', 'kind')
      }
      // v4 (Eod, 05/12) : aussi 'offline_cache' — sinon, quand ce module
      // ouvre la base en premier, cache.js ne déclenche jamais son upgrade
      // et les snapshots ne sont jamais écrits (bandeau Hors-ligne absent).
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE, { keyPath: 'key' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function tx(mode, fn) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode)
    const store = t.objectStore(STORE)
    const out = fn(store)
    t.oncomplete = () => resolve(out?.result ?? out)
    t.onerror = () => reject(t.error)
    t.onabort = () => reject(t.error)
  })
}

/** Met une opération en file. `entry` = { client_ref?, kind, payload } */
export async function enqueueGeneric(entry) {
  if (!KINDS.includes(entry?.kind)) throw new Error('kind invalide : ' + String(entry?.kind))
  if (REFUSED_KINDS.includes(entry.kind)) {
    throw new Error('kind refusé hors-ligne (stock / pay_whole : jamais en file) : ' + entry.kind)
  }
  const now = Date.now()
  const row = {
    client_ref: entry.client_ref || newClientRef(),
    kind: entry.kind,
    payload: entry.payload ?? null,
    created_at: now,
    tries: 0,
    next_at: now
  }
  await tx('readwrite', s => {
    s.put(row)
    return s
  })
  return row
}

/**
 * Lit toute la file, triée par heure de création.
 * LÈVE en cas d'erreur IndexedDB (20/12) : renvoyer [] faisait croire
 * à une file vide et PosProvider effaçait les commandes hors-ligne de
 * l'écran. L'appelant décide : refreshPending garde l'affichage actuel,
 * flushGeneric signale storageError sans rien envoyer ni supprimer.
 */
export async function listGeneric() {
  const db = await openDb()
  const rows = await new Promise((resolve, reject) => {
    const t = db.transaction(STORE, 'readonly')
    const req = t.objectStore(STORE).getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
    t.onabort = () => reject(t.error)
  })
  // getAll() renvoie l'ordre des clés (client_ref) : on trie par heure
  // de création, la plus ancienne d'abord (file + affichage).
  rows.sort((a, b) => (a.created_at || 0) - (b.created_at || 0))
  return rows
}

/** Nombre d'opérations en attente (badge de synchro). */
export async function countPendingGeneric() {
  return (await listGeneric()).length
}

export async function removeGeneric(client_ref) {
  await tx('readwrite', s => s.delete(client_ref))
}

/** Met à jour une entrée en file (ex. printedLocally après impression
 *  locale) sans toucher à created_at / tries / next_at. */
export async function updateGeneric(client_ref, patch) {
  await tx('readwrite', s => {
    const req = s.get(client_ref)
    req.onsuccess = () => {
      const row = req.result
      if (!row) return
      s.put({ ...row, ...(patch || {}) })
    }
    return req
  })
}

/**
 * La commande locale `clientRef` vient d'obtenir son id serveur : on le
 * réécrit dans toutes les entrées en file qui en dépendent (paiement,
 * ajout, mutation) — resolvedOrderId partout, et orderId local-… ->
 * id serveur. C'est LA résolution d'identité du paiement local : par
 * l'id serveur connu de SA commande, jamais par table + plat.
 * @returns {Promise<Array<{client_ref:string, payload:object}>>} entrées mises à jour
 */
export async function resolveLocalOrderDependents(clientRef, serverOrderId) {
  if (!clientRef || !serverOrderId || isLocalId(serverOrderId)) return []
  const updated = []
  for (const row of await listGeneric()) {
    if (row.client_ref === clientRef) continue
    if (!dependencyRefsOf(row).includes(clientRef)) continue
    const payload = { ...(row.payload || {}), resolvedOrderId: serverOrderId }
    if (payload.orderId === 'local-' + clientRef) payload.orderId = serverOrderId
    await updateGeneric(row.client_ref, { payload })
    updated.push({ client_ref: row.client_ref, payload })
  }
  return updated
}

async function markFailed(client_ref, tries) {
  const delay = Math.min(60_000, 2000 * Math.pow(2, tries)) // 2s, 4s, 8s … 60s max
  await tx('readwrite', s => {
    const req = s.get(client_ref)
    req.onsuccess = () => {
      const row = req.result
      if (!row) return
      row.tries = tries
      row.next_at = Date.now() + delay
      s.put(row)
    }
    return req
  })
}

/**
 * Tente d'envoyer toutes les opérations en attente, dans l'ordre.
 * @param {(entry) => Promise<object>} send  reçoit l'entrée complète
 *   ({ client_ref, kind, payload }) et choisit l'endpoint selon `kind`.
 *   Un `res.ok` / 400 / 409 retire l'entrée (400 = refusée par la
 *   validation, inutile de réessayer).
 * DÉPENDANCES : une entrée dont une dépendance (dependencyRefsOf) est
 * encore en file n'est pas envoyée tant que cette dépendance n'a pas
 * réussi DANS CE flush (ou n'a pas livré son orderId serveur, ex.
 * déstockage en attente) : elle reste en file, sans consommer d'essai,
 * comptée dans `waiting`. Si la commande échoue ou est refusée, son
 * paiement / ajout / mutation reste donc en file — jamais envoyé vers
 * une autre commande, jamais supprimé.
 * Erreur IndexedDB : rien n'est envoyé ni supprimé, `storageError:true`
 * et `remaining:null` (inconnu — l'affichage actuel doit être conservé).
 * @returns {{sent:number, failed:number, rejected:number, waiting:number,
 *            remaining:number|null, storageError?:boolean}}
 */
async function doFlushGeneric(send, { force = false } = {}) {
  let all
  try {
    all = await listGeneric()
  } catch {
    return { sent: 0, failed: 0, rejected: 0, waiting: 0, remaining: null, storageError: true }
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false && !force) {
    return { sent: 0, failed: 0, rejected: 0, waiting: 0, remaining: all.length }
  }
  // Entrées en conflit (paiement déjà payé ailleurs) : jamais
  // renvoyées, elles attendent l'abandon manuel — les tenter à chaque
  // flush ne faisait que consommer des essais et réveiller l'UI.
  const conflictCount = all.filter(r => r.conflict).length
  const rows = all
    .filter(r => !r.conflict && (force || r.next_at <= Date.now()))
    .sort((a, b) => a.created_at - b.created_at)
  // Tout ce qui est en file bloque ses dépendants jusqu'à preuve de
  // réussite dans ce flush : une dépendance pas encore due, en échec
  // ou refusée laisse le dépendant en file (waiting), sans essai consommé.
  const blocked = new Set(all.map(r => r.client_ref))
  let sent = 0
  let failed = 0
  let rejected = 0 // refusées par le serveur (400/409) : retirées, mais à signaler (20/12)
  // Passes successives : commande -> ajout -> paiement créés dans la
  // même milliseconde peuvent arriver dans n'importe quel ordre de
  // clés ; on rescane les entrées en attente tant qu'une passe a
  // débloqué quelque chose. Chaque entrée n'est tentée qu'une fois.
  let pending = [...rows]
  while (pending.length) {
    const stillWaiting = []
    let attempted = 0
    for (const row of pending) {
      if (dependencyRefsOf(row).some(ref => blocked.has(ref))) {
        stillWaiting.push(row)
        continue
      }
      attempted += 1
      let res = null
      try {
        res = await send(row)
      } catch {
        res = null
      }
      // Id serveur connu (commande créée, même si le déstockage doit être
      // rejoué) : les dépendants visent désormais CETTE commande — on
      // réécrit leur payload en base et dans la copie locale du flush.
      if (row.kind === 'order' && res?.orderId && !isLocalId(res.orderId)) {
        try {
          for (const u of await resolveLocalOrderDependents(row.client_ref, res.orderId)) {
            const dep = pending.find(r => r.client_ref === u.client_ref)
            if (dep) dep.payload = u.payload
          }
        } catch { /* la résolution par client_ref reste le repli (pay-send) */ }
      }
      try {
        if (res && (res.ok || res.status === 400 || res.status === 409)) {
          await removeGeneric(row.client_ref)
          if (res.ok) {
            sent += 1
            blocked.delete(row.client_ref) // dépendants débloqués dans ce flush
          } else {
            rejected += 1 // refusée : les dépendants restent bloqués / en file
          }
        } else {
          failed += 1
          // Commande synchronisée mais entrée gardée (déstockage à
          // rejouer) : marquer syncedOrderId pour que l'affichage
          // (pending-orders) ne double pas ses articles (20/12 c).
          if (row.kind === 'order' && res?.orderId && !isLocalId(res.orderId)) {
            await updateGeneric(row.client_ref, { syncedOrderId: res.orderId, stockPending: true })
          }
          await markFailed(row.client_ref, Math.min(MAX_TRIES, (row.tries || 0) + 1))
          // Échec mais commande créée (orderId connu, ex. déstockage à
          // rejouer) : les dépendants peuvent partir vers cette commande.
          if (res?.orderId && !isLocalId(res.orderId)) blocked.delete(row.client_ref)
        }
      } catch {
        // IndexedDB tombe pendant le flush : on s'arrête sans rien
        // supprimer de plus, l'affichage actuel est conservé côté UI.
        return { sent, failed, rejected, waiting: stillWaiting.length, remaining: null, storageError: true }
      }
    }
    pending = stillWaiting
    if (!attempted) break // plus rien ne peut se débloquer dans ce flush
  }
  const waiting = pending.length + conflictCount // dépendance ou conflit à abandonner
  let remaining = null
  let storageError = false
  try {
    remaining = (await listGeneric()).length
  } catch {
    storageError = true
  }
  return { sent, failed, rejected, waiting, remaining, ...(storageError ? { storageError } : {}) }
}

/**
 * Verrou de synchro (20/12 b) : UN SEUL flush à la fois.
 * - Dans l'onglet : les appels concurrents (timer 30 s, event online,
 *   bouton Renvoyer, fin d'un envoi immédiat) se mettent en file
 *   derrière le flush en cours, puis relisent la file à jour — jamais
 *   deux envois simultanés de la même entrée.
 * - Entre onglets du même navigateur : Web Locks (navigator.locks)
 *   quand disponible ; sinon le verrou d'onglet seul s'applique et
 *   l'idempotence serveur (client_ref) reste le filet.
 * Le callback `send` ne doit pas rappeler flushGeneric (interblocage).
 */
let flushChain = Promise.resolve()
export function flushGeneric(send, opts = {}) {
  const run = async () => {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null
    if (locks && typeof locks.request === 'function') {
      let started = false
      try {
        return await locks.request('ridwane-outbox-flush', { mode: 'exclusive' }, () => {
          started = true
          return doFlushGeneric(send, opts)
        })
      } catch (e) {
        if (started) throw e // le flush a tourné : ne jamais le rejouer
        // Web Locks refusé/indisponible : on flush quand même, protégé
        // par le verrou d'onglet ci-dessous.
      }
    }
    return doFlushGeneric(send, opts)
  }
  const result = flushChain.then(run, run)
  // La chaîne ne doit jamais rester rejetée pour l'appel suivant.
  flushChain = result.then(() => {}, () => {})
  return result
}

/** Relance automatiquement la file au retour du réseau / au démarrage. */
export function startAutoSyncGeneric(send, onResult) {
  if (typeof window === 'undefined') return () => {}
  const run = async () => {
    let r
    try {
      r = await flushGeneric(send)
    } catch {
      return // flushGeneric ne lève normalement pas ; filet de sécurité
    }
    if (onResult && (r.sent || r.failed || r.rejected || r.storageError)) onResult(r)
  }
  window.addEventListener('online', run)
  window.addEventListener('ridwane:queued', run)
  const timer = setInterval(run, 30_000) // filet de sécurité
  run()
  return () => {
    window.removeEventListener('online', run)
    window.removeEventListener('ridwane:queued', run)
    clearInterval(timer)
  }
}
