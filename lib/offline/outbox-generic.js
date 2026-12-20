/**
 * File d'attente hors-ligne GÉNÉRIQUE (IndexedDB) — Pilier 6.
 *
 * Extension de lib/offline/outbox.js (qui ne gère que les commandes) : cette
 * file accepte n'importe quel type d'opération à rejouer quand le réseau
 * revient — commande, paiement, mouvement de stock — avec le même contrat :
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
 */

import { newClientRef } from './outbox'

const DB_NAME = 'cafe-dugout'
const DB_VERSION = 4
const STORE = 'outbox_generic'
const LEGACY_STORE = 'outbox'
const CACHE_STORE = 'offline_cache'
const MAX_TRIES = 8

export const KINDS = ['order', 'payment', 'stock_move', 'status', 'item_qty', 'cancel_order', 'expense', 'expense_delete', 'dish_save', 'dish_toggle', 'dish_delete', 'close_order', 'move_order', 'reassign_order', 'set_note', 'pay_whole']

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

export async function listGeneric() {
  try {
    const db = await openDb()
    const rows = await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, 'readonly')
      const req = t.objectStore(STORE).getAll()
      req.onsuccess = () => resolve(req.result || [])
      req.onerror = () => reject(req.error)
    })
    // getAll() renvoie l'ordre des clés (client_ref) : on trie par heure
    // de création, la plus ancienne d'abord (file + affichage).
    rows.sort((a, b) => (a.created_at || 0) - (b.created_at || 0))
    return rows
  } catch {
    return []
  }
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
 * @param {(entry) => Promise<Response>} send  ex. entry => fetch('/api/...', {...})
 *   `send` reçoit l'entrée complète ({ client_ref, kind, payload }) et choisit
 *   l'endpoint selon `kind`. Un `res.ok` / 400 / 409 retire l'entrée
 *   (400 = refusée par la validation, inutile de réessayer).
 * @returns {{sent:number, failed:number, remaining:number}}
 */
export async function flushGeneric(send, { force = false } = {}) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false && !force) {
    return { sent: 0, failed: 0, remaining: (await listGeneric()).length }
  }
  const rows = (await listGeneric())
    .filter(r => force || r.next_at <= Date.now())
    .sort((a, b) => a.created_at - b.created_at)
  let sent = 0
  let failed = 0
  let rejected = 0 // refusées par le serveur (400/409) : retirées, mais à signaler (20/12)
  for (const row of rows) {
    try {
      const res = await send(row)
      if (res.ok || res.status === 400 || res.status === 409) {
        await removeGeneric(row.client_ref)
        if (res.ok) sent += 1
        else rejected += 1
      } else {
        failed += 1
        await markFailed(row.client_ref, Math.min(MAX_TRIES, (row.tries || 0) + 1))
      }
    } catch {
      failed += 1
      await markFailed(row.client_ref, Math.min(MAX_TRIES, (row.tries || 0) + 1))
    }
  }
  return { sent, failed, rejected, remaining: (await listGeneric()).length }
}

/** Relance automatiquement la file au retour du réseau / au démarrage. */
export function startAutoSyncGeneric(send, onResult) {
  if (typeof window === 'undefined') return () => {}
  const run = async () => {
    const r = await flushGeneric(send)
    if (onResult && (r.sent || r.failed || r.rejected)) onResult(r)
  }
  window.addEventListener('online', run)
  const timer = setInterval(run, 30_000) // filet de sécurité
  run()
  return () => {
    window.removeEventListener('online', run)
    clearInterval(timer)
  }
}
