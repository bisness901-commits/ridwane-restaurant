/**
 * Commande en ligne — constantes partagées (Pilier 4).
 *
 * Utilisé côté navigateur (ClientMenu) ET côté serveur (validation Zod,
 * /api/orders) : aucune dépendance, pas de secret ici.
 * La liste des quartiers est modifiable ici ; les frais de livraison, eux,
 * sont lus dans la table `settings` (colonne `delivery_fee_mru`, voir
 * supabase/13_pilier34.sql) et modifiables par le gérant.
 */

/** Types de commande en ligne. 'sur_place' reste sur le circuit table/QR classique. */
export const DELIVERY_TYPES = ['livraison', 'emporter', 'sur_place']

export const DELIVERY_TYPE_LABEL = {
  livraison: 'Livraison',
  emporter: 'À emporter',
  sur_place: 'Sur place'
}

/** Quartiers de Nouakchott desservis en livraison (modifiable ici). */
export const DELIVERY_QUARTERS = [
  'Tevragh-Zeina',
  'Ksar',
  'Dar Naim',
  'Toujounine',
  'Sebkha',
  'Arafat',
  'El Mina',
  'Riyadh',
  'Teyarett'
]

/** Normalise un téléphone mauritanien : espaces/tirets retirés, indicatif gardé. */
export function normalizePhone(raw) {
  const s = String(raw || '').replace(/[\s.\-()]/g, '')
  if (/^\+?222\d{8}$/.test(s)) return '+222' + s.replace(/^\+?222/, '')
  return s
}

/**
 * Téléphone mauritanien valide : 8 chiffres (mobile 2x/3x/4x), avec ou sans
 * indicatif +222. Ex. : 46 12 34 56, +222 46 12 34 56.
 */
export function isValidPhone(raw) {
  const s = normalizePhone(raw)
  return /^\+222[234]\d{7}$/.test(s) || /^[234]\d{7}$/.test(s)
}
