/**
 * Opérations de gestion utilisables sans réseau : stock, clôture, livreurs,
 * quartiers, charges fixes, ingrédients, recettes.
 *
 * Une seule fonction SQL (staff_apply_op) reçoit chaque opération avec un
 * client_ref unique : un renvoi après une réponse perdue est ignoré côté base.
 * Les identifiants des nouvelles lignes sont créés ici : une opération peut
 * donc viser tout de suite un article ajouté sans réseau.
 */
import { newClientRef } from './outbox'
import { enqueueGeneric, listGeneric, updateGeneric } from './outbox-generic'
import { loadSnapshot, saveSnapshot } from './cache'
import { applyOps } from './ops-overlay'

const DIRECT_MS = 4000
const SEND_MS = 10_000
const READY_KEY = 'ridwane:ops-ready'
const NETWORK_RE = /failed to fetch|networkerror|network request failed|load failed|délai dépassé|fetch failed/i
const SESSION_RE = /jwt|expired|invalid token|unauthori[sz]ed|session|PGRST301|\b401\b/i
const MISSING_RE = /PGRST202|could not find the function/i

export const OP_LABEL = {
  stock_in: 'Entrée de stock', stock_out: 'Envoi en cuisine', stock_use: 'Consommation cuisine',
  stock_count: 'Comptage du stock', stock_item_add: 'Nouvel article', stock_item_update: 'Article modifié',
  closure_add: 'Clôture', zone_add: 'Nouveau quartier', zone_update: 'Tarif du quartier',
  courier_add: 'Nouveau livreur', courier_active: 'Livreur modifié', courier_assign: 'Livraison attribuée',
  courier_unassign: 'Livraison retirée', charge_add: 'Charge fixe', charge_delete: 'Charge fixe supprimée',
  ingredient_add: 'Nouvel ingrédient', ingredient_stock: 'Stock d’ingrédient', recipe_save: 'Recette'
}

export const newRowId = newClientRef
const offlineNow = () => typeof navigator !== 'undefined' && navigator.onLine === false
const errText = e => [e?.code, e?.message || e].filter(Boolean).join(' ')
const isNetwork = e => offlineNow() || NETWORK_RE.test(errText(e))
const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('Délai dépassé')), ms))])

/** La fonction SQL est-elle installée ? Retenu sur l'appareil : sans elle, on
 *  ne met rien en file (ces opérations ne partiraient jamais). */
const isReady = () => {
  try { return localStorage.getItem(READY_KEY) === '1' } catch { return false }
}
const setReady = v => {
  try { v ? localStorage.setItem(READY_KEY, '1') : localStorage.removeItem(READY_KEY) } catch { /* stockage indisponible */ }
}
export async function probeOps(sb) {
  try {
    const { error } = await sb.rpc('staff_apply_op', { p_ref: null, p_op: 'ping', p_args: {} })
    if (!error) setReady(true)
    else if (MISSING_RE.test(errText(error))) setReady(false)
  } catch { /* sans réseau : on garde ce qu'on savait */ }
}

/** Tous les identifiants (UUID) cités par une opération. */
const idsOf = p => new Set(JSON.stringify([p?.args, p?.orderId]).match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) || [])

const call = (sb, ref, payload, at) =>
  sb.rpc('staff_apply_op', {
    p_ref: ref,
    p_op: payload.op,
    p_args: payload.orderId ? { ...payload.args, order_id: payload.orderId } : payload.args,
    p_at: new Date(at).toISOString()
  })

/**
 * Exécute une opération, ou la garde en file sans réseau.
 * @param legacy appel direct d'avant, si la fonction SQL n'est pas installée
 * @returns {{queued:boolean}} — lève l'erreur de la base si elle refuse
 */
export async function runOp(sb, op, args, { orderId, legacy } = {}) {
  const ref = newClientRef()
  const at = Date.now()
  const payload = { op, args, ...(orderId ? { orderId } : {}) }
  const localOrder = String(orderId || '').startsWith('local-')
  // Des opérations attendent déjà : on passe derrière pour garder l'ordre.
  const queue = (await listGeneric().catch(() => [])).filter(e => e.kind === 'op' && !e.conflict)
  const waiting = queue.length > 0
  // Même article, livreur, commande… : attendre que l'opération d'avant soit
  // passée (une sortie ne doit pas partir avant son entrée).
  const mine = idsOf(payload)
  const before = queue.filter(e => [...idsOf(e.payload)].some(id => mine.has(id))).map(e => e.client_ref)
  if (before.length) payload.dependencyClientRefs = before

  if (!offlineNow() && !localOrder && !waiting) {
    try {
      const { error } = await withTimeout(call(sb, ref, payload, at), DIRECT_MS)
      if (!error) { setReady(true); return { queued: false } }
      if (MISSING_RE.test(errText(error))) {
        setReady(false)
        if (legacy) { await legacy(); return { queued: false } }
      }
      throw error
    } catch (e) {
      if (!isNetwork(e)) throw e
    }
  }
  if (!isReady()) throw new Error('Pas de connexion internet : vérifiez le Wi-Fi, puis réessayez.')
  await enqueueGeneric({ kind: 'op', client_ref: ref, payload })
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('ridwane:queued', { detail: op }))
  return { queued: true }
}

/** Envoyeur de la file (dispatch). Un refus de la base est gardé et signalé :
 *  une entrée de stock ne disparaît jamais en silence. */
export async function sendOp(sb, entry) {
  const p = entry?.payload || {}
  if (String(p.orderId || '').startsWith('local-')) return { ok: false, status: 500, waiting: true }
  try {
    const { error } = await withTimeout(call(sb, entry.client_ref, p, entry.created_at || Date.now()), SEND_MS)
    if (!error) return { ok: true, status: 200 }
    const msg = errText(error)
    if (NETWORK_RE.test(msg) || MISSING_RE.test(msg)) return { ok: false, status: 500 }
    if (SESSION_RE.test(msg)) return { ok: false, status: 401, sessionError: true }
    // Droits : un autre profil de l'appareil pourra l'envoyer.
    if (error.code === '42501') return { ok: false, status: 500 }
    // Code d'erreur Postgres = refus définitif ; sinon panne passagère.
    if (!/^(P0001|2[23]\w{3})$/.test(error.code || '')) return { ok: false, status: 500 }
    await updateGeneric(entry.client_ref, { conflict: true, conflictDetail: error.message })
    return { ok: false, status: 500, conflict: true }
  } catch {
    return { ok: false, status: 500 }
  }
}

/** Lecture avec copie locale : le serveur d'abord, la dernière copie sans réseau,
 *  puis les opérations encore en file par-dessus. */
export async function readList(list, fetcher) {
  let rows
  try {
    rows = offlineNow() ? null : await withTimeout(fetcher(), 8000)
    if (rows) saveSnapshot('ops:' + list, rows)
  } catch (e) {
    if (!isNetwork(e)) throw e
  }
  if (!rows) {
    const snap = await loadSnapshot('ops:' + list)
    if (!snap?.data) throw new Error('Sans réseau : ouvrez cet écran une fois avec le Wi-Fi pour le garder sur ce téléphone.')
    rows = snap.data
  }
  return applyOps(list, rows, await listGeneric().catch(() => []))
}
