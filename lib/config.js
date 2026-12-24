// Configuration Supabase (côté serveur ET navigateur : variables NEXT_PUBLIC_*)
export const SUPABASE_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '')
export const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ''

// L'app démarre quand même si ce n'est pas configuré : elle affiche alors un écran d'installation.
// (accepte aussi une URL locale type `supabase start` -> http://127.0.0.1:54321)
export function isConfigured() {
  if (!/^https?:\/\/\S+$/i.test(SUPABASE_URL)) return false
  if (SUPABASE_ANON_KEY.length < 20) return false // accepte les clés sb_publishable_… (≈46 car.) et les anciennes clés JWT
  return !/VOTRE|COLLEZ|xxxx/i.test(SUPABASE_URL + SUPABASE_ANON_KEY)
}

export const BRAND = {
  n: 'Ridwane Restaurant',
  ar: '',
  tag: 'Saveurs • Qualité • Accueil'
}

export const PAY_METHODS = ['Bankily', 'Masrvi', 'Sedad', 'Click', 'Espèces']

// Prix « importé » (à emporter) : FORFAITAIRE, 60 MRU, quel que soit le
// produit (café, zrig, NSNS, exe…) — Eod, 23/11 (« c'est 600 que ça soit
// café, zrig », 600 anciennes ouguiyas = 60 MRU). Le choix se faisait au
// moment du paiement, produit par produit (SQL 19) ; depuis le 04/12, il
// se fait AUSSI à la commande pour 4 plats (Eod, 04/12) — voir
// TAKEAWAY_CHOICE_IDS : la note de la ligne porte alors « Emporté ».
export const TAKEAWAY_PRICE = 60
export const TAKEAWAY_ENABLED = false // Ridwane : pas d'« Importé » 60 MRU (héritage Café du Goût retiré, 20/12)

// Plats pour lesquels la commande demande « Sur place ou Emporté ? »
// (Eod, 04/12) — NSNS, expresso, café au lait, zrig. Le ticket sort à
// 60 MRU pour les unités emportées (TAKEAWAY_PRICE), 50 MRU sur place.
export const TAKEAWAY_CHOICE_IDS = [] // Ridwane : aucun plat emporté spécial pour l'instant

// Une ligne est « Emporté » quand sa note commence par « Emporté »
// (note exacte « Emporté », ou « Emporté · <note libre> »). La note est
// le porteur du choix fait à la commande : la base sépare déjà les
// lignes par (plat, note), donc une ligne Emporté ne fusionne jamais
// avec une ligne Sur place du même plat.
export const isTakeawayNote = note => {
  if (!TAKEAWAY_ENABLED) return false // une note libre « Emporté… » ne change jamais le prix chez Ridwane
  const n = String(note || '').trim().toLowerCase()
  return n === 'emporté' || n.startsWith('emporté ') || n.startsWith('emporté ·')
}
// Prix unitaire effectif d'une ligne : 60 MRU si Emporté, sinon le prix
// du menu. Utilisé partout où un total se calcule (tot, ticket client,
// reçu, récap) pour que le ticket sorte à 60 pour les importés.
export const effUnitPrice = i => (isTakeawayNote(i?.note) ? TAKEAWAY_PRICE : Number(i?.price || 0))

// Codes commerçants pour le paiement mobile, imprimés en bas du ticket
// client et du reçu (Eod, 24/11) : Masrvi 042250, Sedad 08593. Bankily et
// Click : codes non communiqués pour l'instant — à ajouter ici quand Eod
// les envoie (le pied du ticket les affichera alors aussi).
export const MERCHANT_CODES = {} // Ridwane : codes commerçants à ajouter quand le client les donne

// Numéro WhatsApp du café, imprimé sur le ticket client à la place du
// numéro de bon (Eod, 25/11) : logo WhatsApp + 22049168.
export const WHATSAPP_NUMBER = '' // Ridwane : numéro WhatsApp à ajouter

// Formules à choix (Eod, 24/11) : quand on tape le plat, une fenêtre fait
// choisir un plat de chaque groupe — les images en petits carrés alignés,
// un tap = choix validé, on passe au groupe suivant ; au dernier, la
// commande peut passer. Le choix s'écrit dans la note de la ligne
// (« Café : NSNS · Jus : Jus orange ») pour que la cuisine sache quoi
// préparer. Prix FIXE = celui du plat, quel que soit le choix. Pour
// ajouter une formule : une entrée ici (id du plat + ses groupes).
export const FORMULAS = [] // Ridwane : formules Basic/Premium vendues telles quelles, choix notés en note si besoin
export const formulaForDish = dishId => FORMULAS.find(f => f.dishId === dishId) || null

export const CATEGORIES = [
  { slug: 'formules', label: 'Formules petit déjeuner' },
  { slug: 'boissons-chaudes', label: 'Boissons chaudes' },
  { slug: 'jus', label: 'Jus' },
  { slug: 'viennoiseries', label: 'Viennoiseries & Pains' },
  { slug: 'plats', label: 'Plats' },
  { slug: 'douceurs', label: 'Douceurs & Accompagnements' }
]

export const ROLE_LABEL = {
  admin: 'Admin',
  gerant: 'Gérant',
  serveur: 'Serveur',
  cuisine: 'Cuisine'
}

export const TABS = [
  { key: 'new', label: 'Nouvelle commande', level: 'o' },
  { key: 'orders', label: 'Commandes', level: 'g' },
  // Écran Cuisine : admin, gérant, cuisine — PAS les serveuses (la serveuse :
  // elles ne voient que Nouvelle commande / Commandes / Historique / Liste paiement).
  { key: 'kds', label: 'Écran Cuisine (KDS)', level: 'k' },
  { key: 'hist', label: 'Historique', level: 'g' },
  // Liste de paiement rapide : les produits non payés par serveuse, chacun
  // avec son bouton Payer — visible par toute l'équipe comme Commandes
  // (les boutons Payer eux-mêmes exigent le niveau 'o' : serveur+).
  { key: 'paylist', label: 'Liste paiement', level: 'g' },
  { key: 'stock', label: 'Stock Magasin', level: 'm' },
  { key: 'kstock', label: 'Stock Cuisine', level: 'k' },
  // Inventaire du jour : tout ce qui est sorti aujourd'hui, matin et soir
  // séparés — admin, gérant (comme le stock).
  { key: 'inventory', label: 'Inventaire', level: 'm' },
  { key: 'stats', label: 'Statistiques', level: 'a' },
  { key: 'menu', label: 'Menu & Produits', level: 'a' },
  { key: 'qr', label: 'QR des tables', level: 'a' },
  { key: 'delivery', label: 'Livreurs & Quartiers', level: 'm' },
  { key: 'closing', label: 'Clôture', level: 'm' },
  { key: 'accounting', label: 'Comptabilité', level: 'a' },
  { key: 'recipes', label: 'Fiches techniques', level: 'a' },
  { key: 'reset', label: 'Remise à neuf', level: 'a' }
]

export function can(role, level) {
  if (!role) return false
  if (level === 'a') return role === 'admin'
  if (level === 'o') return role === 'admin' || role === 'gerant' || role === 'serveur' // prise de commande + encaissement
  if (level === 'k') return role === 'admin' || role === 'gerant' || role === 'cuisine' // stock cuisine
  if (level === 'm') return role === 'admin' || role === 'gerant' // magasin / inventaire
  return ['admin', 'gerant', 'serveur', 'cuisine'].includes(role)
}

// ---------- Affichage ----------
// Toutes les heures affichées sont celles de Nouakchott, jamais celles de
// l'appareil (Primax décalé d'1 h) : fuseau explicite partout.
export const TZ_NOUAKCHOTT = 'Africa/Nouakchott'
export const M = n => Number(n || 0).toLocaleString('fr-FR') + ' MRU'
export const hm = t => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: TZ_NOUAKCHOTT })
export const dt = t =>
  new Date(t).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', timeZone: TZ_NOUAKCHOTT }) + ' ' + hm(t)
// Jour calendaire de Nouakchott ('AAAA-MM-JJ'). Nouakchott = GMT sans heure
// d'été : le jour UTC est le jour de Nouakchott, insensible au fuseau local.
export const nouakchottDayKey = t => new Date(t).toISOString().slice(0, 10)
// Heure seule si aujourd'hui (à Nouakchott), sinon jour + heure (« 18:53 » ou « 26/11 18:53 »)
export const hmDay = t => (nouakchottDayKey(t) === nouakchottDayKey(Date.now()) ? hm(t) : dt(t))

// ---------- Statuts ----------
export const ST_LABEL = { attente: 'Attente', pret: 'Prêt', servi: 'Servi', annule: 'Annulé' }
export const ST_CODE = { Attente: 'attente', Prêt: 'pret', Servi: 'servi', Annulé: 'annule' }
export const ST_NEXT = ['Attente', 'Prêt', 'Servi']

// ---------- Moyens de paiement ----------
export const OP_CODE = {
  Bankily: 'bankily',
  Masrvi: 'masrivi',
  Sedad: 'sedad',
  Click: 'click',
  Espèces: 'especes'
}
export const OP_LABEL = {
  bankily: 'Bankily',
  masrivi: 'Masrvi',
  sedad: 'Sedad',
  click: 'Click',
  especes: 'Espèces'
}

// ---------- Montants ----------
export const tot = o => (o?.items || []).reduce((a, i) => a + effUnitPrice(i) * i.qty, 0)
export const paid = o => (o?.pays || []).reduce((a, p) => a + Number(p.amt), 0)
export const rest = o => Math.max(0, Math.round((tot(o) - paid(o)) * 100) / 100)
export const isClosed = o => !!o?.closed || (paid(o) >= tot(o) && o?.st === 'Servi')

// ---------- Périodes Matin / Soir (source unique, partout) ----------
// Règle unique Commandes / Liste paiement / Statistiques / Récap /
// Inventaire / Clôture, classée sur l'heure d'OUVERTURE (Nouakchott = UTC) :
//   Matin : 7h-16h le jour de service D.
//   Soir  : 16h-2h (service nominal), D -> D+1.
//   Après minuit = soir de la veille, jamais un nouveau matin.
//   Trou 2h-7h : classé « soir de la veille » aussi (une commande ouverte
//   à 3h reste visible/payable dans le Soir de la veille et compte dans
//   ses chiffres ; elle ne bascule pas dans le Matin avant 7h).
//   Exception documentée : le RÉCAP tickets du soir s'arrête à 6h le
//   lendemain (recapWindow) — une commande de 6h-7h compte donc dans le
//   Soir (Commandes/Stats/Inventaire) mais pas dans le récap imprimé.
export const MATIN_START_HOUR = 7
export const PERIOD_SPLIT_HOUR = 16
export const SOIR_END_HOUR = 2 // fin nominale du service du soir
export const RECAP_SOIR_END_HOUR = 6 // fin du récap soir (voir ci-dessus)

/** 'matin' (7h-16h) ou 'soir' (16h-7h le lendemain, trou 2h-7h inclus). */
export const periodOf = t => {
  const h = new Date(t).getUTCHours()
  return h >= MATIN_START_HOUR && h < PERIOD_SPLIT_HOUR ? 'matin' : 'soir'
}
/** Jour de service 'AAAA-MM-JJ' : avant 7h, on appartient au service de la veille. */
export const serviceDayKey = t => {
  const d = new Date(t)
  if (d.getUTCHours() < MATIN_START_HOUR) d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}
/** Période en cours (bascule à 7h et 16h ; à 3h on est encore dans le soir de la veille). */
export const currentPeriod = (now = Date.now()) => periodOf(now)

const dayKeyToUTC = key => {
  const [y, mo, dd] = String(key).split('-').map(Number)
  return { y, mo: mo - 1, dd }
}
/** Fenêtre [start, end) d'une période d'un jour de service, en ms UTC.
 *  Matin 7h-16h ; Soir 16h -> 7h le lendemain (16h-2h nominal + trou
 *  2h-7h classé soir de la veille). Avec { recap: true }, le soir
 *  s'arrête à 6h (exception documentée ci-dessus). */
export const periodWindow = (dayKey, period, { recap = false } = {}) => {
  const { y, mo, dd } = dayKeyToUTC(dayKey)
  if (period === 'matin') return { start: Date.UTC(y, mo, dd, MATIN_START_HOUR), end: Date.UTC(y, mo, dd, PERIOD_SPLIT_HOUR) }
  return {
    start: Date.UTC(y, mo, dd, PERIOD_SPLIT_HOUR),
    end: Date.UTC(y, mo, dd + 1, recap ? RECAP_SOIR_END_HOUR : MATIN_START_HOUR)
  }
}
/** Fenêtre du jour de service entier : 7h le jour D -> 7h le lendemain. */
export const serviceDayWindow = dayKey => {
  const { y, mo, dd } = dayKeyToUTC(dayKey)
  return { start: Date.UTC(y, mo, dd, MATIN_START_HOUR), end: Date.UTC(y, mo, dd + 1, MATIN_START_HOUR) }
}
/** Jour de service décalé de n jours ('AAAA-MM-JJ'). */
export const shiftDayKey = (dayKey, n) => {
  const { y, mo, dd } = dayKeyToUTC(dayKey)
  return new Date(Date.UTC(y, mo, dd + n)).toISOString().slice(0, 10)
}

// Commande récap (ticket de période imprimé via une commande sur table
// libre, annulée après impression) : si l'impression échoue elle reste
// ouverte, mais ce n'est jamais une vente — exclue de tous les chiffres
// (Statistiques, Comptabilité, Inventaire, Historique) et de la Liste
// paiement (non payable), sinon elle double les articles de la période.
// Marqueur STRICT : seule la note exacte générée par printRecap
// (StatsTab) compte — « Recap matin 7h-16h du 20/12/2026 - 12 commandes »
// (+ « (1/2) » si découpé). Une note libre contenant « récap » (ex.
// « client veut un récap ») reste une vraie commande, comptée et payable.
export const RECAP_NOTE_RE = /^Recap (matin 7h-16h|soir 16h-6h) du \d{2}\/\d{2}\/\d{4} - \d+ commandes( \(\d+\/\d+\))?$/
export const isRecapOrder = o => RECAP_NOTE_RE.test(String(o?.note || '').trim())
export const countedOrders = orders => (orders || []).filter(o => !isRecapOrder(o))

/** Fenêtre récap tickets en UTC = heure de Nouakchott (GMT, sans heure
 *  d'été) : Matin 7h-16h, Soir 16h-6h le lendemain (exception documentée
 *  ci-dessus : le classement Soir va jusqu'à 7h, le récap jusqu'à 6h).
 *  Insensible au fuseau de l'appareil (Primax décalé d'1 h, 20/12). */
export const recapWindow = (y, mo, dd, period) =>
  periodWindow(new Date(Date.UTC(y, mo, dd)).toISOString().slice(0, 10), period, { recap: true })

// ---------- Ticket ----------
export const ticketNo = o =>
  'CD-' + (o?.no ? String(o.no).padStart(4, '0') : String(o?.id || '').replace(/-/g, '').slice(0, 6).toUpperCase())

/** Rubriques affichées en pastilles rondes en haut du menu client (icône modifiable par l'admin). */
export const SPEC_SLUGS = ['formules']

/** Commandes par les clients (QR / menu public). Désactivé : seule l'équipe prend les commandes.
 *  Pour le réactiver plus tard : NEXT_PUBLIC_CLIENT_ORDERING=1 (+ ré-autoriser les fonctions SQL client_place_order*). */
export const CLIENT_ORDERING = true // QR client unique activé (Eod, 19/12) : menu seul, choix, validation

/** Connexion équipe par profil : mot de passe saisi tel quel (PIN_SUFFIX vide ; voir supabase/8_comptes_et_bons.sql). */
export const PIN_SUFFIX = ''
export const PIN_PROFILES = [
  { key: 'admin', label: 'Admin', email: 'admin@ridwane.mr' },
  { key: 'serveuse1', label: 'Serveuse 1', email: 'serveuse1@ridwane.mr' }
]

// ---------- Licences & BYOD (v2) ----------
// Supabase CENTRAL des licences (lues depuis l'env ; les valeurs de secours
// vivent dans lib/license.js). La base de CHAQUE restaurant reste la sienne
// (config tenant en localStorage, voir lib/tenant-config.js).
export const LICENSE_SUPABASE_URL = (process.env.NEXT_PUBLIC_LICENSE_SUPABASE_URL || '').replace(/\/$/, '')
export const LICENSE_SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_LICENSE_SUPABASE_ANON_KEY || ''
export const SUPER_ADMIN_EMAIL = (process.env.NEXT_PUBLIC_SUPER_ADMIN_EMAIL || '').toLowerCase()
/** Nombre d'appareils autorisés par défaut pour une licence. */
export const DEFAULT_MAX_DEVICES = 3
/** Types de licence : essai 7 jours / à vie. */
export const LICENSE_TYPES = { TRIAL: 'ESSAI_7J', LIFETIME: 'A_VIE' }
export const TRIAL_DAYS = 7

// ---------- Code d'entrée de l'application (Eod, 06/12, 14h) ----------
// Verrou d'entrée du POS : sans ce code on ne voit même pas l'écran des
// profils. Vérifié côté navigateur (l'appli doit marcher hors-ligne) ;
// le code vit donc dans le code de l'appli (dépôt privé). Pour le changer,
// modifier cette constante et redéployer.
export const APP_ENTRY_CODE = '000000' // ⚠️ RIDWANE : Eod doit mettre un nouveau code à 6 chiffres avant déploiement, ne pas réutiliser celui du Café du Goût
/** Clé sessionStorage : déverrouillé pour la session de l'onglet. */
export const APP_ENTRY_STORAGE_KEY = 'ridwane-entry'
