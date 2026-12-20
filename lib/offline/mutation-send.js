/**
 * Envoi des AUTRES mutations hors-ligne (Phase 3, Eod 05/12 : « tout
 * les commandes les paiements les statistiques tout tout tout puisse
 * marcher sans la connexion »).
 *
 * Comme lib/offline/pos-send.js (commandes, 04/12) : ce module est
 * volontairement sans React (importable en Node pour les tests) — il ne
 * fait que l'appel vers la base. La file (IndexedDB), l'overlay local et
 * les toasts sont du côté de PosProvider (voir docs/PHASE3_BRANCHEMENT_
 * POSPROVIDER.md) ; le routage par kind est du côté de dispatch.js
 * (Phase 1) via registerMutationHandlers() ci-dessous.
 *
 * Contrat (le même que sendPosOrderOp) :
 *   sendMutationOp(sb, entry) -> { ok, status: 200|400|401|500, ... }
 *     200 = appliqué (ou déjà appliqué : rejeu idempotent)
 *     400 = refusé par la validation (à retirer de la file : réessayer
 *           ne servira à rien — ex. commande à crédit inexistante pour
 *           close_order, table cible déjà occupée pour move_order)
 *     401 = session expirée (à GARDER en file : partira après reconnexion)
 *     500 = réseau / serveur / droits (à GARDER : réessai toutes les 60 s,
 *           tries plafonné à 8, jamais supprimé — on ne supprime JAMAIS
 *           une vraie donnée pour une question de session ou de profil)
 *
 * Idempotence par kind (un renvoi après une réponse perdue ne doit
 * jamais appliquer deux fois) :
 *   status, item_qty, set_note, reassign_order, dish_toggle : valeur
 *     ABSOLUE (on pose la valeur, on n'ajoute rien) -> rejeu sans risque.
 *   cancel_order : delete (no-op si déjà supprimée) + repli cancel
 *     (no-op si déjà annulée) -> rejeu sans risque.
 *   close_order, move_order : update idempotent (closed_at déjà posé /
 *     table déjà changée -> 0 ligne, pas d'erreur) -> rejeu sans risque.
 *   expense, dish_save (insert) : upsert sur client_ref UNIQUE (SQL 36)
 *     -> le renvoi retrouve la ligne déjà créée, pas de doublon.
 *   expense_delete, dish_delete : delete par id (no-op si déjà parti).
 *   dish_save (update par id) : valeur absolue -> rejeu sans risque.
 *
 * REFUSÉS (jamais mis en file, jamais envoyés d'ici) :
 *   - 'pay_whole' (staff_record_payment) : api.pay n'est APPELÉ NULLE
 *     PART — ni par Lia (pay_table / pay_items passent par payItems /
 *     staff_pay_items, lib/lia-ai.js), ni par l'UI (PayDialog,
 *     QuickPayDialog, FloorPlan3D passent par payItems). C'est du code
 *     mort : l'implémenter créerait un chemin de paiement non testé.
 *     Les paiements par produit sont la Phase 2 (kind 'payment').
 *   - tout le stock ('stock_move', 'stock_in', 'stock_out', 'stock_use',
 *     'stock_count', 'deduct_recipe') : staff_stock_move,
 *     staff_kitchen_use et staff_stock_count insèrent UNE LIGNE DE
 *     MOUVEMENT à chaque appel (delta) — un rejeu doublerait le
 *     mouvement ; staff_stock_count recalcule son delta sur le stock
 *     du moment — un rejeu après un autre mouvement annulerait ce
 *     mouvement. Le stock RESTE EN LIGNE / EXCLU de la file (jamais
 *     mis en file : enqueueGeneric refuse ces kinds). Seule exception :
 *     staff_deduct_recipe, supposé idempotent côté SQL, rappelé par
 *     pos-send après chaque envoi de commande réussi, renvois compris.
 *
 * Payloads attendus (posés par PosProvider, voir la spec) :
 *   status:        { orderId, status }            status = valeur base
 *                                                 (attente|pret|servi|annule)
 *   item_qty:      { itemId, qty }                qty ABSOLUE (0 = ligne retirée)
 *   cancel_order:  { orderId }
 *   close_order:   { orderId }
 *   move_order:    { orderId, tableCode, tableLabel? }
 *   reassign_order:{ orderId, byStaffId, byName? }
 *   set_note:      { orderId, note }
 *   expense:       { label, amount }
 *   expense_delete:{ expenseId }
 *   dish_save:     { id?, name, description, category_slug, price,
 *                    image_url, needsPhoto?, photoDataUrl? }
 *   dish_toggle:   { dishId, isAvailable }
 *   dish_delete:   { dishId }
 */

import { REFUSED_KINDS } from './outbox-generic'

export { REFUSED_KINDS }

// Délai max d'un envoi (comme les commandes : au-delà, on considère
// l'opération « en file » — la réponse a peut-être été perdue ; le
// renvoi est idempotent, voir l'en-tête).
export const OFFLINE_MUTATION_TIMEOUT_MS = 10_000

/** Kinds que ce module sait envoyer (doivent être dans KINDS, Phase 1). */
export const MUTATION_KINDS = [
  'status', 'item_qty', 'cancel_order', 'close_order', 'move_order',
  'reassign_order', 'set_note', 'expense', 'expense_delete',
  'dish_save', 'dish_toggle', 'dish_delete'
]

// Kinds REFUSÉS (stock, pay_whole) : définis dans outbox-generic.js
// (enqueueGeneric refuse de les mettre en file), réexportés ici.

export const STOCK_REFUSAL =
  'Mouvement de stock non idempotent (chaque appel insère un mouvement / ' +
  'déduit toutes les lignes) : un rejeu doublerait l\u2019effet. Reste en ligne.'
export const PAY_WHOLE_REFUSAL =
  'pay_whole non branché : api.pay (staff_record_payment) n\u2019est appelé ' +
  'nulle part — Lia et l\u2019UI encaissent par payItems (Phase 2, kind payment).'

// Session morte : on GARDE l'entrée (elle partira après reconnexion).
const SESSION_RE = /jwt|expired|invalid token|unauthori[sz]ed|session expirée|PGRST301|\b401\b/i
// Erreur de validation côté serveur : réessayer ne servira à rien —
// la file retire l'entrée (comme flushGeneric le fait sur 400).
// Les erreurs d'AUTORISATION (« Non autorisé », RLS) n'en font PAS
// partie : elles dépendent du profil connecté au moment du renvoi —
// on réessaie tant qu'un profil autorisé n'a pas repris la file.
const VALIDATION_RE = /commande inconnue|table inconnue|produit (introuvable|indisponible)|quantité invalide|quantité comptée invalide|montant invalide|montant supérieur au reste|seule une commande à crédit|a déjà une commande en cours|serveuse inconnue ou inactive|catégorie inconnue|article introuvable|stock insuffisant|type de mouvement invalide|violates check constraint|duplicate key|trop d|aucun article|panier vide/i

const isSessionError = msg => SESSION_RE.test(String(msg || ''))
const isValidationError = msg => VALIDATION_RE.test(String(msg || ''))

const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Délai dépassé')), ms))
  ])

/** Erreur renvoyée par la base -> { ok:false, status } selon le contrat. */
function classifyError(err) {
  const msg = err?.message || ''
  if (isSessionError(msg)) return { ok: false, status: 401, sessionError: true }
  if (isValidationError(msg)) return { ok: false, status: 400 }
  return { ok: false, status: 500 }
}

const callRpc = (sb, fn, args) =>
  withTimeout(sb.rpc(fn, args), OFFLINE_MUTATION_TIMEOUT_MS)
const callQuery = promise => withTimeout(promise, OFFLINE_MUTATION_TIMEOUT_MS)

/**
 * Upload d'une photo de plat (data URL) dans le bucket Storage « menu ».
 * Ne tourne QU'À LA SYNCHRO, quand le réseau est revenu (flushGeneric ne
 * tourne pas hors-ligne) : l'upload RESTE en ligne, comme en direct.
 * Pas de recompression ici (compressImage est un module navigateur) :
 * la photo part telle quelle ; la compression reste sur le chemin direct.
 */
async function uploadDishPhoto(sb, dataUrl) {
  const blob = await (await fetch(dataUrl)).blob()
  const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg'
  const path = `plats/offline-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`
  const { error } = await callQuery(
    sb.storage.from('menu').upload(path, blob, { contentType: blob.type || 'image/jpeg', cacheControl: '3600', upsert: false })
  )
  if (error) throw error
  return sb.storage.from('menu').getPublicUrl(path).data.publicUrl
}

/**
 * Envoie UNE mutation de la file vers la base.
 * @param {object} sb - client Supabase (supabaseBrowser())
 * @param {object} entry - entrée de file { client_ref, kind, payload }
 * @returns {{ok:boolean, status:number, refused?:boolean, needsPhoto?:boolean, sessionError?:boolean}}
 */
export async function sendMutationOp(sb, entry) {
  const kind = entry?.kind
  const p = entry?.payload || {}

  // Défense en profondeur : ces kinds ne doivent jamais arriver ici
  // (PosProvider ne les met pas en file) — on refuse sans rien appeler.
  if (REFUSED_KINDS.includes(kind)) {
    return {
      ok: false,
      status: 500, // gardé en file : visible, à retirer à la main si besoin
      refused: true,
      reason: kind === 'pay_whole' ? PAY_WHOLE_REFUSAL : STOCK_REFUSAL
    }
  }
  if (!MUTATION_KINDS.includes(kind)) {
    return { ok: false, status: 400, reason: 'kind inconnu : ' + String(kind) }
  }
  // Cible encore locale (commande / article / plat / dépense en file,
  // id local-…) : la base ne la connaît pas — l'envoyer telle quelle
  // vaudrait un refus 400 et la suppression de l'entrée. On attend la
  // synchro de la dépendance (flushGeneric bloque déjà ces entrées ;
  // resolveLocalOrderDependents réécrira l'id serveur). Jamais supprimé.
  const localTarget = [p.orderId, p.itemId, p.dishId, p.expenseId, p.id]
    .find(v => typeof v === 'string' && v.startsWith('local-'))
  if (localTarget) {
    return { ok: false, status: 500, waiting: true, reason: 'Cible pas encore synchronisée : ' + localTarget }
  }

  try {
    switch (kind) {
      case 'status': {
        const r = await callRpc(sb, 'staff_set_status', { p_order: p.orderId, p_status: p.status })
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'item_qty': {
        const r = await callRpc(sb, 'staff_set_item_qty', { p_item: p.itemId, p_qty: p.qty })
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'cancel_order': {
        // Comme PosProvider.removeOrder : delete d'abord, cancel en repli
        // (ex. gérant sur une commande déjà encaissée : delete refusé,
        // cancel accepté — la commande est annulée, pas supprimée).
        // Rejouable : delete / cancel d'une commande déjà partie = no-op.
        const del = await callRpc(sb, 'staff_delete_order', { p_order: p.orderId })
        if (!del.error) return { ok: true, status: 200 }
        const cancel = await callRpc(sb, 'staff_cancel_order', { p_order: p.orderId })
        if (cancel.error) return classifyError(cancel.error)
        return { ok: true, status: 200 }
      }
      case 'close_order': {
        const r = await callRpc(sb, 'staff_close_order', { p_order: p.orderId })
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'move_order': {
        const r = await callRpc(sb, 'staff_move_order', { p_order: p.orderId, p_table_code: p.tableCode })
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'reassign_order': {
        const r = await callRpc(sb, 'staff_reassign_order', { p_order: p.orderId, p_by: p.byStaffId })
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'set_note': {
        const r = await callRpc(sb, 'staff_set_order_note', { p_order: p.orderId, p_note: p.note ?? null })
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'expense': {
        if (!String(p.label || '').trim() || !(Number(p.amount) > 0)) {
          return { ok: false, status: 400, reason: 'Dépense invalide (libellé / montant)' }
        }
        // Upsert sur client_ref UNIQUE (SQL 36) : le renvoi après une
        // réponse perdue retrouve la dépense déjà créée, pas de doublon.
        // Pas de .select() : la lecture des dépenses est réservée
        // (admin / gérant) et l'id ne sert pas à la synchro.
        const r = await callQuery(sb.from('expenses').upsert(
          { label: String(p.label).trim(), amount: Number(p.amount), client_ref: entry.client_ref },
          { onConflict: 'client_ref' }
        ))
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'expense_delete': {
        const r = await callQuery(sb.from('expenses').delete().eq('id', p.expenseId))
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'dish_toggle': {
        const r = await callQuery(sb.from('menu_items').update({ is_available: !!p.isAvailable }).eq('id', p.dishId))
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'dish_delete': {
        const r = await callQuery(sb.from('menu_items').delete().eq('id', p.dishId))
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      case 'dish_save': {
        if (!String(p.name || '').trim() || !String(p.category_slug || '').trim() || !(Number(p.price) > 0)) {
          return { ok: false, status: 400, reason: 'Plat invalide (nom / rubrique / prix)' }
        }
        let imageUrl = p.image_url || null
        if (p.needsPhoto) {
          if (!p.photoDataUrl) {
            // Photo perdue (jamais stockée dans la file) : on GARDE
            // l'entrée — l'admin pourra re-saisir le plat avec sa photo.
            return { ok: false, status: 500, needsPhoto: true, reason: 'Photo du plat manquante (data URL absente de la file)' }
          }
          imageUrl = await uploadDishPhoto(sb, p.photoDataUrl)
        }
        const row = {
          name: String(p.name).trim(),
          description: p.description || null,
          category_slug: p.category_slug,
          price: Number(p.price),
          image_url: imageUrl
        }
        if (p.id) {
          // Update par id : valeur absolue, rejeu sans risque.
          const r = await callQuery(sb.from('menu_items').update(row).eq('id', p.id))
          if (r.error) return classifyError(r.error)
          return { ok: true, status: 200 }
        }
        // Insert : upsert sur client_ref UNIQUE (SQL 36), comme expense.
        const r = await callQuery(sb.from('menu_items').upsert(
          { ...row, client_ref: entry.client_ref },
          { onConflict: 'client_ref' }
        ))
        if (r.error) return classifyError(r.error)
        return { ok: true, status: 200 }
      }
      default:
        return { ok: false, status: 400, reason: 'kind inconnu : ' + String(kind) }
    }
  } catch (e) {
    const msg = e?.message || ''
    if (msg === 'Délai dépassé') return { ok: false, status: 500 }
    if (isSessionError(msg)) return { ok: false, status: 401, sessionError: true }
    return { ok: false, status: 500 }
  }
}

/**
 * Enregistre les handlers de ce module auprès du registre de dispatch
 * (Phase 1, lib/offline/dispatch.js : registerOpHandler(kind, handler)).
 * À appeler une fois que le client Supabase existe (PosProvider) — le
 * coordinateur fait le branchement ; la signature de registerOpHandler
 * est celle de dispatch.js.
 * @param {(kind:string, handler:(entry)=>Promise<object>)=>void} registerOpHandler
 * @param {object} sb - client Supabase (supabaseBrowser())
 * @returns {string[]} les kinds enregistrés
 */
export function registerMutationHandlers(registerOpHandler, sb) {
  for (const kind of MUTATION_KINDS) {
    registerOpHandler(kind, entry => sendMutationOp(sb, entry))
  }
  return MUTATION_KINDS.slice()
}
