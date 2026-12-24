'use client'

import { useEffect, useMemo, useState } from 'react'
import { CATEGORIES, M, TAKEAWAY_CHOICE_IDS, TAKEAWAY_PRICE, formulaForDish } from '@/lib/config'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { Dialog } from './OrdersTab'
import Icon from '@/components/Icon'
import FormulaChoiceDialog from './FormulaChoiceDialog'

const RUBRIQUE_LABEL = { formules: 'Petit déjeuner', 'boissons-chaudes': 'Café', jus: 'Jus', viennoiseries: 'Viennoiseries', plats: 'Plats', douceurs: 'Douceurs' }
const RUBRIQUE_IMG = { formules: '/produits/croissant.webp', 'boissons-chaudes': '/produits/cafe.webp', jus: '/produits/jus.webp', viennoiseries: '/produits/pain-chocolat.webp', plats: '/produits/omelette.webp', douceurs: '/produits/fondant.webp' }
const safeImg = u => (typeof u === 'string' && /^(https?:\/\/|data:image\/|\/produits\/|\/brand\/)/i.test(u) ? u : '')

// Badge de stock (SQL 24) : « 27 », « 1 carton », « 1.5 sachet » — juste le
// nombre quand l'unité est « unité ».
const fmtStock = (qty, unit) => {
  const s = Number.isInteger(qty) ? String(qty) : qty.toLocaleString('fr-FR', { maximumFractionDigits: 2 })
  return unit && unit !== 'unité' ? s + ' ' + unit : s
}

/**
 * Prise de commande par le serveur / gérant / admin : table, plats, quantités, notes.
 * Présentation type caisse (cf. maquette « One Scale » d'Eod) : grille de cartes
 * photo des plats à gauche, récapitulatif de la commande à droite. Sur téléphone,
 * une seule colonne : les cartes puis le récap, avec la barre d'envoi en bas.
 */
export default function NewOrderTab({ onDone, onNavigate, search, onSearch, onCount }) {
  const { menu, categories, tables, placeOrder, staff, canPickServeuse, pickServeuses, orders } = usePos()
  const [table, setTable] = useState('')
  // Fenêtre de choix de la table (Eod, 26/11) : la liste des tables est
  // cachée derrière un bouton, pour ne plus avoir à défiler jusqu'aux Menus.
  const [tablePickerOpen, setTablePickerOpen] = useState(false)
  const [cat, setCat] = useState('')
  const [qLocal, setQLocal] = useState('')
  const q = search !== undefined ? search : qLocal
  const setQ = onSearch || setQLocal
  const [cart, setCart] = useState({}) // clé -> { key, id, name, price, qty, note, takeaway }
  // Clé d'une ligne : plat + note + emporté. Deux Pause café avec des choix différents
  // sont DEUX lignes (la base les garde séparées : l'index unique porte
  // aussi sur la note) ; deux fois le même choix fusionnent (quantité 2).
  // « Emporté » (Eod, 04/12) : pour NSNS, expresso, café au lait et zrig,
  // taper le plat ouvre la fenêtre « Sur place / Emporté » — la ligne
  // Emporté part avec la note « Emporté » et sort à 60 MRU au ticket.
  const lineKey = (id, note, takeaway) => id + '::' + (note || '') + '::' + (takeaway ? 'E' : '')
  // Note envoyée à la base pour une ligne : « Emporté » (+ la note libre
  // après « · ») quand la ligne est à emporter, sinon la note libre.
  const sendNote = l => (l.takeaway ? 'Emporté' + (l.note ? ' · ' + l.note : '') : l.note || '')
  // Plat « Sur place ou Emporté ? » en cours de choix (fenêtre modale).
  const [takeawayDish, setTakeawayDish] = useState(null)
  // Formule à choix en cours de saisie (Pause café : café puis jus).
  const [formulaDish, setFormulaDish] = useState(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [byId, setById] = useState('') // '' = moi-même
  // Grille rapide serveuse (téléphones, 24/11, photo d'Eod) : la serveuse
  // tape la tuile photo pour ajouter (+1 à chaque tap). Le badge STOCK est
  // le rond doré en haut à gauche (article du même nom, SQL 24) — Eod
  // ajoute les articles des plats préparés (zrig, NSNS…) côté admin ;
  // la quantité sélectionnée est en bas à droite, le prix à côté du nom.
  const isServeuse = staff?.role === 'serveur'
  const [stockCount, setStockCount] = useState({})
  useEffect(() => {
    let alive = true
    supabaseBrowser()
      ?.rpc('menu_stock_counts')
      .then(({ data, error }) => {
        if (!alive || error) return
        const map = {}
        for (const r of data || []) map[r.menu_item_id] = { qty: Number(r.qty), unit: r.unit }
        setStockCount(map)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [orders, menu])
  const [menuOpen, setMenuOpen] = useState(false)
  // Rupture (SQL 23) : plats dont un ingrédient lié manque en stock — en
  // rouge, non commandables. Rechargé à chaque changement de commande
  // (c'est là que le stock bouge) et quand le menu change.
  const [rupture, setRupture] = useState({})
  useEffect(() => {
    let alive = true
    supabaseBrowser()
      ?.rpc('menu_stock_status')
      .then(({ data, error }) => {
        if (!alive || error) return
        const map = {}
        for (const r of data || []) map[r.menu_item_id] = r.missing
        setRupture(map)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [orders, menu])
  // Table par défaut selon la personne : Serveuse 1 → Table 1 (T01).
  // Sans elle, le champ repart vide à chaque commande et il faut re-choisir la table.
  const tableFor = who => 'T01'
  const defaultTable = tables.find(t => t.code === tableFor(staff?.full_name))?.code || tables[0]?.code || ''
  // Choisir la serveuse ne change JAMAIS la table déjà choisie.
  const pickServeuse = id => setById(id)
  useEffect(() => {
    if (!table && tables.length) setTable(defaultTable)
  }, [tables, table, defaultTable])

  // Signale au surveilleur de version qu'une commande est en cours :
  // il attendra que le panier soit vide avant de recharger la page.
  useEffect(() => {
    window.__dugoutDraft = Object.keys(cart).length > 0
    return () => {
      window.__dugoutDraft = false
    }
  }, [cart])

  // Rubriques du filtre : seulement celles qui ont au moins un plat
  // disponible — sinon cliquer dessus donne une liste vide (Eod, 26/11).
  const cats = useMemo(() => {
    const base = categories.length ? categories : CATEGORIES
    const withDishes = new Set(menu.filter(d => d.on !== false).map(d => d.cat))
    return base.filter(c => withDishes.has(c.slug))
  }, [categories, menu])
  const dishes = useMemo(
    () =>
      menu
        .filter(d => d.on !== false)
        .filter(d => !cat || d.cat === cat)
        .filter(d => d.name.toLowerCase().includes(q.trim().toLowerCase())),
    [menu, cat, q]
  )

  // Cartes des rubriques (Eod, 26/11) : une image par catégorie — on clique
  // sur l'image, on voit tous les plats de la rubrique, on choisit, puis on
  // revient aux rubriques pour une autre rubrique avant de lancer la
  // commande. Image = photo du premier plat de la rubrique (icône si aucun
  // plat n'a de photo, ex. Chicha). inCart = quantité déjà choisie dans
  // cette rubrique (visible quand on revient aux rubriques).
  const catCards = useMemo(() => cats.map(c => {
    const first = menu.find(d => d.cat === c.slug && d.on !== false && safeImg(d.img))
    const count = menu.filter(d => d.cat === c.slug && d.on !== false).length
    const cartLines = Object.values(cart)
    const inCart = menu
      .filter(d => d.cat === c.slug)
      .reduce((a, d) => a + cartLines.filter(l => l.id === d.id).reduce((x, l) => x + l.qty, 0), 0)
    return { slug: c.slug, label: RUBRIQUE_LABEL[c.slug] || c.label, img: RUBRIQUE_IMG[c.slug] || first?.img || null, count, inCart }
  }), [cats, menu, cart])
  const lines = Object.values(cart)
  // Lignes telles qu'envoyées à placeOrder (note composée) — le panier,
  // lui, garde la note libre et le booléen takeaway séparés.
  const sendLines = lines.map(l => ({ ...l, note: sendNote(l) }))
  // Total du panier : 60 MRU l'unité Emporté, prix du menu sinon.
  const total = lines.reduce((a, l) => a + (l.takeaway ? TAKEAWAY_PRICE : l.price) * l.qty, 0)
  const count = lines.reduce((a, l) => a + l.qty, 0)
  useEffect(() => { onCount?.(count) }, [count, onCount])
  // Plat Premium du menu, mis en premier dans « Tous les plats » (téléphone).
  // Remplace l'affiche, qui montrait un prix écrit en dur (350 MRU).
  const premium = menu.find(d => d.on !== false && /premium/i.test(d.name)) || null
  const tableLabel = tables.find(t => t.code === table)?.label || table
  // Quantité totale d'un plat dans le panier (toutes ses lignes confondues).
  const dishQty = d => lines.filter(l => l.id === d.id).reduce((a, l) => a + l.qty, 0)
  // Dépendance stock (Eod, 25/11) : quand c'est OFF (défaut), les commandes
  // ne dépendent pas du stock — ni la rupture ni le plafond ne bloquent
  // l'ajout. Bouton pour l'activer / désactiver, mémorisé par appareil.
  const STOCK_KEY = 'dugout:stockdep'
  const [stockOn, setStockOn] = useState(() => {
    try {
      return localStorage.getItem(STOCK_KEY) === '1'
    } catch {
      return false
    }
  })
  const toggleStock = () => {
    const v = !stockOn
    setStockOn(v)
    try {
      localStorage.setItem(STOCK_KEY, v ? '1' : '0')
    } catch {}
    toast(v ? 'Dépendance du stock activée : rupture et plafond bloquent' : 'Dépendance du stock désactivée : on peut commander sans limite de stock')
  }
  // Plafond stock (Eod, 24/11, photo Coca-Cola) : « si le stock est 1, on
  // peut commander que 1, pas plus ». Ne s'applique que quand le stock est
  // compté en unités (« unité ») — un stock en cartons/sachets ne se
  // compare pas à des plats un par un. menu_stock_counts donne le stock
  // cuisine RESTANT, déjà déstocké des commandes lancées : on compare le
  // seul panier au restant (rajouter les commandes ouvertes de la table
  // comptait le stock deux fois et bloquait à tort). La rupture (stock 0)
  // est déjà bloquée plus bas via menu_stock_status (SQL 24).
  const stockCap = d => {
    const s = stockCount[d.id]
    if (!s || (s.unit && s.unit !== 'unité')) return null
    return Math.max(0, Math.floor(Number(s.qty) || 0))
  }
  const atCap = d => {
    const cap = stockCap(d)
    return cap !== null && dishQty(d) >= cap
  }

  const change = (d, delta) => {
    // Un plat en rupture ne peut pas être ajouté (on peut toujours en retirer)
    // — sauf si la dépendance du stock est désactivée (Eod, 25/11).
    if (delta > 0 && stockOn && rupture[d.id]) return
    // Plafond stock : à stock atteint, on ne peut plus ajouter ce produit
    // — sauf si la dépendance du stock est désactivée.
    if (delta > 0 && stockOn && atCap(d)) return toast('Stock atteint : ' + fmtStock(stockCap(d), stockCount[d.id]?.unit) + ' en cuisine pour ' + d.name, 'error')
    // Formule à choix : l'ajout passe par la fenêtre de choix (café, jus…).
    if (delta > 0 && formulaForDish(d.id)) { setFormulaDish(d); return }
    // « Sur place ou Emporté ? » (Eod, 04/12) : NSNS, expresso, café au
    // lait, zrig — la fenêtre demande le choix à chaque ajout (photo ou +).
    if (delta > 0 && TAKEAWAY_CHOICE_IDS.includes(d.id)) { setTakeawayDish(d); return }
    setCart(c => {
      const next = { ...c }
      if (delta < 0) {
        // Retire une unité de la DERNIÈRE ligne du plat (choix le plus récent).
        const keys = Object.keys(next).filter(k => next[k].id === d.id)
        if (!keys.length) return c
        const key = keys[keys.length - 1]
        const qty = next[key].qty + delta
        if (qty <= 0) delete next[key]
        else next[key].qty = qty
        return next
      }
      const key = lineKey(d.id, '', false)
      const cur = next[key]
      const qty = (cur?.qty || 0) + delta
      if (qty <= 0) delete next[key]
      else next[key] = { key, id: d.id, name: d.name, price: d.price, qty: Math.min(qty, 99), note: cur?.note || '', takeaway: false }
      return next
    })
  }

  // Choix « Sur place / Emporté » validé dans la fenêtre : ajoute une
  // unité du plat dans la ligne correspondante (Emporté = note « Emporté »,
  // 60 MRU au ticket ; Sur place = ligne normale à 50 MRU).
  const addTakeaway = (dish, takeaway) => {
    // Revérifié au moment du choix : rupture / plafond (stock ON) —
    // change() les a déjà testés avant d'ouvrir la fenêtre, mais le
    // panier a pu bouger entre-temps.
    if (stockOn && rupture[dish.id]) { setTakeawayDish(null); return }
    if (stockOn && atCap(dish)) {
      setTakeawayDish(null)
      return toast('Stock atteint : ' + fmtStock(stockCap(dish), stockCount[dish.id]?.unit) + ' en cuisine pour ' + dish.name, 'error')
    }
    const key = lineKey(dish.id, '', takeaway)
    setCart(c => {
      const cur = c[key]
      const qty = (cur?.qty || 0) + 1
      return { ...c, [key]: { key, id: dish.id, name: dish.name, price: dish.price, qty: Math.min(qty, 99), note: cur?.note || '', takeaway } }
    })
    setTakeawayDish(null)
  }

  // Une formule choisie devient une ligne (même choix deux fois = quantité 2).
  const addFormula = (dish, note) => {
    // Plafond stock aussi pour la formule (si la formule elle-même a un
    // article de stock) ; les choix café/jus en rupture sont déjà grisés
    // dans la fenêtre de choix — sauf si la dépendance du stock est désactivée.
    if (stockOn && rupture[dish.id]) { setFormulaDish(null); return }
    if (stockOn && atCap(dish)) {
      setFormulaDish(null)
      return toast('Stock atteint : ' + fmtStock(stockCap(dish), stockCount[dish.id]?.unit) + ' en cuisine pour ' + dish.name, 'error')
    }
    const key = lineKey(dish.id, note, false)
    setCart(c => {
      const cur = c[key]
      const qty = (cur?.qty || 0) + 1
      return { ...c, [key]: { key, id: dish.id, name: dish.name, price: dish.price, qty: Math.min(qty, 99), note, takeaway: false } }
    })
    setFormulaDish(null)
  }

  const setLineNote = (key, v) => setCart(c => ({ ...c, [key]: { ...c[key], note: v.slice(0, 140) } }))
  // Boutons − / + du panier : le + respecte la MÊME dépendance stock
  // que la grille (rupture + plafond, stock ON seulement) — avant, on
  // pouvait dépasser le stock depuis le récap alors que la grille
  // bloquait. Le − reste toujours libre.
  const changeLine = (l, delta) => {
    if (delta > 0 && stockOn) {
      const dish = menu.find(d => d.id === l.id)
      if (rupture[l.id]) return toast('Rupture : ' + rupture[l.id] + ' — ' + l.name + ' ne peut plus être ajouté', 'error')
      if (dish && atCap(dish)) return toast('Stock atteint : ' + fmtStock(stockCap(dish), stockCount[dish.id]?.unit) + ' en cuisine pour ' + dish.name, 'error')
    }
    setCart(c => {
      const cur = c[l.key]; if (!cur) return c
      const qty = cur.qty + delta
      if (qty <= 0) { const next = { ...c }; delete next[l.key]; return next }
      return { ...c, [l.key]: { ...cur, qty: Math.min(qty, 99) } }
    })
  }

  // Après un envoi pris en compte : panier vidé ET recherche du haut
  // (topQ, dans PosApp) effacée — sinon le menu restait filtré sur le
  // plat cherché pour la commande suivante.
  const resetAfterSend = () => {
    setCart({})
    setNote('')
    setTable(defaultTable)
    setById('')
    setQ('')
  }

  const send = async () => {
    if (!table) { toast('Choisissez une table', 'error'); return false }
    if (!lines.length) { toast('Ajoutez au moins un plat', 'error'); return false }
    setBusy(true)
    const r = await placeOrder(table, sendLines, note, byId || null)
    setBusy(false)
    // Hors-ligne (Eod, 04/12) : la commande gardée en file est prise en
    // compte — on vide le panier comme si elle était partie.
    const done = r?.ok || r?.queued
    if (done) {
      resetAfterSend()
      onDone?.()
    }
    return done
  }

  // « Payer » (serveuse) : on lance la commande puis on va sur la Liste
  // paiement, où chaque produit se paie un par un.
  const payNow = async () => {
    if (!table) return toast('Choisissez une table', 'error')
    if (!lines.length) return toast('Ajoutez au moins un plat', 'error')
    setBusy(true)
    const r = await placeOrder(table, sendLines, note, byId || null)
    setBusy(false)
    if (r?.ok) {
      resetAfterSend()
      onNavigate?.('paylist')
    } else if (r?.queued) {
      // Hors-ligne : la commande partira seule, et ne sera payable
      // qu'après la synchro — on vide le panier sans aller payer.
      resetAfterSend()
    }
  }

  // Carte d'un plat (Eod, 26/11) : la même dans la recherche (petite,
  // `large=false`) et dans la grande fenêtre de la rubrique (`large=true`).
  // Cartes RÉDUITES le 26/11 au soir (Eod : « diminue un peu les tailles »)
  // pour que le bouton « Lancer la commande » soit visible sans défiler :
  // photo h-32 (au lieu de h-44), texte 14 px, marges resserrées.
  // Tap photo = +1 (serveuse), − / +, rupture et plafond inchangés.
  const dishCard = (d, i, large) => {
    // Le panier est clé par « plat::note » (formules) : la quantité
    // d'un plat est la somme de ses lignes, pas cart[d.id].
    const qty = dishQty(d)
    const rupt = rupture[d.id]
    const capped = atCap(d)
    return (
      <article key={d.id} className="rw-dish card rise flex flex-col overflow-hidden" style={{ animationDelay: Math.min(i, 5) * 30 + 'ms', ...(stockOn && rupt ? { borderColor: '#ef4444' } : null) }}>
        <div
          className={'relative flex items-center justify-center ' + (large ? 'h-32' : 'h-28')}
          style={{ background: 'rgba(20,5,9,.4)', ...(isServeuse && (!stockOn || !rupt) ? { cursor: 'pointer' } : null) }}
          // Grille rapide serveuse : taper la photo ajoute +1
          // (un 2e tap = 2). Les boutons − / + en dessous gardent
          // leur comportement ; la rupture bloque l'ajout
          // (sauf si la dépendance du stock est désactivée).
          onClick={isServeuse && (!stockOn || !rupt) ? () => change(d, 1) : undefined}
        >
          {safeImg(d.img) ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={safeImg(d.img)} alt={d.name} loading="lazy" className="h-full w-full object-cover" />
          ) : (
            <span className="gt opacity-70" aria-hidden="true">
              <Icon name="plate" size={large ? 48 : 36} />
            </span>
          )}
          {/* Tuile serveuse (24/11, photo d'Eod) : le STOCK est le
              rond doré en haut à gauche ; la QUANTITÉ sélectionnée
              est en bas à droite, là où était le prix ; le prix
              est à côté du nom, sous la photo. (Vue admin/gérant :
              prix en bas à droite comme avant.) */}
          {isServeuse && stockCount[d.id] && (
            <span
              className="chip absolute left-2 top-2"
              style={{ background: '#d9a521', color: '#241207', fontSize: large ? '1rem' : '.85rem', fontWeight: 800 }}
              title={'Stock cuisine : ' + fmtStock(stockCount[d.id].qty, stockCount[d.id].unit)}
            >
              {fmtStock(stockCount[d.id].qty, stockCount[d.id].unit)}
            </span>
          )}
          {isServeuse && qty > 0 && (
            <span
              className="chip absolute bottom-2 right-2"
              style={{ background: 'rgba(11,77,51,.92)', color: '#fff', fontSize: large ? '1.05rem' : '.8rem' }}
            >
              {qty}
            </span>
          )}
          {!isServeuse && (
            <span
              className="chip absolute bottom-2 right-2"
              style={{ background: 'rgba(11,77,51,.92)', color: '#fff', fontSize: large ? '1.05rem' : '.8rem' }}
            >
              {M(d.price)}
            </span>
          )}
        </div>
        <div className="flex flex-1 flex-col gap-1 p-3">
          {isServeuse ? (
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
              <h3 className="font-bold leading-tight text-sm">{d.name}</h3>
              <span className="gt whitespace-nowrap font-bold text-sm">{M(d.price)}</span>
            </div>
          ) : (
            <h3 className="font-bold leading-tight text-sm">{d.name}</h3>
          )}
          {stockOn && rupt && (
            <span className="text-xs font-bold" style={{ color: '#f87171' }}>
              Rupture : {rupt}
            </span>
          )}
          {qty > 0 ? (
            <div className="mt-auto flex items-center justify-between gap-1 pt-1">
              <button className="btn qty" onClick={() => change(d, -1)} aria-label={'Retirer ' + d.name}>
                −
              </button>
              <b className="w-6 text-center">{qty}</b>
              <button className="btn qty gold" onClick={() => change(d, 1)} disabled={stockOn && (!!rupt || capped)} aria-label={'Ajouter ' + d.name}>
                +
              </button>
            </div>
          ) : stockOn && rupt ? (
            <button className="btn mt-auto w-full" disabled style={{ background: '#7f1d1d', color: '#fecaca', borderColor: '#ef4444' }}>
              Rupture
            </button>
          ) : (
            <button className="rw-dish-add btn gold mt-auto w-full" onClick={() => change(d, 1)} aria-label={'Ajouter ' + d.name}>
              <span className="rw-add-full">+ Ajouter</span><span className="rw-add-plus" aria-hidden="true">+</span>
            </button>
          )}
        </div>
      </article>
    )
  }

  return (
    <div className="pos-neworder space-y-4 pb-24 xl:pb-4">
      {/* Menu ⋮ (serveuse, téléphone) : les autres écrans restent accessibles
          — Commandes, Liste paiement, Historique — sans passer par la barre
          d'onglets. */}
      {isServeuse && (
        <div className="rw-serveuse-head flex items-center justify-between">
          <h2 className="serif text-xl font-bold">Nouvelle commande</h2>
          <div className="relative">
            <button type="button" className="btn" style={{ fontSize: '1.25rem', lineHeight: 1, padding: '.4rem .8rem' }} aria-label="Autres écrans" aria-expanded={menuOpen} onClick={() => setMenuOpen(o => !o)}>
              ⋮
            </button>
            {menuOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
                <div className="card absolute right-0 z-50 mt-1 w-56 p-1" role="menu">
                  {[
                    ['new', 'Nouvelle commande'],
                    ['orders', 'Commandes'],
                    ['paylist', 'Liste paiement'],
                    ['hist', 'Historique'],
                  ].map(([k, label]) => (
                    <button key={k} type="button" className="btn block w-full text-left" style={{ margin: 2 }} onClick={() => { setMenuOpen(false); onNavigate?.(k) }}>
                      {label}
                    </button>
                  ))}
                  {/* Plus de « Verrouiller » ici : on verrouille en tapant
                      sur le logo, en haut à gauche (Eod, 24/11). */}
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {/* Fenêtre de choix de la table (Eod, 26/11) : la liste complète des
          tables. Choisir une table la sélectionne
          et ferme la fenêtre. */}
      {tablePickerOpen && (
        <Dialog title="Choisir une table" onClose={() => setTablePickerOpen(false)} wide>
          <div className="flex flex-wrap gap-2">
            {tables.map(t => (
              <button key={t.code} type="button" className={'btn ' + (table === t.code ? 'on' : '')} onClick={() => { setTable(t.code); setTablePickerOpen(false) }}>
                {t.label || t.code}
              </button>
            ))}
            {!tables.length && <p className="mut text-sm">Aucune table : exécutez supabase/13_install_complet.sql.</p>}
          </div>
        </Dialog>
      )}

      {/* Une seule colonne (Eod, 05/12) : le menu prend TOUTE la largeur,
          et la « Commande en cours » passe EN DESSOUS des menus — avant,
          elle était à droite et le menu n'avait que la moitié de l'écran.
          min-w-0 : la colonne des plats peut se rétrécir au lieu de
          pousser le récap dehors (le défilement horizontal est bloqué :
          body overflow-x:clip). */}
      <div className="pos-order-grid grid gap-4">
        {/* Colonne Menus D'ABORD, puis le bouton Table en dessous
            (Eod, 26/11) — en entrant on voit le menu directement, sans
            défiler ; le bouton Table était au-dessus et poussait les
            Menus hors de l'écran. */}
        <div className="rw-order-left min-w-0 space-y-4">
          <section className="card rw-menu-section min-w-0 px-4 pb-4 pt-2">
            {/* Écritures au-dessus du menu rendues plus petites (Eod,
                20/12) : le menu est soulevé, on voit les noms des plats
                en bas sans défiler. */}
            <div className="rw-menu-head mb-1 flex flex-wrap items-center gap-2">
              <h2 className="serif flex-1 text-sm font-bold">1. Menu</h2>
              <button type="button" className="btn rw-phone-table" onClick={() => setTablePickerOpen(true)}>
                <Icon name="table" size={18} /> {table ? tableLabel : 'Choisir une table'}
              </button>
            <button type="button" className={'btn sm ' + (stockOn ? 'on' : '')} onClick={toggleStock} title="Activer / désactiver la dépendance du stock : quand c'est OFF, la rupture et le plafond ne bloquent plus les commandes">
              Stock : {stockOn ? 'ON' : 'OFF'}
            </button>
          </div>
          {!q.trim() && cat === '' ? (
            // Rubriques (Eod, 26/11) : une image par catégorie. On clique sur
            // l'image, on voit tous les plats de la rubrique, on choisit,
            // puis on revient ici pour une autre rubrique avant de lancer.
            <div className="rw-menu-intro">
              <span className="chip rw-intro-chip" style={{fontSize:'.62rem',padding:'.1rem .5rem'}}>♛ NOTRE MENU</span><h3 className="serif mb-0 mt-0.5 text-base font-bold" style={{color:'#0b4d33'}}>Choisissez une rubrique</h3><p className="mut mb-1.5 text-xs">Sélectionnez une catégorie pour découvrir nos plats et boissons.</p>
              <div className="rw-rubriques">
                {catCards.map(c => (
                  <button
                    key={c.slug}
                    type="button"
                    className="card rise rw-rubrique"
                    onClick={() => setCat(c.slug)}
                  >
                    <div className="relative">
                      {c.img ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={safeImg(c.img)} alt={c.label} loading="lazy" className="h-full w-full object-cover" />
                      ) : (
                        <span className="gt opacity-70" aria-hidden="true">
                          <Icon name="plate" size={36} />
                        </span>
                      )}
                      {c.inCart > 0 && (
                        <span
                          className="chip absolute right-2 top-2"
                          style={{ background: '#d9a521', color: '#241207', fontSize: '1rem', fontWeight: 800, minWidth: '1.9rem', textAlign: 'center' }}
                        >
                          {c.inCart}
                        </span>
                      )}
                    </div>
                    <div className="rw-rub-label"><span>{c.label}</span><small>{c.count} plat{c.count > 1 ? 's' : ''} ›</small></div>
                  </button>
                ))}
              </div>
              {/* Téléphone : tous les plats sous les rubriques, on commande
                  sans ouvrir de fenêtre (masqué dès 768 px). */}
              <div className="rw-phone-all">
                <h3 className="serif text-base font-bold">Tous les plats</h3>
                <div className="grid grid-cols-2 gap-3">
                  {[...(premium ? [premium] : []), ...dishes.filter(d => d !== premium)].map((d, i) => dishCard(d, i, false))}
                </div>
              </div>
            </div>
          ) : q.trim() ? (
            // Recherche : résultats en ligne, petites cartes.
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
              {dishes.map((d, i) => dishCard(d, i, false))}
              {!dishes.length && <p className="mut text-sm">Aucun plat.</p>}
            </div>
          ) : null}
        </section>
        {/* Grande fenêtre de la rubrique (Eod, 26/11) : comme la fenêtre
            « Pause café », mais en grand — les plats de la rubrique au
            milieu de l'écran, cartes en grand format. Même chose pour
            Café, Thé, Boissons, Jus, Manger et Chicha. Retour (←) revient
            aux rubriques. */}
        {!q.trim() && cat !== '' && (
          <Dialog title={cats.find(c => c.slug === cat)?.label || cat} onClose={() => setCat('')} wide>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {dishes.map((d, i) => dishCard(d, i, true))}
            </div>
            {!dishes.length && <p className="mut text-sm">Aucun plat.</p>}
            {/* Bouton « Lancer la commande » dans la fenêtre (Eod, 26/11) :
                plus besoin de quitter la rubrique pour revenir lancer la
                commande — on lance directement ici, la fenêtre se ferme.
                BOUTON COLLÉ EN BAS (26/11 soir, Eod : le bouton doit être
                visible dès qu'on tape un produit, sans défiler — des
                employées qui n'ont pas fait l'école) : `sticky bottom-0`
                avec le fond de la carte, il reste affiché même si la liste
                des plats défile derrière. */}
            {lines.length > 0 && (
              <>
                {/* Espace en bas (rubriques de 7 plats et plus) : sans lui,
                    la dernière rangée reste cachée DERIÈRE le bouton collé
                    même en défilant jusqu'en bas. 90 px = hauteur du bouton
                    collé + marge, pour que la dernière rangée puisse monter
                    entièrement au-dessus de lui. */}
                {dishes.length > 6 && <div aria-hidden="true" style={{ height: 90 }} />}
                <div
                  className="rw-sticky-send sticky bottom-0 z-10"
                  style={{ margin: '1rem -1rem -1rem', padding: '.75rem 1rem 1rem' }}
                >
                  <button
                    className="btn gold w-full"
                    style={{ fontSize: '1.15rem', padding: '.85rem 1rem' }}
                    onClick={async () => { const ok = await send(); if (ok) setCat('') }}
                    disabled={busy || !table}
                  >
                    {busy ? 'Envoi…' : (isServeuse ? 'Lancer la commande' : 'Envoyer la commande') + ' · ' + M(total)}
                  </button>
                </div>
              </>
            )}
          </Dialog>
        )}

        {/* Bouton Table en bas des Menus (Eod, 26/11) : en entrant on voit
            le menu directement, sans défiler ; le bouton était au-dessus
            et poussait les Menus hors de l'écran. */}
        <section className="card rw-table-section p-4">
          <h2 className="serif mb-2 text-xl font-bold">2. Table</h2>
          <button type="button" className="btn gold w-full" style={{ fontSize: '1.05rem', padding: '.7rem 1rem' }} onClick={() => setTablePickerOpen(true)}>
            {table ? tableLabel || 'Table : ' + table : 'Choisir une table'}
          </button>
          {!tables.length && <p className="mut mt-2 text-sm">Aucune table : exécutez supabase/13_install_complet.sql.</p>}
        </section>
      </div>

      <section id="rw-cart" className="pos-recap card rw-cart min-w-0">
          <h2 className="serif mb-1 text-2xl font-bold">Ma commande</h2>
          <p className="mut mb-3 text-xs">{table ? tableLabel || table : 'Aucune table choisie'}</p>
          {lines.length === 0 ? (
            <p className="mut text-sm">
              Aucun article sélectionné.
              <br />
              Ajoutez des plats pour commencer.
            </p>
          ) : (
            <>
              <div className="rw-cart-lines">
                {lines.map(l => {
                  const dish = menu.find(d => d.id === l.id)
                  const unit = l.takeaway ? TAKEAWAY_PRICE : l.price
                  return (
                  <div key={l.key} className="rw-cart-line">
                    {safeImg(dish?.img) ? <img src={safeImg(dish.img)} alt={l.name} /> : <span className="gt" aria-hidden="true"><Icon name="plate" size={40} /></span>}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-bold">{l.name}{l.takeaway && <span className="ml-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800">Emporté</span>}</div>
                      <div className="mut text-xs">{M(unit)}</div>
                      <input className="inp mt-1" style={{minHeight:34,padding:'.3rem .6rem',fontSize:'.8rem'}} placeholder="Note…" maxLength={140} value={l.note} onChange={e => setLineNote(l.key, e.target.value)} />
                    </div>
                    <div className="text-right">
                      <div className="rw-qty">
                        <button type="button" onClick={() => changeLine(l, -1)} aria-label={'Retirer ' + l.name}>−</button>
                        <b>{l.qty}</b>
                        <button type="button" className="plus" onClick={() => changeLine(l, 1)} disabled={stockOn && (!!rupture[l.id] || (dish ? atCap(dish) : false))} aria-label={'Ajouter ' + l.name}>+</button>
                      </div>
                      <div className="mt-1 text-sm font-bold">{M(unit * l.qty)}</div>
                    </div>
                  </div>
                  )
                })}
              </div>
              <input className="inp mt-3" placeholder="Note pour toute la commande (facultatif)" maxLength={200} value={note} onChange={e => setNote(e.target.value)} />
              <div className="mt-3 flex justify-between text-sm"><span className="mut">Sous-total</span><span>{M(total)}</span></div>
              <div className="bd mt-2 flex justify-between border-t pt-2 text-lg font-bold">
                <span>Total</span>
                <span className="gt">{M(total)}</span>
              </div>
              <button className="btn rw-confirm mt-3" onClick={send} disabled={busy || !lines.length || !table}>
                {busy ? 'Envoi…' : isServeuse ? 'Confirmer la commande' : 'Envoyer la commande'}
              </button>
              {isServeuse && (
                <button className="btn grn mt-2 w-full" onClick={payNow} disabled={busy || !lines.length || !table}>
                  {busy ? 'Envoi…' : 'Payer'}
                </button>
              )}
            </>
          )}
        </section>
      </div>

      {/* Serveuse EN BAS (Eod, 28/11) : la ligne était en haut et poussait
          les Menus hors de l'écran — les rubriques doivent apparaître en
          entier sans défiler. */}
      {canPickServeuse && (
        <section className="card flex flex-wrap items-center gap-2 px-4 py-3">
          <span className="serif text-base font-bold">Serveuse :</span>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={'btn sm ' + (byId === '' ? 'on' : '')} onClick={() => pickServeuse('')}>
              Moi ({staff?.full_name || 'moi'})
            </button>
            {pickServeuses.map(s => (
              <button key={s.id} type="button" className={'btn sm ' + (byId === s.id ? 'on' : '')} onClick={() => pickServeuse(s.id)}>
                {s.full_name}
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Barre d'envoi : petit écran uniquement — sur grand écran le bouton est dans le récap à droite. */}
      <div className="pos-sendbar bar fixed inset-x-0 bottom-0 z-30 p-3 xl:hidden" style={{ paddingBottom: 'calc(.75rem + env(safe-area-inset-bottom))' }}>
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <div>
            <div className="mut text-xs">{table ? tableLabel : 'Aucune table choisie'}</div>
            <b className="gt text-lg">
              {count} article{count > 1 ? 's' : ''} · {M(total)}
            </b>
          </div>
          {isServeuse ? (
            <div className="flex gap-2">
              <button className="btn gold" onClick={send} disabled={busy || !lines.length || !table}>
                {busy ? 'Envoi…' : <>Lancer<span className="rw-send-long"> la commande</span></>}
              </button>
              <button className="btn grn" onClick={payNow} disabled={busy || !lines.length || !table}>
                {busy ? 'Envoi…' : 'Payer'}
              </button>
            </div>
          ) : (
            <button className="btn gold" onClick={send} disabled={busy || !lines.length || !table}>
              {busy ? 'Envoi…' : <>Envoyer<span className="rw-send-long"> la commande</span></>}
            </button>
          )}
        </div>
      </div>

      {/* Fenêtre de choix d'une formule (Pause café : café puis jus) — sans
          elle, taper la tuile ne faisait rien de visible. Un tap sur un
          carré photo = choix validé, on passe au groupe suivant ; au
          dernier, la ligne part avec la note « Café : … · Jus : … ». */}
      {formulaDish && (
        <FormulaChoiceDialog
          dish={formulaDish}
          groups={formulaForDish(formulaDish.id)?.groups || []}
          menu={menu}
          stockOn={stockOn}
          onPick={note => addFormula(formulaDish, note)}
          onClose={() => setFormulaDish(null)}
        />
      )}

      {/* « Sur place ou Emporté ? » (Eod, 04/12) : NSNS, expresso, café au
          lait, zrig — la fenêtre demande le choix à chaque ajout. Emporté =
          60 MRU au ticket, Sur place = prix du menu (50 MRU). */}
      {takeawayDish && (
        <Dialog title={takeawayDish.name} onClose={() => setTakeawayDish(null)}>
          <p className="mut mb-3 text-sm">Sur place ou à emporter ?</p>
          <div className="flex flex-col gap-2">
            <button type="button" className="btn gold w-full py-3 text-base font-bold" onClick={() => addTakeaway(takeawayDish, false)}>
              Sur place · {M(takeawayDish.price)}
            </button>
            <button type="button" className="btn w-full py-3 text-base font-bold" onClick={() => addTakeaway(takeawayDish, true)}>
              Emporté · {M(TAKEAWAY_PRICE)}
            </button>
          </div>
        </Dialog>
      )}
    </div>
  )
}
