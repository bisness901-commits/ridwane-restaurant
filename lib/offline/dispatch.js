/**
 * Registre des envois hors-ligne (Eod, 05/12 : « tout hors-ligne »,
 * phase 1 — les paiements).
 *
 * La file générique (lib/offline/outbox-generic.js) ne sait pas envoyer :
 * c'est ce registre qui route chaque kind vers son envoyeur. Les phases
 * suivantes branchent leurs handlers ici avec registerOpHandler, sans
 * éditer ce fichier :
 *   registerOpHandler('status', sendStatusOp)
 *   registerOpHandler('expense', sendExpenseOp)
 *   …
 *
 * Sans React, importable en Node pour les tests.
 */

import { sendPosOrderOp } from './pos-send'
import { sendPaymentOp } from './pay-send'
import { sendMutationOp } from './mutation-send'
import { sendOp } from './ops'
import { REFUSED_KINDS } from './outbox-generic'

const handlers = {
  order: sendPosOrderOp,
  payment: sendPaymentOp,
  op: sendOp
}
// Stock / pay_whole : EXCLUS hors-ligne. Une ancienne entrée de ce kind
// déjà en file est refusée par sendMutationOp (500, gardée visible,
// aucun appel serveur) — pas un 400 qui la supprimerait en silence, et
// registerOpHandler ne peut pas brancher un envoyeur dessus.
for (const kind of REFUSED_KINDS) handlers[kind] = sendMutationOp

/** Branche (ou remplace) l'envoyeur d'un kind. Les phases suivantes
 *  s'enregistrent ici au démarrage, sans toucher à ce fichier. */
export function registerOpHandler(kind, fn) {
  if (REFUSED_KINDS.includes(kind)) return // stock / pay_whole : jamais envoyés
  handlers[kind] = fn
}

/** Envoyeur enregistré pour un kind (null si aucun — l'entrée sera
 *  alors refusée en 400 par sendOfflineOp). */
export function getOpHandler(kind) {
  return handlers[kind] || null
}

/**
 * Envoie UNE entrée de file vers la base, en routant par kind.
 * @param {object} sb - client Supabase (supabaseBrowser())
 * @param {object} entry - entrée de file { client_ref, kind, payload, tries }
 * @returns le contrat de l'envoyeur ({ok, status: 200|400|401|500, ...}) ;
 *   un kind sans envoyeur retourne { ok:false, status:400 } (l'entrée
 *   sera retirée par flushGeneric — elle ne partira jamais).
 */
export function sendOfflineOp(sb, entry) {
  const fn = handlers[entry?.kind]
  if (!fn) return Promise.resolve({ ok: false, status: 400, error: 'kind sans envoyeur : ' + String(entry?.kind) })
  return fn(sb, entry)
}
