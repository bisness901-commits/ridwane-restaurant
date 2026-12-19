/**
 * Envoi des commandes hors-ligne du POS (Eod, 04/12 : « même si le wifi
 * est éteint je veut les commandes passe »).
 *
 * Le POS écrit d'abord la commande dans la file IndexedDB
 * (lib/offline/outbox-generic.js), puis tente l'envoi immédiat ; en cas
 * d'échec, la file réessaie seule (30 s + retour du réseau). Chaque
 * opération porte un client_ref unique : le serveur déduplique (SQL 34,
 * table offline_idempotency) — un renvoi après une réponse perdue ne
 * crée jamais de doublon, ni une deuxième commande, ni les articles
 * deux fois.
 *
 * Ce module est volontairement sans React (importable en Node pour les
 * tests) : il ne fait que l'appel RPC et la construction du ticket
 * local. PosProvider s'occupe de la file, de l'UI et de l'impression.
 */

// Délai max de l'envoi immédiat : au-delà, on considère la commande
// « en file » (la réponse a peut-être été perdue ; le renvoi dédupliquera).
export const OFFLINE_SEND_TIMEOUT_MS = 10_000

// Erreur de validation côté serveur : réessayer ne servira à rien — la
// file retire l'entrée (comme flushGeneric le fait sur 400/409).
// Les erreurs d'AUTORISATION (« Non autorisé ») n'en font PAS partie :
// elles dépendent de la session / du profil connecté au moment du
// renvoi (ex. l'admin a saisi pour une serveuse, puis une serveuse
// s'est connectée sur l'appareil) — on réessaie tant qu'un profil
// autorisé n'a pas repris la file. On ne supprime JAMAIS une vraie
// commande pour une question de session ou de profil.
const VALIDATION_RE = /produit (introuvable|indisponible)|table inconnue|trop d|panier vide|aucun article|quantité invalide/i
// Serveuse attribuée désactivée entre la mise en file et le renvoi :
// on renvoie une fois sans p_by (au nom de celui qui est connecté)
// plutôt que de perdre la commande.
const UNKNOWN_SERVEUSE_RE = /serveuse inconnue ou inactive/i
// Session morte : inutile de réessayer tant qu'on ne s'est pas
// reconnecté — mais on GARDE l'entrée en file (elle partira après
// reconnexion) ; l'appelant affiche le message de reconnexion.
const SESSION_RE = /jwt|expired|invalid token|unauthori[sz]ed|session expirée|PGRST301|\b401\b/i

const isValidationError = msg => VALIDATION_RE.test(String(msg || ''))
const isSessionError = msg => SESSION_RE.test(String(msg || ''))

const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Délai dépassé')), ms))
  ])

/**
 * Envoie UNE opération de la file vers la base.
 * @param {object} sb - client Supabase (supabaseBrowser())
 * @param {object} entry - entrée de file { client_ref, kind:'order', payload, tries }
 *   payload = { type:'new'|'add', tableCode, orderId?, orderStatus?,
 *               items:[{menu_item_id, qty, note, name, price}], note,
 *               byStaffId?, tableLabel? }
 * @returns {{ok:boolean, status:number, orderId?:string, sessionError?:boolean}}
 *   status 200 = envoyé (ou déjà appliqué : déduplication), 400 = refusé
 *   par la validation (à retirer), 401 = session expirée (à garder),
 *   500 = réseau / serveur (à réessayer).
 * Le déstockage (staff_deduct_recipe) ne tourne qu'au PREMIER envoi :
 * il n'est pas idempotent (il déduit toutes les lignes de la commande à
 * chaque appel) — sur un renvoi dédupliqué, il doublerait la déduction.
 */
export async function sendPosOrderOp(sb, entry) {
  const p = entry?.payload || {}
  const items = (p.items || []).map(i => ({ menu_item_id: i.menu_item_id, qty: i.qty, note: i.note || null }))
  try {
    const args = {
      p_table_code: p.tableCode,
      p_items: items,
      p_note: p.note || null,
      p_client_ref: entry.client_ref,
      // Ticket déjà imprimé en local (Primax, avant la synchro) : le bon
      // créé côté base est marqué imprimé pour ne pas être réimprimé.
      p_ticket_printed: !!entry.printedLocally
    }
    if (p.type === 'new' && p.byStaffId) args.p_by = p.byStaffId
    const callRpc = withBy => {
      const a = { ...args }
      if (!withBy) delete a.p_by
      return withTimeout(sb.rpc('staff_place_order', a), OFFLINE_SEND_TIMEOUT_MS)
    }
    let res = await callRpc(true)
    if (res?.error && UNKNOWN_SERVEUSE_RE.test(res.error.message || '') && args.p_by) {
      res = await callRpc(false)
    }
    if (res.error) {
      const msg = res.error.message || ''
      if (isSessionError(msg)) return { ok: false, status: 401, sessionError: true }
      if (isValidationError(msg)) return { ok: false, status: 400 }
      return { ok: false, status: 500 }
    }
    const orderId = res.data || null
    // Ajout dans une commande « Prêt » : elle repasse en « Attente » pour
    // que la cuisine prépare les nouveaux produits (comme en ligne).
    if (p.type === 'add' && p.orderStatus === 'pret' && orderId) {
      try {
        await sb.rpc('staff_set_status', { p_order: orderId, p_status: 'attente' })
      } catch { /* l'ajout est enregistré ; le statut suivra à l'actualisation */ }
    }
    // Déstockage (nouvelle commande seulement, premier envoi seulement).
    let stockAlerts = null
    if (p.type === 'new' && orderId && (entry.tries || 0) === 0) {
      try {
        const d = await sb.rpc('staff_deduct_recipe', { p_order: orderId })
        if (!d.error && Array.isArray(d.data) && d.data.length) stockAlerts = d.data
      } catch { /* fiches non installées / réseau : ne bloque jamais */ }
    }
    return { ok: true, status: 200, orderId, stockAlerts }
  } catch (e) {
    const msg = e?.message || ''
    if (msg === 'Délai dépassé') return { ok: false, status: 500 }
    if (isSessionError(msg)) return { ok: false, status: 401, sessionError: true }
    return { ok: false, status: 500 }
  }
}

/** Code temporaire d'une commande en file, affiché sur le ticket local
 *  et dans la liste d'attente (ex. « H-A1B2 ») : le vrai numéro CD-
 *  n'existe qu'après la synchro. */
export const localTicketCode = clientRef =>
  'H-' + String(clientRef || '').replace(/-/g, '').slice(0, 4).toUpperCase()

/**
 * Profil à afficher sur le ticket local : la serveuse ATTRIBUÉE quand
 * l'admin ou le gérant saisit à sa place (payload.byStaffId), sinon
 * l'utilisateur connecté. Comme le bon en ligne, qui prend le nom du
 * p_by (staff_place_order). Si la serveuse attribuée n'est plus dans
 * la liste, on retombe sur l'utilisateur connecté.
 */
export function resolveTicketStaff(payload, staff, serveuses) {
  if (!payload?.byStaffId) return staff
  const s = (serveuses || []).find(x => x.id === payload.byStaffId)
  return s ? { full_name: s.full_name, role: 'serveur' } : staff
}

/**
 * Construit le bon cuisine + le ticket client d'une commande en file,
 * dans le format exact de PrintStation (même mise en page que les
 * tickets normaux). `entry` = entrée de file, `staff` = profil connecté.
 * @returns {{ticket, order}} — à passer à printLocalTicket().
 *   ticket = { id, order_no (code temporaire), table_label, by_name,
 *              by_role, created_at, lines:[{name, qty, note}], note }
 *   order  = { items:[{name, price, qty, note}], created_by_name, table_code }
 *   (les prix Emporté à 60 MRU sont calculés par PrintStation comme
 *   pour un ticket normal, via la note « Emporté ».)
 */
export function buildLocalTicket(entry, staff) {
  const p = entry?.payload || {}
  const items = (p.items || []).map(i => ({
    menu_item_id: i.menu_item_id,
    name: i.name || 'Article',
    price: Number(i.price || 0),
    qty: Number(i.qty || 0),
    note: i.note || ''
  }))
  const code = localTicketCode(entry.client_ref)
  const ticket = {
    id: 'local-' + entry.client_ref,
    order_no: code,
    table_label: p.tableLabel || p.tableCode || '—',
    by_name: staff?.full_name || 'Équipe',
    by_role: staff?.role || 'serveur',
    created_at: new Date(entry.created_at || Date.now()).toISOString(),
    lines: items.map(i => ({ name: i.name, qty: i.qty, note: i.note || null })),
    note: p.note || null
  }
  const order = {
    items: items.map(i => ({ name: i.name, price: i.price, qty: i.qty, note: i.note })),
    created_by_name: staff?.full_name || '',
    table_code: p.tableCode || ''
  }
  return { ticket, order }
}
