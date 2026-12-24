/**
 * Assistant de la caisse — comprend les ordres écrits en français et les
 * exécute (inventaire, ajout de produits, questions sur le stock).
 *
 * SANS CLÉ, SANS INTERNET : tout est local (règles de français + les
 * données de l'appli). Il comprend les formulations habituelles ; quand
 * il ne comprend pas, il le dit et montre des exemples — il ne devine
 * jamais une écriture en stock ou un prix.
 *
 * Ce fichier est PUR (aucun import) : le composant AssistantChat lui
 * passe les données (stock, menu, catégories, profil) et les fonctions
 * d'écriture (celles de lib/api/stock.js et de PosProvider). On peut donc
 * tester le français ici avec node, sans Supabase.
 */

/** Minuscules, sans accents, espaces nettoyés. */
export function normalize(s) {
  return (s || '')
    .toLowerCase()
    .replace(/œ/g, 'oe').replace(/æ/g, 'ae')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s.,-]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\bptt\b/g, 'petit')
    .replace(/\beaux\b/g, 'eau')
    .trim()
}

const NUMBER_WORDS = {
  un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7,
  huit: 8, neuf: 9, dix: 10, onze: 11, douze: 12, treize: 13, quatorze: 14,
  quinze: 15, seize: 16, vingt: 20, trente: 30, quarante: 40, cinquante: 50,
  soixante: 60, cent: 100, mille: 1000
}

/** Premier nombre trouvé dans le texte (chiffres, virgule décimale, ou mot). */
export function parseNumber(text) {
  const t = normalize(text)
  const digit = t.match(/(\d+(?:[.,]\d+)?)/)
  if (digit) return Number(digit[1].replace(',', '.'))
  for (const w of t.split(' ')) {
    if (NUMBER_WORDS[w] != null) return NUMBER_WORDS[w]
  }
  return null
}

/** Score de ressemblance entre ce que l'utilisateur a écrit et un nom. */
export function scoreName(query, name) {
  const q = normalize(query)
  const n = normalize(name)
  if (!q || !n) return 0
  if (q === n) return 100
  if (n.startsWith(q) || q.startsWith(n)) return 85
  if (n.includes(q)) return 70
  const qw = q.split(' ').filter(w => w.length > 1)
  const nw = new Set(n.split(' '))
  const hit = qw.filter(w => nw.has(w)).length
  if (qw.length && hit === qw.length) return 60
  if (qw.length) return Math.round((hit / qw.length) * 50)
  return 0
}

/** Trouve un article/produit par son nom. Renvoie { item } ou { ambiguous: [...] } ou null. */
export function matchItem(query, items) {
  const scored = (items || [])
    .map(it => ({ it, score: scoreName(query, it.name) }))
    .filter(x => x.score >= 50)
    .sort((a, b) => b.score - a.score)
  if (!scored.length) return null
  if (scored.length > 1 && scored[0].score - scored[1].score < 10) {
    return { ambiguous: scored.slice(0, 3).map(x => x.it) }
  }
  return { item: scored[0].it }
}

const STOP = new Set([
  'le', 'la', 'les', 'de', 'du', 'des', 'un', 'une', 'en', 'au', 'aux',
  'a', 'et', 'ou', 'pour', 'avec', 'sur', 'dans', 'par', 'ce', 'ces', 'mon',
  'ma', 'mes', 'stp', 'svp', 's\'il', 'te', 'plaît', 'plait',
  'j', 'je', 'ai', 'aussi', 'encore'
])
const UNIT_WORDS = new Set([
  'carton', 'cartons', 'kg', 'kilo', 'kilos', 'g', 'gramme', 'grammes', 'l',
  'litre', 'litres', 'piece', 'pieces', 'paquet', 'paquets', 'sachet',
  'sachets', 'boite', 'boites', 'plaquette', 'plaquettes', 'unite', 'unites',
  'bouteille', 'bouteilles', 'canette', 'canettes', 'verre', 'verres',
  'caisse', 'caisses'
])
const LOC_WORDS = { cuisine: 'cuisine', magasin: 'magasin' }

// Bouteilles par caisse (Eod, 24/11) : Eau grande 12, Petit Eau 24.
// « Une caisse de Petit Eau » = 24 bouteilles. Pour un article dont la
// taille de caisse est inconnue, l'assistant demande combien il y en a
// (il ne devine jamais une quantité).
const CASE_SIZES = { 'eau grande': 12, 'petit eau': 24 }
function caseQty(text, item, qty) {
  if (!/\bcaisse/.test(text)) return { qty }
  const size = CASE_SIZES[normalize(item.name)]
  if (size == null) return { ask: true }
  return { qty: (qty ?? 1) * size }
}

/** Enlève verbes, nombres, unités et lieux : il ne reste (normalement) que le nom de l'article. */
function extractItemName(text, verbs) {
  let t = normalize(text)
  for (const v of verbs) t = t.replace(new RegExp('\\b' + v + '\\b', 'g'), ' ')
  t = t.replace(/\d+(?:[.,]\d+)?/g, ' ')
  for (const w of Object.keys(NUMBER_WORDS)) t = t.replace(new RegExp('\\b' + w + '\\b', 'g'), ' ')
  const words = t.split(' ').filter(w => w && /[a-z]/.test(w) && !STOP.has(w) && !UNIT_WORDS.has(w) && !LOC_WORDS[w])
  return words.join(' ').trim()
}

function detectLocation(text) {
  const t = ' ' + normalize(text) + ' '
  if (t.includes(' cuisine ')) return 'cuisine'
  if (t.includes(' magasin ')) return 'magasin'
  return null
}

/** Catégorie du menu à partir d'un mot (« jus », « café », « manger »…). */
const CATEGORY_WORDS = {
  formule: 'formules', formules: 'formules', 'petit dejeuner': 'formules',
  'boissons chaudes': 'boissons-chaudes', cafe: 'boissons-chaudes',
  the: 'boissons-chaudes', boisson: 'boissons-chaudes', boissons: 'boissons-chaudes',
  jus: 'jus', viennoiserie: 'viennoiseries', viennoiseries: 'viennoiseries',
  pain: 'viennoiseries', pains: 'viennoiseries', croissant: 'viennoiseries',
  plat: 'plats', plats: 'plats', manger: 'plats',
  douceur: 'douceurs', douceurs: 'douceurs', sucre: 'douceurs',
  'salle sucree': 'douceurs', accompagnement: 'douceurs', accompagnements: 'douceurs'
}
function detectCategory(text, categories) {
  const t = ' ' + normalize(text) + ' '
  const cats = categories || []
  // D'abord le slug ou le libellé exact de la base (rubriques Ridwane).
  for (const c of cats) {
    if (t.includes(' ' + normalize(c.slug) + ' ') || t.includes(' ' + normalize(c.label || '') + ' ')) return c.slug
  }
  for (const [word, slug] of Object.entries(CATEGORY_WORDS)) {
    if (t.includes(word) && cats.some(c => c.slug === slug)) return slug
  }
  return null
}

export const CAPABILITIES = [
  'Compter le stock : « Compte 10 Coca-Cola en cuisine »',
  'Recevoir au magasin : « Reçu 5 cartons de lait café »',
  'Envoyer en cuisine : « Envoie 3 Coca en cuisine »',
  'Envoyer une caisse en cuisine : « Envoie une caisse de Petit Eau en cuisine » (une caisse = 24 petites, 12 grandes)',
  'Ajouter du stock : « Ajoute une caisse de Petit Eau en cuisine » (ou au magasin)',
  'Déclarer une consommation : « Utilisé 2 œufs »',
  'Créer un article de stock : « Nouvel article Sucre roux, en kg »',
  'Ajouter un plat : « Nouveau plat Jus mangue à 100 dans Jus »',
  'Mettre une photo sur un plat : envoie la photo, puis « Mets-la sur le NSNS »',
  'Composer un plat : « Le NSNS est composé de 1 lait et 2 œufs »',
  'Lier un ingrédient à son article de stock : « L’ingrédient Lait, c’est l’article Lait café »',
  'Changer un prix : « Prix du NSNS à 60 »',
  'Activer / désactiver un plat : « Désactive le Maxfly »',
  'Demander : « Combien de Coca en cuisine ? » ou « Qu’est-ce qui est bas en cuisine ? »',
  'Demander : « Combien de NSNS sont sortis aujourd’hui ? »',
  'Prendre une commande : « Prends 2 NSNS et 1 exe pour la table 8 »',
  'Ajouter à une commande : « Ajoute 1 Ataye sur la table 8 »',
  'Encaisser : « Encaisse la table 8 en Bankily » ou « Encaisse 1 NSNS sur la table 8 en espèces »',
  'Changer un statut : « Mets la table 8 en prêt »',
  'Demander : « Combien on a fait aujourd’hui ? » ou « Qu’est-ce qui reste à payer sur la table 8 ? »',
  'Demander : « Quelles tables sont libres ? »'
]

/** Retrouve un plat du menu dont le nom apparaît dans le texte (le plus long gagne). */
export function findDishInText(text, menu) {
  const t = ' ' + normalize(text) + ' '
  let best = null
  for (const d of menu || []) {
    const n = normalize(d.name)
    if (!n) continue
    if (t.includes(' ' + n + ' ') || t.includes(' ' + n + ',') || t.endsWith(' ' + n)) {
      if (!best || n.length > normalize(best.name).length) best = d
    }
  }
  return best
}

/** Début du matin (7 h, comme Matin/Soir partout — voir lib/config.js,
 *  recopié ici car ce fichier est pur, sans import). */
export const SOLD_MORNING_START_HOUR = 7
/** Heure de bascule matin / soir pour l'inventaire du jour (16 h). */
export const SOLD_SPLIT_HOUR = 16
/** Fin de classement du soir : 16h-2h nominal, trou 2h-7h classé soir de
 *  la veille — avant 7 h on est encore dans le soir de la veille. (Le
 *  récap tickets, lui, s'arrête à 6 h : exception documentée dans config.) */
export const SOLD_NIGHT_END_HOUR = 7
// Marqueur récap STRICT, identique à RECAP_NOTE_RE (lib/config.js) : une
// note libre contenant « récap » reste une vraie commande.
const RECAP_NOTE_RE = /^Recap (matin 7h-16h|soir 16h-6h) du \d{2}\/\d{2}\/\d{4} - \d+ commandes( \(\d+\/\d+\))?$/

/**
 * Ce qui est sorti pendant le service en cours : matin (7h–16h) et soir
 * (16h–2h, trou 2h–7h classé soir de la veille) du jour de service.
 * Après minuit (0h–7h), le jour de service est la VEILLE : les commandes
 * de la nuit comptent dans son soir, pas dans un nouveau matin.
 * Heures UTC = Nouakchott (GMT).
 * Une commande compte dès qu'elle est lancée (même si elle n'est pas
 * encore payée) : les produits ont quitté la cuisine.
 * Renvoie aussi serviceDay (ms, minuit UTC du jour de service).
 */
export function soldToday(orders, now = Date.now()) {
  const day = new Date(now)
  // Jour de service : avant 7h UTC, on appartient encore au service de la veille.
  const anchor = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - (day.getUTCHours() < SOLD_MORNING_START_HOUR ? 1 : 0))
  const start = anchor + SOLD_MORNING_START_HOUR * 3600e3 // matin dès 7h du jour de service
  const split = anchor + SOLD_SPLIT_HOUR * 3600e3
  const end = anchor + (24 + SOLD_NIGHT_END_HOUR) * 3600e3 // soir classé jusqu'à 7h le lendemain
  const byKey = new Map()
  let orderCount = 0
  for (const o of orders || []) {
    if (!o || o.status === 'annule') continue
    if (RECAP_NOTE_RE.test(String(o.note || '').trim())) continue // commande récap : pas une vente
    const t = new Date(o.t).getTime()
    if (!(t >= start && t < end)) continue
    orderCount++
    const bucket = t < split ? 'matin' : 'soir'
    for (const it of o.items || []) {
      const key = it.menu_item_id || it.name
      let row = byKey.get(key)
      if (!row) { row = { name: it.name, matin: 0, soir: 0, total: 0, amount: 0 }; byKey.set(key, row) }
      row[bucket] += it.qty
      row.total += it.qty
      row.amount += it.qty * (Number(it.price) || 0)
    }
  }
  const rows = [...byKey.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'fr'))
  const totals = rows.reduce((acc, r) => ({
    matin: acc.matin + r.matin, soir: acc.soir + r.soir,
    total: acc.total + r.total, amount: acc.amount + r.amount
  }), { matin: 0, soir: 0, total: 0, amount: 0 })
  return { rows, totals, orderCount, serviceDay: anchor }
}

/** « 100 g de sucre », « 1 litre de lait », « 2 œufs » → { qty, unit, name }.
 *  Unités des fiches techniques : g / ml / pcs (1 L = 1000 ml). */
export function parseIngredient(part) {
  const t = normalize(part).replace(/^(de|du|des|d')\s*/, '')
  const qty = parseNumber(t)
  let unit = 'pcs'
  let name = t
  if (/\b(kg|kilo|kilos|kilogramme|kilogrammes)\b/.test(t)) unit = 'g'
  else if (/\b(g|gramme|grammes)\b/.test(t)) unit = 'g'
  else if (/\b(ml|millilitre|millilitres)\b/.test(t)) unit = 'ml'
  else if (/\b(cl|centilitre|centilitres)\b/.test(t)) unit = 'ml'
  else if (/\b(l|litre|litres)\b/.test(t)) { unit = 'ml'; }
  name = name
    .replace(/\d+(?:[.,]\d+)?/g, ' ')
    .replace(/\b(kg|kilo|kilos|kilogramme|kilogrammes|g|gramme|grammes|ml|millilitre|millilitres|cl|centilitre|centilitres|l|litre|litres|piece|pieces|pcs)\b/g, ' ')
    .replace(/\b(de|du|des|d')\b/g, ' ')
    .replace(/\s+/g, ' ').trim()
  const q =
    unit === 'g' && /\b(kg|kilo|kilos|kilogramme|kilogrammes)\b/.test(t) ? (qty || 0) * 1000
    : unit === 'ml' && /\b(l|litre|litres)\b/.test(t) ? (qty || 0) * 1000
    : unit === 'ml' && /\b(cl|centilitre|centilitres)\b/.test(t) ? (qty || 0) * 10
    : qty
  return { qty: q, unit, name }
}

/**
 * Analyse un message. ctx = { stock, menu, categories, role }.
 * pending = commande en attente de précision (lieu, confirmation…).
 * Renvoie { intent, ... } ou { intent: 'clarify', question, pending }
 * ou { intent: 'unknown' }.
 */
export function parseCommand(rawText, ctx = {}, pending = null) {
  const text = normalize(rawText)
  const stock = ctx.stock || []
  const menu = ctx.menu || []
  const categories = ctx.categories || []
  const role = ctx.role || ''

  // --- Suite d'une question en attente (lieu, confirmation, choix, nombre…) ---
  if (pending) {
    if (pending.wait === 'location') {
      const loc = detectLocation(text)
      if (!loc) return { intent: 'clarify', question: 'En cuisine ou au magasin ?', pending }
      const cmd = { ...pending.cmd, location: loc }
      delete cmd.cases
      if (pending.cmd.cases) {
        const size = CASE_SIZES[normalize(pending.cmd.item.name)]
        if (size == null) return { intent: 'clarify', question: `Une caisse de ${pending.cmd.item.name}, c'est combien ?`, pending: { wait: 'case_size', cmd, cases: pending.cmd.qty ?? 1 } }
        cmd.qty = (pending.cmd.qty ?? 1) * size
      }
      return cmd
    }
    if (pending.wait === 'confirm') {
      if (/^(oui|ok|d'accord|confirme|vas-y|vasi|yes)\b/.test(text)) return pending.cmd
      if (/^(non|annule|stop|non merci)\b/.test(text)) return { intent: 'cancelled' }
      return { intent: 'clarify', question: 'Oui pour confirmer, non pour annuler.', pending }
    }
    if (pending.wait === 'choice') {
      const m = matchItem(text, pending.options)
      if (m && m.item) {
        const cmd = { ...pending.cmd, item: m.item }
        delete cmd.cases
        delete cmd.needLocation
        if (pending.cmd.cases) {
          const size = CASE_SIZES[normalize(m.item.name)]
          if (size == null) return { intent: 'clarify', question: `Une caisse de ${m.item.name}, c'est combien ?`, pending: { wait: 'case_size', cmd, cases: pending.cmd.qty ?? 1 } }
          cmd.qty = (pending.cmd.qty ?? 1) * size
        }
        if (pending.cmd.needLocation) {
          return { intent: 'clarify', question: 'En cuisine ou au magasin ?', pending: { wait: 'add_location', item: m.item, qty: cmd.qty, cases: false } }
        }
        return cmd
      }
      return { intent: 'clarify', question: 'Lequel : ' + pending.options.map(o => o.name).join(', ') + ' ?', pending }
    }
    if (pending.wait === 'qty') {
      const n = parseNumber(text)
      if (n == null) return { intent: 'clarify', question: 'Combien ? (donne-moi juste le nombre)', pending }
      return parseCommand(pending.base + ' ' + n, ctx)
    }
    if (pending.wait === 'case_size') {
      const n = parseNumber(text)
      if (n == null) return { intent: 'clarify', question: `Une caisse de ${pending.cmd.item.name}, c'est combien ?`, pending }
      return { ...pending.cmd, qty: (pending.cases ?? 1) * n }
    }
    if (pending.wait === 'add_location') {
      const loc = detectLocation(text)
      if (!loc) return { intent: 'clarify', question: 'En cuisine ou au magasin ?', pending }
      const base = loc === 'cuisine'
        ? { intent: 'stock_out', item: pending.item }
        : { intent: 'stock_in', item: pending.item, location: 'magasin' }
      if (pending.cases) {
        const size = CASE_SIZES[normalize(pending.item.name)]
        if (size == null) return { intent: 'clarify', question: `Une caisse de ${pending.item.name}, c'est combien ?`, pending: { wait: 'case_size', cmd: base, cases: pending.qty ?? 1 } }
        return { ...base, qty: (pending.qty ?? 1) * size }
      }
      return { ...base, qty: pending.qty }
    }
    if (pending.wait === 'price') {
      const n = parseNumber(text)
      if (n == null) return { intent: 'clarify', question: 'Quel prix ? (donne-moi juste le nombre)', pending }
      return { ...pending.cmd, price: n }
    }
    if (pending.wait === 'category') {
      const cat = detectCategory(text, categories)
      if (!cat) return { intent: 'clarify', question: 'Dans quelle rubrique : ' + (categories || []).map(c => c.label || c.slug).join(', ') + ' ?', pending }
      return { ...pending.cmd, cat }
    }
    if (pending.wait === 'name') {
      const name = rawText.trim()
      if (!name) return { intent: 'clarify', question: 'Comment ça s’appelle ?', pending }
      if (pending.kind === 'stock_add') return { intent: 'stock_add', name, unit: 'unité' }
      if (pending.kind === 'dish_add') {
        return { intent: 'clarify', question: `Quel prix pour ${name} ?`, pending: { wait: 'price', cmd: { intent: 'dish_add', name } } }
      }
    }
    if (pending.wait === 'recipe_lines') {
      const parts = text.split(/\s+et\s+|\s*,\s*|\s*\+\s*/).map(p => p.trim()).filter(Boolean)
      const lines = parts.map(parseIngredient).filter(l => l.name && l.qty != null)
      if (!lines.length) return { intent: 'clarify', question: 'De quoi est-il composé ? (ex. « 1 lait et 2 œufs »)', pending }
      return { ...pending.cmd, lines }
    }
  }

  const has = (...words) => words.some(w => new RegExp('\\b' + w + '\\b').test(text))
  const qty = parseNumber(text)

  // --- Aide / ce qu'il sait faire ---
  if (has('aide', 'help') || /que (sais|peux)-tu/.test(text) || text === 'bonjour' || text === 'salut') {
    return { intent: 'help' }
  }

  // --- Stock bas / alertes ---
  if (has('bas', 'alerte', 'alertes', 'manque', 'seuil')) {
    return { intent: 'low_stock' }
  }

  // --- Combien de X sont sortis aujourd'hui ? (ventes du jour, matin / soir) ---
  // AVANT le « Combien de X ? » du stock : « NSNS » n'est pas un article de stock.
  if (/sorti|vendu/.test(text) || (has('combien') && /aujourd|matin|soir/.test(text))) {
    const sold = soldToday(ctx.orders || [])
    if (!sold.rows.length) return { intent: 'sold_empty' }
    const period = /matin/.test(text) ? 'matin' : /soir/.test(text) ? 'soir' : null
    const name = extractItemName(text, ['combien', 'de', 'du', 'des', 'sorti', 'sortis', 'sortie', 'sorties', 'vendu', 'vendus', 'vendue', 'vendues', 'aujourd', 'hui', 'matin', 'soir', 'ce', 'sont', 'est', 'il', 'y', 'a', 'qu', 'qui'])
    if (!name) return { intent: 'sold_all' }
    const m = matchItem(name, sold.rows)
    if (!m) return { intent: 'not_found', what: name || 'ce produit', kind: 'vendu' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel produit : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'sold_query', period } } }
    return { intent: 'sold_query', item: m.item, period }
  }

  // --- Combien de X ? ---
  if (/^combien/.test(text) || has('combien')) {
    const name = extractItemName(text, ['combien'])
    const m = matchItem(name, stock)
    if (!m) return { intent: 'not_found', what: name || 'cet article', kind: 'stock' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel article : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'stock_query', _name: name } } }
    return { intent: 'stock_query', item: m.item, location: detectLocation(text) }
  }

  // --- Photo sur un plat : « Mets cette photo sur le NSNS », « Photo pour le NSNS » ---
  // AVANT les verbes d'envoi (« mets ») qui, sinon, partiraient dans le stock.
  if (/photo/.test(text) && has('sur', 'pour', 'au', 'a')) {
    if (role !== 'admin') return { intent: 'forbidden', what: 'mettre une photo sur un plat (admin seulement)' }
    const name = extractItemName(text, ['photo', 'mets', 'mettre', 'cette', 'ce', 'sur', 'pour', 'au', 'a', 'le', 'la', 'du', 'de'])
    const m = matchItem(name, menu)
    if (!m) return { intent: 'not_found', what: name || 'ce plat', kind: 'plat' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel plat : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'dish_photo' } } }
    return { intent: 'dish_photo', item: m.item }
  }

  // --- Comptage (fixe le stock à la valeur comptée) ---
  if (has('compte', 'compter', 'comptage', 'inventaire', 'recense', 'recenser')) {
    if (qty == null) return { intent: 'clarify', question: 'Combien as-tu compté ?', pending: { wait: 'qty', base: rawText } }
    const name = extractItemName(text, ['compte', 'compter', 'comptage', 'inventaire', 'recense', 'recenser'])
    const m = matchItem(name, stock)
    if (!m) return { intent: 'not_found', what: name || 'cet article', kind: 'stock' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel article : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'stock_count', qty, cases: /\bcaisse/.test(text) } } }
    const loc = detectLocation(text)
    if (!loc) return { intent: 'clarify', question: `Tu as compté ${qty} ${m.item.name} — en cuisine ou au magasin ?`, pending: { wait: 'location', cmd: { intent: 'stock_count', item: m.item, qty, cases: /\bcaisse/.test(text) } } }
    const cqCount = caseQty(text, m.item, qty)
    if (cqCount.ask) return { intent: 'clarify', question: `Une caisse de ${m.item.name}, c'est combien ?`, pending: { wait: 'case_size', cmd: { intent: 'stock_count', item: m.item, location: loc }, cases: qty ?? 1 } }
    return { intent: 'stock_count', item: m.item, qty: cqCount.qty, location: loc }
  }

  // --- Réception au magasin / ajout ---
  if (has('recu', 'reception', 'livraison', 'livre')) {
    if (qty == null) return { intent: 'clarify', question: 'Combien as-tu reçu ?', pending: { wait: 'qty', base: rawText } }
    const name = extractItemName(text, ['recu', 'reception', 'livraison', 'livre', 'reçu'])
    const m = matchItem(name, stock)
    if (!m) return { intent: 'not_found', what: name || 'cet article', kind: 'stock' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel article : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'stock_in', qty, cases: /\bcaisse/.test(text) } } }
    const cqIn = caseQty(text, m.item, qty)
    if (cqIn.ask) return { intent: 'clarify', question: `Une caisse de ${m.item.name}, c'est combien ?`, pending: { wait: 'case_size', cmd: { intent: 'stock_in', item: m.item, location: detectLocation(text) || 'magasin' }, cases: qty ?? 1 } }
    return { intent: 'stock_in', item: m.item, qty: cqIn.qty, location: detectLocation(text) || 'magasin' }
  }

  // --- Envoi magasin -> cuisine ---
  if (has('envoie', 'envoyer', 'transfere', 'transferer', 'deplace', 'deplacer', 'mets', 'mettre', 'apporte')) {
    if (qty == null) return { intent: 'clarify', question: 'Combien ?', pending: { wait: 'qty', base: rawText } }
    const name = extractItemName(text, ['envoie', 'envoyer', 'transfere', 'transferer', 'deplace', 'deplacer', 'mets', 'mettre', 'apporte'])
    const m = matchItem(name, stock)
    if (!m) return { intent: 'not_found', what: name || 'cet article', kind: 'stock' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel article : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'stock_out', qty, cases: /\bcaisse/.test(text) } } }
    const cqOut = caseQty(text, m.item, qty)
    if (cqOut.ask) return { intent: 'clarify', question: `Une caisse de ${m.item.name}, c'est combien ?`, pending: { wait: 'case_size', cmd: { intent: 'stock_out', item: m.item }, cases: qty ?? 1 } }
    return { intent: 'stock_out', item: m.item, qty: cqOut.qty }
  }

  // --- Ajout : « Ajoute X en cuisine » = envoi du magasin vers la cuisine,
  // « Ajoute X au magasin » = réception. Sans lieu, on demande (on ne devine
  // pas : envoyer en cuisine retire du magasin, recevoir l'augmente).
  // « Ajoute un plat » / « Ajoute un article » ne passent pas ici : ce sont
  // le nouveau plat et le nouvel article, traités plus bas.
  if (has('ajoute', 'ajouter', 'rajoute', 'rajouter') && !/ajoute (le |un )?plat|ajoute (un |l')?article/.test(text)) {
    if (qty == null) return { intent: 'clarify', question: 'Combien ?', pending: { wait: 'qty', base: rawText } }
    const name = extractItemName(text, ['ajoute', 'ajouter', 'rajoute', 'rajouter'])
    const m = matchItem(name, stock)
    if (!m) return { intent: 'not_found', what: name || 'cet article', kind: 'stock' }
    const loc = detectLocation(text)
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel article : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: loc === 'magasin' ? 'stock_in' : 'stock_out', qty, cases: /\bcaisse/.test(text), needLocation: !loc } } }
    if (!loc) return { intent: 'clarify', question: 'En cuisine ou au magasin ?', pending: { wait: 'add_location', item: m.item, qty, cases: /\bcaisse/.test(text) } }
    if (loc === 'magasin') {
      const cq = caseQty(text, m.item, qty)
      if (cq.ask) return { intent: 'clarify', question: `Une caisse de ${m.item.name}, c'est combien ?`, pending: { wait: 'case_size', cmd: { intent: 'stock_in', item: m.item, location: 'magasin' }, cases: qty ?? 1 } }
      return { intent: 'stock_in', item: m.item, qty: cq.qty, location: 'magasin' }
    }
    const cq = caseQty(text, m.item, qty)
    if (cq.ask) return { intent: 'clarify', question: `Une caisse de ${m.item.name}, c'est combien ?`, pending: { wait: 'case_size', cmd: { intent: 'stock_out', item: m.item }, cases: qty ?? 1 } }
    return { intent: 'stock_out', item: m.item, qty: cq.qty }
  }

  // --- Consommation cuisine ---
  if (has('utilise', 'utiliser', 'consomme', 'consommer', 'perte', 'casse', 'casser')) {
    if (qty == null) return { intent: 'clarify', question: 'Combien ?', pending: { wait: 'qty', base: rawText } }
    const name = extractItemName(text, ['utilise', 'utiliser', 'consomme', 'consommer', 'perte', 'casse', 'casser'])
    const m = matchItem(name, stock)
    if (!m) return { intent: 'not_found', what: name || 'cet article', kind: 'stock' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel article : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'stock_use', qty } } }
    const reason = has('perte') ? 'Perte' : has('casse', 'casser') ? 'Casse' : 'Utilisé'
    return { intent: 'stock_use', item: m.item, qty, reason }
  }

  // --- Nouvel article de stock ---
  if (/nouvel article|nouveau article|cree (un |l')?article|ajoute (un |l')?article/.test(text)) {
    let name = text
      .replace(/nouvel article|nouveau article|cree (un |l')?article|ajoute (un |l')?article/g, ' ')
    name = name.replace(/\b(en|kg|carton|unite|paquet|sachet|boite|plaquette|litre|l)\b/g, ' ').replace(/\s+/g, ' ').trim()
    if (!name) return { intent: 'clarify', question: 'Comment s’appelle le nouvel article ?', pending: { wait: 'name', kind: 'stock_add' } }
    const unit = /kg/.test(text) ? 'kg' : /carton/.test(text) ? 'carton' : /litre|\bl\b/.test(text) ? 'L' : 'unité'
    return { intent: 'stock_add', name, unit }
  }

  // --- Lier un ingrédient à son article de stock : « L'ingrédient Lait, c'est l'article Lait café » ---
  if (/ingredient/.test(text) && /c est|lier|correspond/.test(text)) {
    if (role !== 'admin') return { intent: 'forbidden', what: 'lier un ingrédient au stock (admin seulement)' }
    const parts = text.split(/c est|lier|correspond/)
    if (parts.length < 2) return { intent: 'unknown' }
    const ingName = parts[0].replace(/ingredient/g, ' ').replace(/\b(l|le|la)\b/g, ' ').replace(/,/g, ' ').replace(/\s+/g, ' ').trim()
    const stockName = parts[1].replace(/article/g, ' ').replace(/stock/g, ' ').replace(/\b(du|de|le|la|l)\b/g, ' ').replace(/,/g, ' ').replace(/\s+/g, ' ').trim()
    if (!ingName || !stockName) return { intent: 'unknown' }
    return { intent: 'ingredient_link', ingName, stockName }
  }

  // --- Plat composé (fiche technique) : « Le NSNS est composé de 1 lait et 2 œufs »,
  // « Recette du NSNS : 100 g de sucre, 2 œufs », « Fiche technique du Jus mangue : … » ---
  if (/compose|recette|fiche/.test(text)) {
    if (role !== 'admin') return { intent: 'forbidden', what: 'composer un plat (admin seulement)' }
    const dish = findDishInText(text, menu)
    if (!dish) return { intent: 'not_found', what: 'ce plat', kind: 'plat' }
    const norm = normalize(text)
    const di = norm.indexOf(normalize(dish.name))
    let ingPart = norm.slice(di + normalize(dish.name).length)
      .replace(/^\s*(est composee? de|composee? de|est fait de|faite? de|avec|de)\b\s*/g, ' ')
      .trim()
    const parts = ingPart.split(/\s+et\s+|\s*,\s*|\s*\+\s*/).map(p => p.trim()).filter(Boolean)
    const lines = parts.map(parseIngredient).filter(l => l.name && l.qty != null)
    if (!lines.length) return { intent: 'clarify', question: `De quoi est composé ${dish.name} ? (ex. « 1 lait et 2 œufs »)`, pending: { wait: 'recipe_lines', cmd: { intent: 'dish_recipe', item: dish } } }
    return { intent: 'dish_recipe', item: dish, lines }
  }

  // --- Nouveau plat ---
  if (/nouveau plat|ajoute (le |un )?plat|cree (le |un )?plat/.test(text)) {
    if (role !== 'admin') return { intent: 'forbidden', what: 'ajouter un plat (admin seulement)' }
    const price = parseNumber(text.replace(/.*\b(a|prix)\b/, ' ')) ?? parseNumber(text)
    let name = text
      .replace(/nouveau plat|ajoute (le |un )?plat|cree (le |un )?plat/g, ' ')
      .replace(/\ba\b\s*\d+(?:[.,]\d+)?/g, ' ')
      .replace(/\d+(?:[.,]\d+)?\s*(mru|francs?|f\b)?/g, ' ')
      .replace(/\b(dans|en|cat[eé]gorie)\b.*$/g, ' ')
      .replace(/\s+/g, ' ').trim()
    name = name.replace(/^(le|la|un|une|du|des)\s+/g, '')
    const cat = detectCategory(text, categories)
    if (!name) return { intent: 'clarify', question: 'Comment s’appelle le nouveau plat ?', pending: { wait: 'name', kind: 'dish_add' } }
    if (price == null) return { intent: 'clarify', question: `Quel prix pour ${name} ?`, pending: { wait: 'price', cmd: { intent: 'dish_add', name, cat } } }
    if (!cat) return { intent: 'clarify', question: `Dans quelle rubrique : ${(categories || []).map(c => c.label || c.slug).join(', ')} ?`, pending: { wait: 'category', cmd: { intent: 'dish_add', name, price } } }
    return { intent: 'dish_add', name, price, cat }
  }

  // --- Prix d'un plat (question) — AVANT le changement de prix, sinon
  // « Quel est le prix du jus orange ? » partirait dans « prix » + nombre. ---
  if (/quel (est le )?prix/.test(text)) {
    const name = extractItemName(text, ['quel', 'est', 'le', 'prix', 'de', 'du'])
    const m = matchItem(name, menu)
    if (!m) return { intent: 'not_found', what: name || 'ce plat', kind: 'plat' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel plat : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'dish_price_query' } } }
    return { intent: 'dish_price_query', item: m.item }
  }

  // --- Changer le prix d'un plat ---
  if (has('prix')) {
    if (role !== 'admin') return { intent: 'forbidden', what: 'changer un prix (admin seulement)' }
    const price = parseNumber(text)
    const name = extractItemName(text, ['prix', 'du', 'de', 'le', 'la', 'a'])
    const m = matchItem(name, menu)
    if (!m) return { intent: 'not_found', what: name || 'ce plat', kind: 'plat' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel plat : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'dish_price', price } } }
    if (price == null) return { intent: 'clarify', question: `Quel nouveau prix pour ${m.item.name} ?`, pending: { wait: 'price', cmd: { intent: 'dish_price', item: m.item } } }
    return { intent: 'dish_price', item: m.item, price }
  }

  // --- Activer / désactiver un plat ---
  if (has('desactive', 'desactiver', 'active', 'activer')) {
    if (role !== 'admin') return { intent: 'forbidden', what: 'activer ou désactiver un plat (admin seulement)' }
    const off = has('desactive', 'desactiver')
    const name = extractItemName(text, ['desactive', 'desactiver', 'active', 'activer', 'le', 'la'])
    const m = matchItem(name, menu)
    if (!m) return { intent: 'not_found', what: name || 'ce plat', kind: 'plat' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel plat : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'dish_toggle', off } } }
    return { intent: 'dish_toggle', item: m.item, off }
  }

  // --- Supprimer un plat (avec confirmation) ---
  if (has('supprime', 'supprimer')) {
    if (role !== 'admin') return { intent: 'forbidden', what: 'supprimer un plat (admin seulement)' }
    const name = extractItemName(text, ['supprime', 'supprimer', 'le', 'la', 'plat'])
    const m = matchItem(name, menu)
    if (!m) return { intent: 'not_found', what: name || 'ce plat', kind: 'plat' }
    if (m.ambiguous) return { intent: 'clarify', question: 'Tu parles de quel plat : ' + m.ambiguous.map(o => o.name).join(', ') + ' ?', pending: { wait: 'choice', options: m.ambiguous, cmd: { intent: 'dish_delete' } } }
    return { intent: 'clarify', question: `Supprimer définitivement « ${m.item.name} » du menu ? Réponds oui pour confirmer.`, pending: { wait: 'confirm', cmd: { intent: 'dish_delete', item: m.item } } }
  }

  return { intent: 'unknown' }
}

/** Joli nombre en français (10, 1,5…). */
function fmt(n) {
  return Number(n || 0).toLocaleString('fr-FR', { maximumFractionDigits: 3 })
}

/**
 * Exécute une commande comprise. api = { stockCount, stockIn, stockOut,
 * stockUse, addStockItem, lowStock, saveDish, toggleDish, deleteDish, refresh }.
 * Renvoie { text, goto?: 'kstock' | 'stock' | 'menu' }.
 * Toute erreur de la base est renvoyée telle quelle, en français.
 */
export async function executeCommand(cmd, api) {
  const res = await executeCommandInner(cmd, api)
  const role = api?.staff?.role || ''
  const levels = { new: 'o', orders: 'g', paylist: 'g', hist: 'g', kds: 'k', stock: 'm', kstock: 'k', inventory: 'm', stats: 'a', menu: 'a', qr: 'a', delivery: 'm', closing: 'm', accounting: 'a', recipes: 'a', reset: 'a' }
  const ok =
    res?.goto &&
    levels[res.goto] &&
    (levels[res.goto] === 'a' ? role === 'admin'
      : levels[res.goto] === 'o' ? ['admin', 'gerant', 'serveur'].includes(role)
      : levels[res.goto] === 'k' ? ['admin', 'gerant', 'cuisine'].includes(role)
      : levels[res.goto] === 'm' ? ['admin', 'gerant'].includes(role)
      : ['admin', 'gerant', 'serveur'].includes(role)) &&
    (role !== 'cuisine' || res.goto === 'kds' || res.goto === 'kstock')
  if (res?.goto && !ok) { const { goto, ...rest } = res; return rest }
  return res
}

async function executeCommandInner(cmd, api) {
  try {
    switch (cmd.intent) {
      case 'help':
        return { text: 'Je peux faire ça pour toi :\n' + CAPABILITIES.map(c => '• ' + c).join('\n') }
      case 'cancelled':
        return { text: 'Annulé, rien n’a été changé.' }
      case 'forbidden':
        return { text: `Je ne peux pas : ${cmd.what}. Demande à l’admin.` }
      case 'not_found':
        return { text: cmd.kind === 'vendu'
          ? `Rien de vendu aujourd’hui sous le nom ${cmd.what}. Regarde l’onglet Inventaire pour tout ce qui est sorti.`
          : `Je ne trouve pas ${cmd.what} ${cmd.kind === 'stock' ? 'dans le stock' : 'au menu'}. Vérifie le nom, ou dis-moi comment il s’écrit.` }
      case 'sold_empty':
        return { text: 'Rien n’est sorti aujourd’hui pour l’instant.' }
      case 'sold_all': {
        const sold = soldToday(api.orders || [])
        if (!sold.rows.length) return { text: 'Rien n’est sorti aujourd’hui pour l’instant.' }
        const lines = sold.rows.map(r => `• ${r.name} : ${fmt(r.total)} (matin ${fmt(r.matin)}, soir ${fmt(r.soir)})`).join('\n')
        return { text: `Ce qui est sorti aujourd’hui (${fmt(sold.totals.total)} produits, ${fmt(sold.orderCount)} commandes) :\n${lines}\nTotal matin : ${fmt(sold.totals.matin)} · soir : ${fmt(sold.totals.soir)}.`, goto: 'inventory' }
      }
      case 'sold_query': {
        const r = cmd.item
        if (cmd.period === 'matin') return { text: `${r.name} ce matin : ${fmt(r.matin)}.`, goto: 'inventory' }
        if (cmd.period === 'soir') return { text: `${r.name} ce soir : ${fmt(r.soir)}.`, goto: 'inventory' }
        return { text: `${r.name} aujourd’hui : ${fmt(r.total)} au total (matin ${fmt(r.matin)}, soir ${fmt(r.soir)}).`, goto: 'inventory' }
      }
      case 'unknown':
        return { text: 'Je n’ai pas compris. Je sais faire :\n' + CAPABILITIES.map(c => '• ' + c).join('\n') }
      case 'low_stock': {
        const rows = await api.lowStock()
        if (!rows || !rows.length) return { text: 'Rien sous le seuil en cuisine pour l’instant.' }
        return { text: 'Sous le seuil en cuisine :\n' + rows.map(r => `• ${r.name} : ${fmt(r.qty)} ${r.unit} (seuil ${fmt(r.min_qty)})`).join('\n'), goto: 'kstock' }
      }
      case 'stock_query': {
        const row = (await api.listStock()).find(s => s.id === cmd.item.id)
        if (!row) return { text: `Je ne vois pas ${cmd.item.name} dans le stock.` }
        if (cmd.location === 'cuisine') return { text: `${row.name} en cuisine : ${fmt(row.qty_cuisine)} ${row.unit}.`, goto: 'kstock' }
        if (cmd.location === 'magasin') return { text: `${row.name} au magasin : ${fmt(row.qty_on_hand)} ${row.unit}.`, goto: 'stock' }
        return { text: `${row.name} : ${fmt(row.qty_on_hand)} ${row.unit} au magasin, ${fmt(row.qty_cuisine)} ${row.unit} en cuisine.`, goto: 'kstock' }
      }
      case 'stock_count': {
        await api.stockCount({ item: cmd.item.id, counted: cmd.qty, note: 'Comptage via assistant', location: cmd.location })
        return { text: `Compté : ${cmd.item.name} = ${fmt(cmd.qty)} ${cmd.item.unit} en ${cmd.location}.`, goto: cmd.location === 'cuisine' ? 'kstock' : 'stock' }
      }
      case 'stock_in': {
        await api.stockIn({ item: cmd.item.id, qty: cmd.qty, note: 'Réception via assistant' })
        return { text: `Reçu au magasin : ${fmt(cmd.qty)} ${cmd.item.unit} de ${cmd.item.name}.`, goto: 'stock' }
      }
      case 'stock_out': {
        await api.stockOut({ item: cmd.item.id, qty: cmd.qty, note: 'Envoi en cuisine via assistant' })
        return { text: `Envoyé en cuisine : ${fmt(cmd.qty)} ${cmd.item.unit} de ${cmd.item.name} (retiré du magasin).`, goto: 'kstock' }
      }
      case 'stock_use': {
        await api.stockUse({ item: cmd.item.id, qty: cmd.qty, reason: cmd.reason, note: 'Via assistant' })
        return { text: `${cmd.reason} : ${fmt(cmd.qty)} ${cmd.item.unit} de ${cmd.item.name} en cuisine.`, goto: 'kstock' }
      }
      case 'stock_add': {
        await api.addStockItem({ name: cmd.name, unit: cmd.unit, category: null, minQty: 0, minCuisine: 0 })
        return { text: `Nouvel article créé : ${cmd.name} (${cmd.unit}). Il apparaît dans le stock, avec 0 partout.`, goto: 'stock' }
      }
      case 'dish_add': {
        const name = cmd.name.charAt(0).toUpperCase() + cmd.name.slice(1)
        await api.saveDish({ name, desc: '', cat: cmd.cat, price: cmd.price, img: api.photo || '' }, null)
        await api.refresh()
        return { text: `Plat ajouté au menu : ${name} à ${fmt(cmd.price)} MRU (${cmd.cat})${api.photo ? ' avec la photo.' : '.'}`, goto: 'menu', usedPhoto: !!api.photo }
      }
      case 'dish_photo': {
        if (!api.photo) return { text: 'Envoie d’abord la photo avec le bouton appareil photo, puis dis-moi pour quel plat.' }
        const d = cmd.item
        await api.saveDish({ name: d.name, desc: d.desc || '', cat: d.cat, price: d.price, img: api.photo }, d.id)
        await api.refresh()
        return { text: `Photo mise sur ${d.name} : elle apparaît maintenant au menu.`, goto: 'menu', usedPhoto: true }
      }
      case 'dish_recipe': {
        const ings = await api.listIngredients()
        const stock = api.stock || []
        const lines = []
        const created = []
        const linked = []
        const unlinked = []
        for (const l of cmd.lines) {
          const m = matchItem(l.name, ings)
          if (m && m.ambiguous) return { text: `« ${l.name} » est ambigu : ${m.ambiguous.map(o => o.name).join(', ')} ? Précise le nom exact, rien n’a été enregistré.` }
          let ing = m && m.item
          if (!ing) {
            ing = await api.addIngredient({ name: l.name.charAt(0).toUpperCase() + l.name.slice(1), unit: l.unit })
            created.push(ing.name)
            ings.push(ing)
          }
          lines.push({ ingredient_id: ing.id, qty: l.qty, unit: l.unit })
          // Lien avec l'article de stock du même nom (SQL 23 : la déduction
          // et la rupture suivent ce lien ; sinon, même nom exact en base).
          if (!ing.stock_item_id) {
            const n = normalize(ing.name)
            const exact = stock.filter(s => normalize(s.name) === n)
            const contains = exact.length ? [] : stock.filter(s => normalize(s.name).includes(n) || n.includes(normalize(s.name)))
            const target = exact[0] || (contains.length === 1 ? contains[0] : null)
            if (target) {
              await api.updateIngredient(ing.id, { stock_item_id: target.id })
              ing.stock_item_id = target.id
              linked.push(`${ing.name} → ${target.name}`)
            } else if (contains.length > 1) {
              unlinked.push(`${ing.name} (plusieurs articles possibles : ${contains.map(c => c.name).join(', ')})`)
            } else {
              unlinked.push(`${ing.name} (aucun article de stock du même nom)`)
            }
          }
        }
        await api.saveRecipeLines(cmd.item.id, lines)
        const desc = lines.map(l => {
          const ing = ings.find(x => x.id === l.ingredient_id)
          const n = ing ? ing.name : '?'
          return l.unit === 'pcs' ? `${fmt(l.qty)} ${n}` : `${fmt(l.qty)} ${l.unit} de ${n}`
        }).join(', ')
        return {
          text: `Fiche de ${cmd.item.name} enregistrée : ${desc}. Le coût de revient et la marge se calculent dans l’onglet Recettes, et le stock se déduit tout seul à chaque commande.${created.length ? ` J’ai créé ${created.length === 1 ? 'l’ingrédient' : 'les ingrédients'} : ${created.join(', ')} — pense à mettre son prix d’achat dans l’onglet Recettes pour que le coût soit juste.` : ''}${linked.length ? `\nLié au stock : ${linked.join(', ')} — la déduction et la rupture suivront ces articles.` : ''}${unlinked.length ? `\nSans lien stock (pas de déduction ni de rupture pour ${unlinked.length === 1 ? 'cet ingrédient' : 'ces ingrédients'}) : ${unlinked.join('; ')}. Dis-moi par exemple « L’ingrédient Lait, c’est l’article Lait café » et je le lierai.` : ''}`,
          goto: 'recipes'
        }
      }
      case 'ingredient_link': {
        const ings = await api.listIngredients()
        const stock = api.stock || []
        const im = matchItem(cmd.ingName, ings)
        if (im && im.ambiguous) return { text: `Ingrédient ambigu : ${im.ambiguous.map(o => o.name).join(', ')} ? Précise le nom exact.` }
        const ing = im && im.item
        if (!ing) return { text: `Je ne trouve pas l’ingrédient ${cmd.ingName}. Vérifie son nom dans l’onglet Recettes.` }
        const sm = matchItem(cmd.stockName, stock)
        if (sm && sm.ambiguous) return { text: `Article de stock ambigu : ${sm.ambiguous.map(o => o.name).join(', ')} ? Précise le nom exact.` }
        const st = sm && sm.item
        if (!st) return { text: `Je ne trouve pas l’article de stock ${cmd.stockName}. Vérifie son nom dans l’onglet Stock.` }
        await api.updateIngredient(ing.id, { stock_item_id: st.id })
        return { text: `Lié : l’ingrédient ${ing.name} correspond à l’article de stock ${st.name}. Les commandes de plats qui l’utilisent déduiront le stock, et le plat passera en rupture quand il n’y en aura plus.`, goto: 'recipes' }
      }
      case 'dish_price': {
        const d = cmd.item
        await api.saveDish({ name: d.name, desc: d.desc ?? d.description ?? '', cat: d.cat ?? d.category_slug, price: cmd.price, img: d.img ?? d.image_url ?? '' }, d.id)
        await api.refresh()
        return { text: `Prix changé : ${d.name} passe à ${fmt(cmd.price)} MRU (avant ${fmt(d.price)} MRU).`, goto: 'menu' }
      }
      case 'dish_price_query': {
        return { text: `${cmd.item.name} : ${fmt(cmd.item.price)} MRU.`, goto: 'menu' }
      }
      case 'dish_toggle': {
        if (cmd.off && cmd.item.on === false) return { text: `${cmd.item.name} est déjà désactivé.`, goto: 'menu' }
        if (!cmd.off && cmd.item.on !== false) return { text: `${cmd.item.name} est déjà actif.`, goto: 'menu' }
        await api.toggleDish({ id: cmd.item.id, on: cmd.item.on })
        await api.refresh()
        return { text: cmd.off ? `${cmd.item.name} désactivé : il n’apparaît plus au menu.` : `${cmd.item.name} réactivé : il réapparaît au menu.`, goto: 'menu' }
      }
      case 'dish_delete': {
        await api.deleteDish(cmd.item.id)
        await api.refresh()
        return { text: `Plat supprimé du menu : ${cmd.item.name}.`, goto: 'menu' }
      }
      default:
        return { text: 'Je n’ai pas compris. Je sais faire :\n' + CAPABILITIES.map(c => '• ' + c).join('\n') }
    }
  } catch (e) {
    return { text: 'Ça n’a pas marché : ' + (e && e.message ? e.message : 'erreur inconnue') }
  }
}
