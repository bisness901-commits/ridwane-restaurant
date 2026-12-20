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
const VALIDATION_RE = /produit (introuvable|indisponible)|table inconnue|trop d|panier vide|aucun article|quantité invalide|commande (inconnue|fermée|annulée)/i
const NETWORK_RE = /failed to fetch|networkerror|network request failed|load failed|délai dépassé/i
const isLocalId = id => typeof id === 'string' && id.startsWith('local-')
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
 * @param {object} entry - entrée de file { client_ref, kind:'order', payload, tries, created_at }
 *   payload = { type:'new'|'add', tableCode, orderId?, orderStatus?,
 *               items:[{menu_item_id, qty, note, name, price}], note,
 *               byStaffId?, tableLabel?, createdAt? }
 * @returns {{ok:boolean, status:number, orderId?:string, sessionError?:boolean,
 *            waiting?:boolean, stockPending?:boolean, stockAlerts?:Array}}
 *   status 200 = envoyé (ou déjà appliqué : déduplication), 400 = refusé
 *   par la validation (à retirer), 401 = session expirée (à garder),
 *   500 = réseau / serveur / attente de dépendance (à réessayer).
 *
 * Nouvelle commande : staff_place_order avec p_created_at = heure de
 * création LOCALE (entry.created_at) — une commande prise hors-ligne à
 * 15 h 50 et synchronisée à 16 h 10 reste une commande du matin, elle
 * ne change pas de période à la synchro.
 *
 * Ajout : staff_add_items_to_order(p_order, p_items, p_client_ref)
 * SUPPOSÉ côté SQL, uniquement si l'orderId SERVEUR est connu — l'ajout
 * vise cette commande exacte, jamais la commande ouverte de la table
 * (fusion staff_place_order interdite ici : elle pourrait ajouter les
 * plats à une autre commande de la même table). Sans orderId serveur
 * (commande locale pas encore synchronisée), l'ajout reste en file
 * (500 waiting, aucun appel) jusqu'à ce que la dépendance se résolve.
 *
 * Déstockage : staff_deduct_recipe SUPPOSÉ idempotent côté SQL, donc
 * rappelé à CHAQUE envoi réussi, y compris les renvois (tries > 0) —
 * avant, un renvoi après réponse perdue sautait le déstockage pour
 * toujours. Si le déstockage échoue pour réseau/session, l'entrée
 * reste en file (stockPending, orderId livré aux dépendants) et le
 * renvoi dédupliquera la commande puis redéduira sans doubler.
 */
export async function sendPosOrderOp(sb, entry) {
  const p = entry?.payload || {}
  const items = (p.items || []).map(i => ({ menu_item_id: i.menu_item_id, qty: i.qty, note: i.note || null }))
  const isAdd = p.type === 'add'
  if (isAdd && (!p.orderId || isLocalId(p.orderId))) {
    return { ok: false, status: 500, waiting: true, error: 'Commande pas encore synchronisée' }
  }
  try {
    let res
    if (isAdd) {
      res = await withTimeout(
        sb.rpc('staff_add_items_to_order', {
          p_order: p.orderId,
          p_items: items,
          p_client_ref: entry.client_ref
        }),
        OFFLINE_SEND_TIMEOUT_MS
      )
    } else {
      const createdMs = Number(entry?.created_at || p.createdAt) || Date.now()
      const args = {
        p_table_code: p.tableCode,
        p_items: items,
        p_note: p.note || null,
        p_client_ref: entry.client_ref,
        // Heure de création locale : la période (Matin/Soir) et l'heure
        // affichée sont celles de la prise de commande, pas de la synchro.
        p_created_at: new Date(createdMs).toISOString(),
        // Ticket déjà imprimé en local (Primax, avant la synchro) : le bon
        // créé côté base est marqué imprimé pour ne pas être réimprimé.
        p_ticket_printed: !!entry.printedLocally
      }
      if (p.byStaffId) args.p_by = p.byStaffId
      const callRpc = withBy => {
        const a = { ...args }
        if (!withBy) delete a.p_by
        return withTimeout(sb.rpc('staff_place_order', a), OFFLINE_SEND_TIMEOUT_MS)
      }
      res = await callRpc(true)
      if (res?.error && UNKNOWN_SERVEUSE_RE.test(res.error.message || '') && args.p_by) {
        res = await callRpc(false)
      }
    }
    if (res.error) {
      const msg = res.error.message || ''
      if (isSessionError(msg)) return { ok: false, status: 401, sessionError: true }
      if (isValidationError(msg)) return { ok: false, status: 400 }
      return { ok: false, status: 500 }
    }
    // staff_add_items_to_order peut ne rien renvoyer : l'id visé est connu.
    const orderId = res.data || (isAdd ? p.orderId : null)
    // Ajout dans une commande « Prêt » : elle repasse en « Attente » pour
    // que la cuisine prépare les nouveaux produits (comme en ligne).
    if (isAdd && p.orderStatus === 'pret' && orderId) {
      try {
        await sb.rpc('staff_set_status', { p_order: orderId, p_status: 'attente' })
      } catch { /* l'ajout est enregistré ; le statut suivra à l'actualisation */ }
    }
    // Déstockage idempotent (supposé SQL) : à chaque envoi réussi, renvois
    // compris — jamais conditionné à tries === 0.
    let stockAlerts = null
    if (orderId) {
      let d = null
      let deductError = null
      try {
        d = await withTimeout(sb.rpc('staff_deduct_recipe', { p_order: orderId }), OFFLINE_SEND_TIMEOUT_MS)
        if (d?.error) deductError = d.error
      } catch (e) {
        deductError = e
      }
      if (deductError) {
        const msg = deductError?.message || ''
        if (isSessionError(msg)) {
          return { ok: false, status: 401, sessionError: true, orderId, stockPending: true }
        }
        if (NETWORK_RE.test(msg)) {
          // Commande créée, déstockage à rejouer : l'entrée reste en
          // file, le renvoi dédupliquera puis redéduira (idempotent).
          return { ok: false, status: 500, orderId, stockPending: true }
        }
        // Autre erreur (RPC absente, fiches non installées…) : ne bloque
        // jamais la commande, comme avant.
      } else if (Array.isArray(d?.data) && d.data.length) {
        stockAlerts = d.data
      }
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
