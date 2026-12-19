/**
 * Validation des entrées (Zod) — barrière avant toute logique métier.
 *
 * Règle d'or : les schémas sont `.strict()`.
 * Tout champ inconnu (ex. `price`, `unit_price`, `status`, `table_id`)
 * est REJETÉ avec une 400. Un client ne peut donc pas « glisser » un prix
 * ou un statut dans le payload : ces valeurs n'existent pas dans le modèle.
 *
 * Les prix, totaux et statuts viennent uniquement de la base (fonctions SQL
 * `security definer`), jamais du navigateur.
 */
import { z } from 'zod'
import { DELIVERY_QUARTERS, isValidPhone, normalizePhone } from '@/lib/delivery'

/** Téléphone mauritanien : 8 chiffres, indicatif +222 accepté. */
export const phoneNumber = z
  .string()
  .trim()
  .transform(v => normalizePhone(v))
  .refine(v => isValidPhone(v), 'Téléphone invalide (ex. 46 12 34 56)')

/** Codes de table acceptés : T01 … T20 + EMP (à emporter). */
export const tableCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^(T(0[1-9]|1[0-9]|20)|EMP)$/, 'Code table invalide')

/** Un item de commande : identifiant de produit + quantité + note libre. */
export const orderItem = z
  .object({
    menu_item_id: z.string().uuid('Identifiant produit invalide'),
    qty: z.number().int().min(1, 'Quantité minimum 1').max(20, 'Quantité maximum 20'),
    note: z.string().trim().max(140, 'Note trop longue (140 caractères)').nullish()
  })
  .strict()

/**
 * Commande client.
 * - circuit classique : soit un jeton QR (`qr_token`), soit un code de table (`table`) : pas les deux.
 * - circuit en ligne (Pilier 4) : `channel: 'online'` + `type` ('livraison' | 'emporter'),
 *   sans table ni jeton. Livraison = quartier + adresse + téléphone obligatoires ;
 *   à emporter = téléphone facultatif. 'sur_place' ne passe jamais par ce circuit
 *   (il utilise le circuit table/QR classique).
 * - `client_ref` : UUID généré par le téléphone, sert d'idempotence
 *   (un double envoi après coupure réseau ne crée pas deux commandes).
 * - Aucun prix : `.strict()` rejette `price`, `total`, `delivery_fee`, etc.
 *   Les prix et les frais sont relus en base côté serveur.
 */
export const orderSchema = z
  .object({
    table: tableCode.optional(),
    qr_token: z.string().trim().min(8).max(64).optional(),
    items: z.array(orderItem).min(1, 'Panier vide').max(30, 'Trop d’articles'),
    note: z.string().trim().max(200).nullish(),
    client_ref: z.string().uuid('Référence client invalide'),
    // --- commande en ligne (Pilier 4) ---
    channel: z.literal('online').optional(),
    type: z.enum(['livraison', 'emporter']).optional(),
    quarter: z.string().trim().max(60).optional(),
    address: z.string().trim().max(200).optional(),
    phone: z.string().trim().max(20).optional()
  })
  .strict()
  .superRefine((v, ctx) => {
    const online = v.channel === 'online'
    if (online) {
      if (v.table || v.qr_token) {
        ctx.addIssue({ code: 'custom', message: 'Commande en ligne : pas de table ni de jeton QR', path: ['channel'] })
      }
      if (!v.type) {
        ctx.addIssue({ code: 'custom', message: 'Type de commande requis (livraison ou à emporter)', path: ['type'] })
        return
      }
      if (v.type === 'livraison') {
        if (!v.quarter || !DELIVERY_QUARTERS.includes(v.quarter)) {
          ctx.addIssue({ code: 'custom', message: 'Quartier de livraison invalide', path: ['quarter'] })
        }
        if (!v.address || v.address.trim().length < 5) {
          ctx.addIssue({ code: 'custom', message: 'Adresse de livraison requise', path: ['address'] })
        }
        if (!v.phone || !isValidPhone(v.phone)) {
          ctx.addIssue({ code: 'custom', message: 'Téléphone invalide (ex. 46 12 34 56)', path: ['phone'] })
        }
      } else if (v.type === 'emporter' && v.phone && !isValidPhone(v.phone)) {
        ctx.addIssue({ code: 'custom', message: 'Téléphone invalide (ex. 46 12 34 56)', path: ['phone'] })
      }
      return
    }
    if (Boolean(v.table) === Boolean(v.qr_token)) {
      ctx.addIssue({ code: 'custom', message: 'Fournir soit une table, soit un jeton QR', path: ['table'] })
    }
    if (v.type || v.quarter || v.address || v.phone) {
      ctx.addIssue({ code: 'custom', message: 'Livraison / à emporter : utiliser channel "online"', path: ['channel'] })
    }
  })

/** Connexion équipe (la vraie vérification reste faite par Supabase Auth). */
export const loginSchema = z
  .object({
    email: z.string().trim().toLowerCase().email('Email invalide').max(160),
    password: z.string().min(8, 'Mot de passe trop court').max(72) // bcrypt : 72 octets max
  })
  .strict()

/** Webhook de paiement, partie commune à tous les opérateurs. */
export const webhookSchema = z
  .object({
    event_id: z.string().trim().min(1).max(120),
    reference: z.string().trim().min(1).max(120),
    amount: z.number().nonnegative().max(1_000_000),
    currency: z.string().trim().max(8).default('MRU'),
    status: z.enum(['paid', 'failed', 'pending', 'refunded'])
  })
  .passthrough() // le payload brut est conservé pour l'audit

/** Jeton de session de table (?s=… dans l'URL du QR). */
export const tableToken = z.string().regex(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'Jeton table invalide')

/** Aide : formate les erreurs Zod sans exposer les détails internes. */
export function zodError(err) {
  const first = err?.issues?.[0]
  return {
    error: 'validation_error',
    message: first ? `${first.path.join('.') || 'données'} : ${first.message}` : 'Données invalides'
  }
}
