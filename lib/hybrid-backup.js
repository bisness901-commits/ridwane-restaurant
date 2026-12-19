/**
 * Sauvegarde hybride locale — Pilier 6.
 *
 * But : même sans réseau (et même si Supabase est injoignable), les données
 * du restaurant ne sont jamais perdues : une copie JSON complète est écrite
 * dans un dossier choisi par le gérant sur le PC du café.
 *
 * Priorité des supports :
 *   1. File System Access API (Chrome / Edge, desktop) : le gérant choisit
 *      UNE FOIS le dossier (ex. `C:\CafeDugout\Sauvegardes`) ; le handle du
 *      dossier est conservé dans IndexedDB (un handle ne tient pas dans
 *      localStorage) et la permission est re-demandée si besoin.
 *      Fichier écrit : `restaurant_backup.json` (écrasé à chaque sauvegarde).
 *   2. Repli IndexedDB : si l'API est absente (Firefox, Safari, mobile), la
 *      sauvegarde est stockée dans IndexedDB (clé `restaurant_backup`) et
 *      peut être téléchargée via `downloadBackup()`.
 *
 * Ce module ne touche PAS à lib/offline/outbox.js : il le complète.
 * `getSyncStatus()` compte aussi les files d'attente (commandes + générique)
 * pour alimenter le badge de synchro.
 */

const BACKUP_FILE = 'restaurant_backup.json'
const DB_NAME = 'cafe-dugout-backup'
const DB_VERSION = 1
const STORE = 'meta'
const HANDLE_KEY = 'backup_folder_handle'
const DATA_KEY = 'restaurant_backup'
const LAST_SYNCED_KEY = 'dugout-last-synced'
const LAST_BACKUP_KEY = 'dugout-last-backup'

export const isFileSystemAccessSupported = () =>
  typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function'

const hasIDB = () => typeof indexedDB !== 'undefined'

function openMetaDb() {
  return new Promise((resolve, reject) => {
    if (!hasIDB()) return reject(new Error('IndexedDB indisponible'))
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function metaGet(key) {
  try {
    const db = await openMetaDb()
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, 'readonly')
      const req = t.objectStore(STORE).get(key)
      req.onsuccess = () => resolve(req.result?.value ?? null)
      req.onerror = () => reject(req.error)
    })
  } catch {
    return null
  }
}

async function metaPut(key, value) {
  const db = await openMetaDb()
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, 'readwrite')
    t.objectStore(STORE).put({ key, value })
    t.oncomplete = () => resolve()
    t.onerror = () => reject(t.error)
  })
}

async function metaDelete(key) {
  try {
    const db = await openMetaDb()
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE, 'readwrite')
      t.objectStore(STORE).delete(key)
      t.oncomplete = () => resolve()
      t.onerror = () => reject(t.error)
    })
  } catch {
    /* ignore */
  }
}

async function ensurePermission(handle, mode = 'readwrite') {
  if (!handle) return false
  try {
    if ((await handle.queryPermission({ mode })) === 'granted') return true
    return (await handle.requestPermission({ mode })) === 'granted'
  } catch {
    return false
  }
}

/**
 * Ouvre le sélecteur de dossier (geste utilisateur requis) et mémorise le
 * dossier choisi. À appeler depuis le bouton « Choisir le dossier de
 * sauvegarde » (SyncBadge). Retourne { ok, name?, reason? }.
 */
export async function chooseBackupFolder() {
  if (!isFileSystemAccessSupported()) {
    return { ok: false, reason: 'unsupported', message: 'Ce navigateur ne permet pas de choisir un dossier : la sauvegarde restera dans le navigateur (IndexedDB).' }
  }
  try {
    const handle = await window.showDirectoryPicker({ id: 'cafe-dugout-backup', mode: 'readwrite' })
    if (!(await ensurePermission(handle))) {
      return { ok: false, reason: 'denied', message: 'Permission refusée pour ce dossier.' }
    }
    await metaPut(HANDLE_KEY, handle)
    return { ok: true, name: handle.name }
  } catch (e) {
    // AbortError = l'utilisateur a fermé le sélecteur sans choisir.
    if (e?.name === 'AbortError') return { ok: false, reason: 'cancelled' }
    return { ok: false, reason: 'error', message: String(e?.message || e) }
  }
}

/** Dossier mémorisé (ou null). Vérifie / re-demande la permission si besoin. */
export async function getBackupFolder() {
  if (!isFileSystemAccessSupported()) return null
  const handle = await metaGet(HANDLE_KEY)
  if (!handle) return null
  if (!(await ensurePermission(handle))) return null
  return handle
}

export async function getBackupFolderName() {
  const h = await getBackupFolder()
  return h?.name || null
}

export async function clearBackupFolder() {
  await metaDelete(HANDLE_KEY)
}

function buildPayload(data) {
  return JSON.stringify(
    { app: 'cafe-dugout', version: 1, exported_at: new Date().toISOString(), data: data ?? null },
    null,
    2
  )
}

/**
 * Écrit la sauvegarde. `data` = objet libre (ex. { orders, menu, tables,
 * exportedBy }). Retourne { ok, where: 'folder'|'indexeddb', name?, at }.
 * Ne jette pas : en cas d'échec dossier, bascule sur IndexedDB.
 */
export async function saveBackup(data) {
  const text = buildPayload(data)
  const at = new Date().toISOString()
  const folder = await getBackupFolder()
  if (folder) {
    try {
      const fileHandle = await folder.getFileHandle(BACKUP_FILE, { create: true })
      const writable = await fileHandle.createWritable()
      await writable.write(text)
      await writable.close()
      try {
        localStorage.setItem(LAST_BACKUP_KEY, at)
      } catch {
        /* stockage local indisponible */
      }
      return { ok: true, where: 'folder', name: folder.name, at }
    } catch (e) {
      // Dossier perdu / permission révoquée : on bascule sur IndexedDB.
      await metaPut(DATA_KEY, text)
      return { ok: true, where: 'indexeddb', at, warning: String(e?.message || e) }
    }
  }
  await metaPut(DATA_KEY, text)
  try {
    localStorage.setItem(LAST_BACKUP_KEY, at)
  } catch {
    /* ignore */
  }
  return { ok: true, where: 'indexeddb', at }
}

/** Relit la dernière sauvegarde (dossier, sinon IndexedDB). Retourne l'objet parsé ou null. */
export async function readBackup() {
  const folder = await getBackupFolder()
  if (folder) {
    try {
      const fileHandle = await folder.getFileHandle(BACKUP_FILE)
      const file = await fileHandle.getFile()
      return JSON.parse(await file.text())
    } catch {
      /* fichier absent ou illisible : on essaie le repli IndexedDB */
    }
  }
  const text = await metaGet(DATA_KEY)
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Télécharge la dernière sauvegarde en fichier (repli quand pas de dossier). */
export async function downloadBackup() {
  const payload = await readBackup()
  if (!payload) return { ok: false, reason: 'empty' }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = BACKUP_FILE
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
  return { ok: true }
}

/** Horodatage ISO de la dernière synchro réussie (ou null). */
export function getLastSyncedAt() {
  try {
    return localStorage.getItem(LAST_SYNCED_KEY)
  } catch {
    return null
  }
}

/** À appeler après un flush réussi : enregistre l'heure de synchro. */
export function markSynced() {
  const at = new Date().toISOString()
  try {
    localStorage.setItem(LAST_SYNCED_KEY, at)
  } catch {
    /* ignore */
  }
  return at
}

/**
 * État global pour le badge de synchro. Ne jette pas (retourne des zéros si
 * IndexedDB est indisponible). `pending` = commandes + opérations génériques
 * en attente d'envoi.
 */
export async function getSyncStatus() {
  let pending = 0
  try {
    const [{ listAll }, generic] = await Promise.all([
      import('./offline/outbox'),
      import('./offline/outbox-generic')
    ])
    const [a, b] = await Promise.all([listAll(), generic.listGeneric()])
    pending = a.length + b.length
  } catch {
    pending = 0
  }
  const online = typeof navigator === 'undefined' ? true : navigator.onLine
  let folderChosen = false
  try {
    folderChosen = !!(await metaGet(HANDLE_KEY))
  } catch {
    folderChosen = false
  }
  let lastBackupAt = null
  try {
    lastBackupAt = localStorage.getItem(LAST_BACKUP_KEY)
  } catch {
    lastBackupAt = null
  }
  return {
    online,
    pending,
    synced: online && pending === 0,
    folderChosen,
    lastSyncedAt: getLastSyncedAt(),
    lastBackupAt
  }
}
