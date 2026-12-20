/**
 * Cache local des LECTURES hors-ligne (Phase 2, Eod 05/12).
 *
 * Principe (contrainte absolue d'Eod) : quand le Wi-Fi est allumé, tout
 * marche comme avant, en direct vers la base — le cache n'est JAMAIS lu
 * en ligne et n'ajoute AUCUN délai au chemin en ligne. Le cache n'est lu
 * QUE quand une lecture serveur échoue (réseau coupé / base injoignable).
 *
 * Écriture « write-through » fire-and-forget : après chaque lecture
 * serveur réussie, PosProvider sauvegarde le snapshot brut (lignes
 * v_orders_full, menu_items, …) sans jamais attendre ni bloquer le rendu
 * — saveSnapshot() n'attend rien et ne lève jamais d'erreur visible.
 *
 * Stockage : même base IndexedDB 'cafe-dugout' que outbox.js /
 * outbox-generic.js, VERSION 4 (object store 'offline_cache',
 * keyPath 'key'). onupgradeneeded crée les 3 stores s'ils manquent, donc
 * l'ordre d'import avec outbox-generic.js n'a pas d'importance.
 *
 * ATTENTION — ALIGNEMENT DES VERSIONS (v4, 05/12) : les 3 modules
 * ouvrent la base à la MÊME version et CHAQUE onupgradeneeded crée les
 * 3 stores. Avant (v3), seul ce module créait 'offline_cache' — mais
 * outbox.js ouvrait la base en premier, donc l'upgrade ne se déclenchait
 * jamais ici : le store n'existait pas, aucun snapshot n'était écrit,
 * et le bandeau « Hors-ligne » ne s'affichait jamais en pleine session.
 * Ouvrir avec une version INFÉRIEURE à la version actuelle lève
 * VersionError : ne jamais laisser un module en retard sur les autres.
 *
 * Ce module est autonome : il n'importe NI overlay.js NI dispatch.js
 * (Phase 1, en cours en parallèle) — le branchement overlay + cache sera
 * fait par le coordinateur dans PosProvider.
 *
 * Clés (données BRUTES serveur, jamais mappées — le mapping mapOrder /
 * mapDish / mapExpense se fait côté PosProvider au moment de servir) :
 *   'orders'        lignes brutes v_orders_full (30 j + TOUTES les
 *                   commandes ouvertes, même plus vieilles — voir
 *                   mergeLoadedOrders)
 *   'menu'          lignes brutes menu_items
 *   'categories'    lignes brutes categories
 *   'tables'        lignes brutes resto_tables
 *   'tables_public' lignes brutes v_tables_public (repli)
 *   'expenses'      lignes brutes expenses
 *   'serveuses'     lignes brutes staff (rôle serveur)
 *   'qrTables'      lignes brutes resto_tables (équipe connectée)
 *   'lowStock'      lignes brutes du RPC stock_low_cuisine
 *
 * Un snapshot très vieux (> 24 h) est TOUJOURS servi, avec son âge
 * affiché — jamais de refus silencieux : en pleine coupure, des données
 * d'hier valent mieux qu'un écran vide.
 */

const DB_NAME = 'cafe-dugout'
const DB_VERSION = 4
const STORE = 'offline_cache'
const LEGACY_STORE = 'outbox'
const GENERIC_STORE = 'outbox_generic'

export const CACHE_DB_VERSION = DB_VERSION
export const CACHE_STORE = STORE

export const CACHE_KEYS = {
  orders: 'orders',
  menu: 'menu',
  categories: 'categories',
  tables: 'tables',
  tables_public: 'tables_public',
  expenses: 'expenses',
  serveuses: 'serveuses',
  qrTables: 'qrTables',
  lowStock: 'lowStock'
}

/** Au-delà de cet âge, le snapshot est affiché comme « ancien » — mais
 *  il est quand même servi (voir en-tête). */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000

/** Limite de chargement des dépenses (relevée de 200 le 20/12 : au-delà,
 *  les anciennes dépenses disparaissaient des stats sans un mot).
 *  PosProvider avertit une fois quand la limite est atteinte. */
export const EXPENSES_LOAD_LIMIT = 5000

/** Fenêtre récente des commandes fermées / historique. */
export const ORDERS_RECENT_DAYS = 30
export const ORDERS_LOAD_LIMIT = 2000

/**
 * Fusionne les deux lectures de commandes de PosProvider : les 30
 * derniers jours ET toutes les commandes encore ouvertes (closed_at
 * null, non annulées), même ouvertes il y a plus de 30 jours (crédit
 * mensuel, reste oublié…) — une commande ouverte ne doit JAMAIS
 * disparaître de l'écran parce qu'elle est vieille. Déduplication par
 * id, tri par opened_at décroissant (comme la lecture serveur).
 */
export function mergeLoadedOrders(recentRows, openRows) {
  const byId = new Map()
  for (const row of [...(recentRows || []), ...(openRows || [])]) {
    if (row?.id && !byId.has(row.id)) byId.set(row.id, row)
  }
  return [...byId.values()].sort(
    (a, b) => new Date(b.opened_at || 0).getTime() - new Date(a.opened_at || 0).getTime()
  )
}

const hasIDB = () => typeof indexedDB !== 'undefined'

function openDb() {
  return new Promise((resolve, reject) => {
    if (!hasIDB()) return reject(new Error('IndexedDB indisponible'))
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      // Recrée les stores historiques si la base n'existait pas encore,
      // pour que l'ordre d'import avec outbox(-generic).js n'ait pas
      // d'importance — et pour que l'upgrade v2 → v3 ne perde rien.
      if (!db.objectStoreNames.contains(LEGACY_STORE)) {
        const st = db.createObjectStore(LEGACY_STORE, { keyPath: 'client_ref' })
        st.createIndex('next_at', 'next_at')
      }
      if (!db.objectStoreNames.contains(GENERIC_STORE)) {
        const st = db.createObjectStore(GENERIC_STORE, { keyPath: 'client_ref' })
        st.createIndex('next_at', 'next_at')
        st.createIndex('kind', 'kind')
      }
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'key' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/**
 * Sauvegarde un snapshot (données brutes serveur). Fire-and-forget :
 * ne bloque jamais l'appelant et ne lève jamais — une écriture cache
 * ratée (stockage plein, navigateur privé…) ne doit jamais casser le
 * chemin en ligne. `savedAt` (optionnel) ne sert qu'aux tests.
 */
export async function saveSnapshot(key, data, { savedAt } = {}) {
  try {
    const db = await openDb()
    await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, 'readwrite')
      t.objectStore(STORE).put({ key, data: data ?? null, saved_at: savedAt || Date.now() })
      t.oncomplete = () => resolve()
      t.onerror = () => reject(t.error)
      t.onabort = () => reject(t.error)
    })
  } catch {
    /* écriture cache silencieuse : jamais bloquante, jamais visible */
  }
}

/**
 * Lit un snapshot. Retourne { data, saved_at } ou null (clé absente,
 * base indisponible, erreur de lecture). Ne lève jamais.
 */
export async function loadSnapshot(key) {
  try {
    const db = await openDb()
    const row = await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, 'readonly')
      const req = t.objectStore(STORE).get(key)
      req.onsuccess = () => resolve(req.result || null)
      req.onerror = () => reject(req.error)
    })
    if (!row) return null
    return { data: row.data ?? null, saved_at: row.saved_at }
  } catch {
    return null
  }
}

/** Efface tous les snapshots (ne touche jamais aux files outbox). */
export async function clearSnapshots() {
  try {
    const db = await openDb()
    await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, 'readwrite')
      t.objectStore(STORE).clear()
      t.oncomplete = () => resolve()
      t.onerror = () => reject(t.error)
      t.onabort = () => reject(t.error)
    })
  } catch {
    /* silencieux, comme saveSnapshot */
  }
}

/**
 * Âge / heure d'un snapshot, pour l'affichage (« données de HH:MM »).
 * @returns {{ hhmm: string, ageMinutes: number }} — hhmm = heure locale
 *   de la sauvegarde (format 24 h, ex. « 19:41 »), ageMinutes = minutes
 *   écoulées depuis la sauvegarde.
 */
export function snapshotAge(saved_at) {
  const t = Number(saved_at) || 0
  const hhmm = new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
  const ageMinutes = Math.max(0, Math.floor((Date.now() - t) / 60000))
  return { hhmm, ageMinutes }
}

/** Vrai quand le snapshot a plus de 24 h — servi quand même, avec son âge affiché. */
export function isStale(saved_at) {
  return Date.now() - (Number(saved_at) || 0) > STALE_AFTER_MS
}
