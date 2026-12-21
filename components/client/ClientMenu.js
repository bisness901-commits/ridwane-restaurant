'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Icon from '@/components/Icon'
import ThemeToggle from '@/components/ThemeToggle'
import { BRAND, CATEGORIES, CLIENT_ORDERING, M, ST_LABEL } from '@/lib/config'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import { enqueue, startAutoSync, newClientRef } from '@/lib/offline/outbox'

const safeImg = u => (typeof u === 'string' && /^(https?:\/\/|data:image\/|\/produits\/|\/brand\/)/i.test(u) ? u : '')
const TABLE_KEY = 'cc_table'
// Mêmes plafonds que le schéma serveur (/api/orders) : 20 par ligne,
// 30 lignes, note de 140 caractères — le panier ne promet rien que le
// serveur refuserait en 400.
const MAX_QTY = 20
const MAX_LINES = 30
const MAX_NOTE = 140
const VALID_TABLE = /^(T(0[1-9]|1[0-9]|20)|EMP)$/

/** fetch avec délai maximal : un réseau qui pend ne bloque plus l'envoi
 *  (la commande part alors en file hors-ligne au lieu d'attendre). */
function fetchTimeout(url, options = {}, ms = 15_000) {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
    return fetch(url, { ...options, signal: AbortSignal.timeout(ms) })
  }
  const ctrl = new AbortController()
  const id = setTimeout(() => ctrl.abort(), ms)
  return fetch(url, { ...options, signal: ctrl.signal }).finally(() => clearTimeout(id))
}

function normalizeOrder(x, label) {
  if (!x) return null
  return {
    id: x.id,
    status: ST_LABEL[x.status] || 'Attente',
    subtotal: Number(x.subtotal || 0),
    opened_at: x.opened_at,
    paid: Number(x.paid || 0),
    table: label || '',
    items: (x.items || []).map(i => ({
      id: i.id,
      menu_item_id: i.menu_item_id,
      name: i.name,
      price: Number(i.price),
      qty: i.qty,
      note: i.note || ''
    }))
  }
}

export default function ClientMenu({ t = '', k = '', s: sessionToken = '' }) {
  const sb = supabaseBrowser()
  const [menu, setMenu] = useState([])
  const [cats, setCats] = useState([])
  const [tables, setTables] = useState([])
  const [code, setCode] = useState('')        // table choisie (ex. 'T07')
  const [qrCode, setQrCode] = useState('')    // table imposée par le QR (si scan)
  const [order, setOrder] = useState(null)
  const [cart, setCart] = useState([])
  const [cat, setCat] = useState('Tous')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [picker, setPicker] = useState(false)
  const [noteDish, setNoteDish] = useState(null)
  const [tablesError, setTablesError] = useState('')

  // Signale au surveilleur de version qu'une commande est en cours :
  // il attendra que le panier soit vide avant de recharger la page.
  useEffect(() => {
    window.__dugoutDraft = cart.length > 0
    return () => {
      window.__dugoutDraft = false
    }
  }, [cart])
  const [noteText, setNoteText] = useState('')
  const [clientName, setClientName] = useState('')
  const [confirmation, setConfirmation] = useState(null)
  const [cartOpen, setCartOpen] = useState(false)
  const [q, setQ] = useState('') // téléphone : panneau commande en feuille du bas

  const tableLabel = useMemo(() => {
    const found = tables.find(x => x.code === code)
    if (found) return found.label
    if (code === 'EMP') return 'À emporter'
    return code || '—'
  }, [tables, code])

  /* ---------------- menu + liste des tables ---------------- */
  useEffect(() => {
    if (!sb) return
    let alive = true
    ;(async () => {
      const [m, tb, cr] = await Promise.all([
        sb.from('menu_items').select('id,name,description,price,category_slug,image_url,sort_order,is_available').eq('is_available', true).order('sort_order'),
        sb.from('v_tables_public').select('code,label').order('code'),
        sb.from('categories').select('slug,label,icon_url,sort_order'),
      ])
      if (!alive) return
      if (m.error) toast('Menu indisponible : ' + m.error.message, 'error')
      else setMenu(m.data || [])
      if (tb.error) setTablesError('Tables indisponibles : ' + tb.error.message)
      else if (tb.data) { setTables(tb.data); setTablesError('') }
      if (cr.data) setCats(cr.data)
      setLoading(false)
    })()
    return () => {
      alive = false
    }
  }, [sb])

  /* ---------------- table de départ ----------------
     QR scanné  -> la table du QR (on est assis devant)
     sinon      -> la dernière table utilisée sur ce téléphone
     sinon      -> on demande de choisir                                   */
  useEffect(() => {
    if (!sb) return
    let alive = true
    ;(async () => {
      let start = ''
      try {
        start = localStorage.getItem(TABLE_KEY) || ''
      } catch {}

      const forgetTable = () => { try { localStorage.removeItem(TABLE_KEY) } catch {} }
      if (k) {
        const { data: info } = await sb.rpc('client_table_info', { p_token: k })
        if (!alive) return
        if (info?.code && VALID_TABLE.test(info.code)) {
          setQrCode(info.code)
          start = info.code
        } else {
          // QR invalide/expiré : on efface l'ancienne table mémorisée,
          // sinon la commande partirait sur la table d'un autre client.
          forgetTable()
          start = ''
          toast('QR invalide : choisissez votre table', 'error')
        }
      } else if (sessionToken) {
        // QR de session signé : le serveur seul sait quelle table il désigne
        try {
          const r = await fetchTimeout('/api/table/session?s=' + encodeURIComponent(sessionToken), {}, 8_000)
          const d = await r.json()
          if (!alive) return
          if (d?.ok && d.table && VALID_TABLE.test(d.table)) start = d.table
          else {
            forgetTable()
            start = ''
            toast(d?.message || 'QR expiré : choisissez votre table', 'error')
          }
        } catch {
          /* hors ligne : on retombe sur le choix manuel */
        }
      } else if (t) {
        if (VALID_TABLE.test(t)) {
          start = t
          setQrCode(t)
        } else {
          forgetTable()
          start = ''
          toast('Table invalide : choisissez votre table', 'error')
        }
      }
      if (start && !VALID_TABLE.test(start)) { forgetTable(); start = '' }

      setCode(start)
    })()
    return () => {
      alive = false
    }
    // `sessionToken` est une prop constante pour la durée de vie de la page :
    // inutile de relancer l'effet si elle change (elle ne change pas).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sb, k, t])

  /* ---------------- commande en cours de la table ---------------- */
  // Garde d'ordre : chaque chargement prend un numéro ; seule la réponse
  // du DERNIER chargement demandé peut s'afficher. Sans ça, changer de
  // table vite fait revenir la commande de l'ancienne table (réponse
  // lente) par-dessus celle de la nouvelle.
  const loadSeq = useRef(0)
  const loadOrder = useCallback(async () => {
    if (!sb) return
    const seq = ++loadSeq.current
    // À emporter (EMP) est partagé par tous les clients : la commande
    // ouverte dessus est celle d'un autre client, on ne l'affiche jamais.
    if (!code || code === 'EMP') {
      setOrder(null)
      return
    }
    const useToken = Boolean(k) && code === qrCode
    const { data } = useToken
      ? await sb.rpc('client_open_order', { p_token: k })
      : await sb.rpc('client_open_order_by_table', { p_code: code })
    if (seq !== loadSeq.current) return // table changée entre-temps : réponse périmée
    setOrder(normalizeOrder(data, tableLabel))
  }, [sb, code, k, qrCode, tableLabel])

  useEffect(() => {
    loadOrder()
  }, [loadOrder])

  useEffect(() => {
    if (!code) return
    const id = setInterval(loadOrder, 15000)
    return () => clearInterval(id)
  }, [code, loadOrder])

  useEffect(() => {
    if (!tables.length || !code || code === 'EMP') return
    if (!tables.some(x => x.code === code)) {
      try { localStorage.removeItem(TABLE_KEY) } catch {}
      setCode('')
      setQrCode('')
      setConfirmation(null)
      setOrder(null)
      toast('Cette table n’existe plus : choisissez votre table', 'error')
    }
  }, [tables, code])

  const chooseTable = c => {
    if (c !== code) {
      // Changement de table : l'ancienne confirmation/commande ne doit
      // pas rester affichée comme si elle concernait la nouvelle table,
      // et toute réponse loadOrder encore en vol pour l'ancienne table
      // est invalidée tout de suite (garde d'ordre).
      loadSeq.current++
      setConfirmation(null)
      setOrder(null)
    }
    setCode(c)
    setPicker(false)
    try {
      localStorage.setItem(TABLE_KEY, c)
    } catch {}
  }

  /* ---------------- panier ---------------- */
  const addToCart = (dish, note = '') => {
    const cleanNote = String(note || '').trim().slice(0, MAX_NOTE)
    const key = dish.id + '|' + cleanNote
    const found = cart.find(i => i.key === key)
    if (found && found.qty >= MAX_QTY) return toast('Maximum ' + MAX_QTY + ' par plat', 'error')
    if (!found && cart.length >= MAX_LINES) return toast('Panier plein : ' + MAX_LINES + ' lignes maximum', 'error')
    setCart(prev => {
      const f = prev.find(i => i.key === key)
      if (f) return prev.map(i => (i.key === key ? { ...i, qty: Math.min(i.qty + 1, MAX_QTY) } : i))
      if (prev.length >= MAX_LINES) return prev
      return [...prev, { key, id: dish.id, name: dish.name, price: Number(dish.price), qty: 1, note: cleanNote }]
    })
    toast('Ajouté : ' + dish.name)
  }

  const changeQty = (key, delta) =>
    setCart(prev =>
      prev.map(i => (i.key === key ? { ...i, qty: Math.min(MAX_QTY, i.qty + delta) } : i)).filter(i => i.qty > 0)
    )

  // Quantité d'un plat dans le panier (toutes notes confondues) — pour
  // l'ajout rapide comme sur le POS : taper la photo = +1, badge sur la
  // photo, − / + sur la carte (Eod, 26/11).
  const dishQty = m => cart.filter(i => i.id === m.id).reduce((a, i) => a + i.qty, 0)
  const changeDishQty = (m, delta) => {
    if (delta > 0) return addToCart(m)
    const plain = cart.find(i => i.id === m.id && !i.note)
    if (plain) return changeQty(plain.key, -1)
    const any = cart.find(i => i.id === m.id)
    if (any) return changeQty(any.key, -1)
  }

  const cartTotal = cart.reduce((a, i) => a + i.price * i.qty, 0)
  const cartCount = cart.reduce((a, i) => a + i.qty, 0)

  /* Envoi d'une entrée de la file (utilisé aussi par la synchro automatique). */
  const postOrder = useCallback(
    row =>
      fetchTimeout('/api/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(row.qr_token ? { qr_token: row.qr_token } : row.channel === 'online' ? {} : { table: row.table }),
          // Circuit en ligne (Pilier 4) : ces champs sont repris tels quels par la file hors-ligne.
          ...(row.channel === 'online'
            ? {
                channel: 'online',
                type: row.type,
                ...(row.type === 'livraison'
                  ? { quarter: row.quarter, address: row.address, phone: row.phone }
                  : row.phone
                    ? { phone: row.phone }
                    : {})
              }
            : {}),
          items: row.items,
          note: row.note || null,
          client_ref: row.client_ref
        })
      }),
    []
  )

  /* Retour du réseau : on vide la file d'attente. */
  useEffect(() => {
    if (!sb) return
    return startAutoSync(postOrder, r => {
      if (r.sent) {
        toast(r.sent + ' commande(s) gardée(s) envoyée(s)')
        loadOrder()
      }
      if (r.rejected) toast(r.rejected + ' commande(s) gardée(s) refusée(s) par le restaurant : rien n’a été envoyé, recomposez-la.', 'error')
      if (r.expired) toast(r.expired + ' commande(s) gardée(s) expirée(s) (plus de 24 h) : rien n’a été envoyé.', 'error')
    })
  }, [sb, postOrder, loadOrder])

  const send = async () => {
    if (!cart.length) return toast('Choisissez au moins un plat')
    if (!code) {
      setPicker(true)
      return toast('Choisissez votre table ou À emporter')
    }
    if (!clientName.trim()) return toast('Indiquez votre nom', 'error')
    setBusy(true)
    // Total de CET envoi, calculé côté client depuis le panier, figé
    // avant de le vider : la confirmation ne doit pas afficher le total
    // de la commande fusionnée renvoyé par le serveur (qui inclut les
    // plats déjà en cours sur la table, voire d'un autre client en EMP).
    const sentTotal = cartTotal
    const items = cart.map(i => ({ menu_item_id: i.id, qty: i.qty, note: i.note || null }))
    const useToken = Boolean(k) && code === qrCode
    const entry = {
      client_ref: newClientRef(),
      ...(useToken ? { qr_token: k } : { table: code }),
      items,
      note: 'Client QR : ' + clientName.trim()
    }
    // Erreur transitoire (réseau coupé, timeout, 408/429/5xx) : la
    // commande part en file (même client_ref : si le serveur l'avait en
    // fait reçue, le renvoi est dédupliqué, pas de doublon). Refus
    // définitif (400/403/422…) : message clair, panier gardé pour corriger.
    const queueAndTell = async () => {
      try {
        await enqueue(entry)
      } catch {
        setBusy(false)
        return toast('Envoi impossible et file indisponible sur ce téléphone : réessayez, votre panier est gardé.', 'error')
      }
      setBusy(false)
      setCart([])
      setCartOpen(false)
      toast('Réseau instable : commande gardée sur ce téléphone, elle partira automatiquement.')
    }
    try {
      const res = await postOrder(entry)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        if (res.status === 408 || res.status === 429 || res.status >= 500) return queueAndTell()
        setBusy(false)
        return toast('Refusé : ' + (data.message || 'commande refusée'), 'error')
      }
      setBusy(false)
      setCart([])
      setCartOpen(false)
      setConfirmation({ total: sentTotal, table: tableLabel })
      await loadOrder()
      toast('Commande validée')
    } catch {
      return queueAndTell()
    }
  }

  const grandTotal = cartTotal
  // Hero = le plat « Premium » réel du menu (nom, photo, prix, rubrique).
  const premium = menu.find(m => /premium/i.test(m.name)) || null

  const dishes = useMemo(() => menu.filter(m => (cat === 'Tous' || m.category_slug === cat) && (!q.trim() || m.name.toLowerCase().includes(q.trim().toLowerCase()))), [menu, cat, q])

  // Rubriques du menu : seulement celles qui ont au moins un plat —
  // sinon cliquer dessus donne un menu vide (Eod, 26/11 : « quand on
  // clique sur Café on voit les cafés, sur Boissons les jus et l'eau… »).
  // Ordre = tri de la table categories, puis l'ordre de CATEGORIES.
  const navCats = useMemo(() => {
    const slugs = [...new Set(menu.map(m => m.category_slug))]
    const labelOf = slug =>
      cats.find(c => c.slug === slug)?.label ||
      CATEGORIES.find(c => c.slug === slug)?.label ||
      slug
    const rank = slug => {
      const fromDb = cats.find(c => c.slug === slug)
      if (fromDb?.sort_order != null) return Number(fromDb.sort_order)
      const i = CATEGORIES.findIndex(c => c.slug === slug)
      return i >= 0 ? 100 + i : 999
    }
    slugs.sort((a, b) => rank(a) - rank(b))
    return slugs.map(slug => ({ id: slug, label: labelOf(slug) }))
  }, [menu, cats])

  // Cartes des rubriques (Eod, 26/11) : une image par catégorie — on clique
  // sur l'image, on voit tous les plats de la rubrique, on choisit, puis on
  // revient aux rubriques pour en choisir une autre avant de lancer la
  // commande. Image = photo du premier plat de la rubrique (icône si aucun
  // plat n'a de photo, ex. Chicha). inCart = quantité déjà choisie dans
  // cette rubrique (visible quand on revient aux rubriques).
  const catCards = useMemo(() => navCats.map(c => {
    const first = menu.find(m => m.category_slug === c.id && safeImg(m.image_url))
    const count = menu.filter(m => m.category_slug === c.id).length
    const inCart = cart
      .filter(i => menu.find(m => m.id === i.id)?.category_slug === c.id)
      .reduce((a, i) => a + i.qty, 0)
    return { ...c, img: first?.image_url || null, count, inCart }
  }), [navCats, menu, cart])

  return (
    <div className="rw-client min-h-dvh">
      <header className="bar sticky top-0 z-20" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          {/* Logo bouton (Eod, 20/12) : ici aussi, le logo ramène au
              choix du côté administrateur / serveur. */}
          <a href="/login" className="rw-client-logo flex items-center gap-3" aria-label="Logo Ridwane — choix administrateur / serveur" title="Choix administrateur / serveur">
            <span
              className="gt flex h-11 w-11 items-center justify-center rounded-xl"
              style={{ border: '1px solid var(--gold)', background: 'rgba(217,180,63,.08)' }}
            >
              <img src="/brand/logo.webp" alt="Logo Ridwane Restaurant" width={44} height={44} className="h-11 w-11 rounded-xl object-contain" />
            </span>
            <div>
              <div className="serif text-xl font-bold leading-tight">
                {BRAND.n} <span className="gt text-lg">{BRAND.ar}</span>
              </div>
              <div className="mut text-xs">{BRAND.tag}</div>
            </div>
          </a>
          <div className="rw-client-topactions flex flex-wrap items-center gap-2">
            <ThemeToggle />
            <button className="btn on" onClick={() => setPicker(true)} title="Changer de table">
              <Icon name="table" size={14} /> {tableLabel} ▾
            </button>
          </div>
        </div>
      </header>

      <main className="relative z-10 mx-auto max-w-7xl p-3 pb-32 sm:p-5 lg:pb-5">
        <span id="menu" />

        {!code && (
          <div className="card gb mb-4 flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
            <span>
              <b className="gt">Commande à table</b> — indiquez votre numéro de table pour commander.
            </span>
            <button className="btn gold" onClick={() => setPicker(true)}>
              Choisir ma table
            </button>
          </div>
        )}

        {!CLIENT_ORDERING && (
          <p className="card mb-4 p-3 text-center text-sm">
            Les commandes se prennent auprès de notre équipe : montrez-nous votre choix.
          </p>
        )}
        <div className={'grid gap-4 ' + (CLIENT_ORDERING ? 'lg:grid-cols-3' : '')}>
          <div className="lg:col-span-2">
            {loading ? (
              <p className="mut">Chargement du menu…</p>
            ) : cat === 'Tous' && !q.trim() ? (
              // Vue rubriques (Eod, 26/11) : une image par catégorie. On clique
              // sur l'image, on voit tous les plats de la rubrique, on choisit,
              // puis on revient ici pour une autre rubrique avant de lancer.
              <div>
                <label className="rw-phone-search"><span aria-hidden="true">⌕</span><input type="search" enterKeyHint="search" autoComplete="off" value={q} onChange={e => setQ(e.target.value)} placeholder="Rechercher un plat, une boisson…" aria-label="Rechercher un plat, une boisson" /></label>
                {premium && (
                <button type="button" className="rw-phone-hero" onClick={() => setCat(premium.category_slug || navCats[0]?.id || 'Tous')}>
                  <img src={safeImg(premium.image_url) || '/produits/menu-premium.webp'} alt={premium.name} width={720} height={900} fetchPriority="high" decoding="async" />
                  <span className="rw-phone-hero-txt"><small>Saveurs • Qualité • Accueil</small><b>{premium.name}</b><span>{premium.description ? premium.description + ' · ' : ''}{M(premium.price)}</span></span>
                </button>
                )}
                <h3 className="serif mb-3 text-lg font-bold">Choisissez une rubrique</h3>
                <div className="rw-cat-row grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-3">
                  {catCards.map(c => (
                    <button
                      key={c.id}
                      type="button"
                      className="rw-cat-round card rise flex flex-col overflow-hidden text-left"
                      onClick={() => setCat(c.id)}
                    >
                      <div className="relative flex h-32 items-center justify-center text-4xl sm:h-44" style={{ background: 'rgba(20,5,9,.4)' }}>
                        {c.img ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={safeImg(c.img)} alt={c.label} loading="lazy" className="h-full w-full object-cover" />
                        ) : (
                          <span className="gt opacity-70" aria-hidden="true">
                            <Icon name="plate" size={40} />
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
                      <div className="rw-cat-label flex flex-1 items-baseline justify-between gap-2 p-3">
                        <span className="serif font-bold leading-tight">{c.label}</span>
                        <span className="mut whitespace-nowrap text-xs">{c.count} plat{c.count > 1 ? 's' : ''}</span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div>
                <label className="rw-phone-search"><span aria-hidden="true">⌕</span><input type="search" enterKeyHint="search" autoComplete="off" value={q} onChange={e => setQ(e.target.value)} placeholder="Rechercher un plat, une boisson…" aria-label="Rechercher un plat, une boisson" /></label>
                <div className="mb-3 flex items-center gap-3">
                  <button type="button" className="btn sm" onClick={() => { setCat('Tous'); setQ('') }}>
                    ← Rubriques
                  </button>
                  <h3 className="serif text-lg font-bold">{navCats.find(c => c.id === cat)?.label || cat}</h3>
                </div>
                <div className="rw-dish-grid grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-3">
                {dishes.map((m, i) => {
                  const qty = dishQty(m)
                  return (
                  <article key={m.id} className="rw-dish card rise flex flex-col overflow-hidden" style={{ animationDelay: Math.min(i, 5) * 30 + 'ms' }}>
                    <div
                      className="rw-dish-photo relative flex h-32 items-center justify-center text-4xl sm:h-44"
                      style={{ background: 'rgba(20,5,9,.4)', ...(CLIENT_ORDERING ? { cursor: 'pointer' } : null) }}
                      // Comme sur le POS : taper la photo ajoute +1 (2e tap = 2).
                      onClick={CLIENT_ORDERING ? () => addToCart(m) : undefined}
                    >
                      {safeImg(m.image_url) ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={safeImg(m.image_url)}
                          alt={m.name}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <span className="gt opacity-70" aria-hidden="true">
                          <Icon name="plate" size={40} />
                        </span>
                      )}
                      {CLIENT_ORDERING && qty > 0 && (
                        <span
                          className="chip absolute right-2 top-2"
                          style={{ background: '#d9a521', color: '#241207', fontSize: '1rem', fontWeight: 800, minWidth: '1.9rem', textAlign: 'center' }}
                        >
                          {qty}
                        </span>
                      )}
                      <span
                        className="chip absolute bottom-2 right-2"
                        style={{ background: 'rgba(36,11,17,.88)', fontSize: '.8rem' }}
                      >
                        {M(m.price)}
                      </span>
                    </div>
                    <div className="rw-dish-body flex flex-1 flex-col gap-1 p-3">
                      <h3 className="serif text-[.95rem] font-bold leading-tight sm:text-base">{m.name}</h3>
                      {m.description && <p className="mut line-clamp-2 text-xs leading-snug">{m.description}</p>}
                      {CLIENT_ORDERING && (
                        <div className="rw-dish-actions bd mt-auto flex items-center justify-between gap-2 border-t pt-3">
                          <button
                            className="rw-dish-note mut text-xs font-bold underline"
                            onClick={() => {
                              setNoteDish(m)
                              setNoteText('')
                            }}
                          >
                            Note &amp; Options
                          </button>
                          {qty > 0 ? (
                            <span className="rw-dish-qty flex items-center gap-1">
                              <button className="btn qty" onClick={() => changeDishQty(m, -1)} aria-label={'Retirer ' + m.name}>−</button>
                              <span className="gt text-sm font-bold" style={{ minWidth: '1.4rem', textAlign: 'center' }}>{qty}</span>
                              <button className="btn qty" onClick={() => changeDishQty(m, 1)} aria-label={'Ajouter ' + m.name}>+</button>
                            </span>
                          ) : (
                            <button className="rw-dish-add btn gold" onClick={() => addToCart(m)} aria-label={'Ajouter ' + m.name}>
                              <span className="rw-add-full">+ Ajouter</span><span className="rw-add-plus" aria-hidden="true">+</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                  )
                })}
                {!dishes.length && <p className="mut">Aucun plat dans cette catégorie.</p>}
                </div>
              </div>
            )}
          </div>

          {CLIENT_ORDERING && (
          <aside
            id="cart-anchor"
            className={
              'rw-client-aside space-y-3 ' +
              (cartOpen
                ? 'fixed inset-x-0 bottom-0 z-40 max-h-[86dvh] overflow-y-auto rounded-t-3xl p-3 pb-[calc(6.5rem+env(safe-area-inset-bottom))] shadow-2xl lg:static lg:max-h-none lg:overflow-visible lg:rounded-none lg:p-0 lg:shadow-none'
                : 'hidden lg:block')
            }
            
          >
            <div className="flex items-center justify-between lg:hidden">
              <b className="serif gt">Ma commande</b>
              <button type="button" className="btn sm" onClick={() => setCartOpen(false)} aria-label="Retour">← Retour</button>
            </div>
            {order && code !== 'EMP' && (
              <div className="card gb space-y-1 p-3 text-sm">
                <b className="serif gt">Votre commande en cours</b>
                {order.items.map(i => (
                  <div key={i.id} className="flex justify-between gap-2">
                    <span>
                      {i.qty}× {i.name}
                      {i.note && <i className="mut"> ({i.note})</i>}
                    </span>
                    <span>{M(i.qty * i.price)}</span>
                  </div>
                ))}
                <div className="bd flex justify-between border-t pt-1 font-bold">
                  <span>Total</span>
                  <span>{M(order.subtotal)}</span>
                </div>
                <div className="mut">
                  Payé {M(order.paid)} · Reste {M(order.subtotal - order.paid)} · {order.status}
                </div>
              </div>
            )}

            <div className="card space-y-2 p-3 lg:sticky lg:top-24">
              <h3 className="serif gt font-bold">Ma commande</h3>

              {confirmation && (
                <div className="rounded-lg border border-emerald-400/40 bg-emerald-400/10 p-3 text-sm">
                  <b>Commande validée ✓</b>
                  <div className="mt-1">{confirmation.table}{confirmation.total != null ? <> · Total de cet ajout <b className="gt">{M(confirmation.total)}</b></> : ' · Total confirmé par le restaurant'}</div>
                  <div className="mut text-xs">Votre commande est envoyée au restaurant.</div>
                  <button className="btn sm mt-2" onClick={() => setConfirmation(null)}>Nouvelle commande</button>
                </div>
              )}

              {/* Table ou à emporter + nom du client (QR unique, Eod) */}
              <button
                className="row w-full justify-between text-left"
                onClick={() => setPicker(true)}
                title="Choisir table ou à emporter"
              >
                <span className="mut text-sm">Table / À emporter</span>
                <b className="gt">{code ? tableLabel : 'Choisir'} ▾</b>
              </button>
              <input
                className="inp"
                placeholder="Votre nom *"
                value={clientName}
                maxLength={60}
                autoComplete="name"
                onChange={e => setClientName(e.target.value)}
              />

              {cart.length === 0 && <p className="mut text-sm">Appuyez sur « + Ajouter » pour choisir un plat.</p>}
              {cart.map(i => (
                <div key={i.key} className="flex items-center gap-2 text-sm">
                  {(() => { const dish = menu.find(m => m.id === i.id); return safeImg(dish?.image_url) ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={safeImg(dish.image_url)} alt="" className="h-10 w-10 shrink-0 rounded-full object-cover" />
                  ) : null })()}
                  <span className="flex-1">
                    {i.name}
                    {i.note && <span className="mut block text-xs">{i.note}</span>}
                  </span>
                  <button className="btn qty" onClick={() => changeQty(i.key, -1)} aria-label="Retirer">
                    −
                  </button>
                  <b className="w-5 text-center">{i.qty}</b>
                  <button className="btn qty" onClick={() => changeQty(i.key, 1)} aria-label="Ajouter">
                    +
                  </button>
                </div>
              ))}

              <div className="bd space-y-1 border-t pt-2 text-sm">
                <div className="flex justify-between">
                  <span className="mut">Sous-total</span>
                  <span>{M(cartTotal)}</span>
                </div>
              </div>
              <div className="flex justify-between font-bold">
                <span>Total</span>
                <span className="gt">{M(grandTotal)}</span>
              </div>
              <button className="btn gold w-full" onClick={send} disabled={busy}>
                {busy ? 'Envoi…' : 'Valider ma commande'}
              </button>
              <p className="mut text-[.7rem] leading-snug">
                Les prix sont relus en base au moment de l’envoi : impossible de payer moins cher que le menu.
              </p>
            </div>
          </aside>
          )}
        </div>
      </main>

      {/* Barre du bas téléphone (Eod, 20/12) : comme côté serveuse, le
          client voit seulement le menu, panier au centre, aucun espace
          équipe. */}
      {CLIENT_ORDERING && (
        <nav className="rw-bottomnav" aria-label="Navigation client téléphone">
          <button type="button" className={!cartOpen && cat === 'Tous' ? 'on' : ''} onClick={() => { setCartOpen(false); setCat('Tous'); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>
            <Icon name="plate" size={21} /><span>Menu</span>
          </button>
          <button type="button" onClick={() => setPicker(true)}>
            <Icon name="table" size={21} /><span>Table</span>
          </button>
          <button type="button" className={`rw-cartbtn ${cartOpen ? 'on' : ''}`} aria-label="Panier — ma commande" onClick={() => setCartOpen(v => !v)}>
            <span className="rw-cartbtn-ic">🛒{cartCount > 0 && <span className="rw-badge">{cartCount}</span>}</span><span>Panier</span>
          </button>
        </nav>
      )}

      {CLIENT_ORDERING && picker && (
        <TablePicker
          tables={tables}
          current={code}
          qrCode={qrCode}
          onPick={chooseTable}
          error={tablesError}
          onClose={() => setPicker(false)}
        />
      )}

      {noteDish && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center p-3 sm:items-center"
          style={{ background: 'rgba(15,3,7,.55)', backdropFilter: 'blur(8px)' }}
          role="dialog"
          aria-modal="true"
        >
          <div className="card pop w-full max-w-sm p-4">
            <h3 className="serif text-lg font-bold">{noteDish.name}</h3>
            <p className="mut mb-3 text-xs">Précisez vos préférences pour ce plat.</p>
            <div className="mb-2 flex flex-wrap gap-2">
              {['Sans oignon', 'Sans piment', 'Bien cuit', 'Sauce à part'].map(o => (
                <button key={o} className="chip" onClick={() => setNoteText(v => ((v ? v + ', ' : '') + o).slice(0, MAX_NOTE))}>
                  {o}
                </button>
              ))}
            </div>
            <textarea
              rows={2}
              className="inp mb-3"
              placeholder="Ex. : peu de sel…"
              value={noteText}
              maxLength={MAX_NOTE}
              onChange={e => setNoteText(e.target.value)}
            />
            <button
              className="btn gold w-full"
              onClick={() => {
                addToCart(noteDish, noteText.trim())
                setNoteDish(null)
              }}
            >
              + Ajouter avec cette note
            </button>
            <button className="btn mt-2 w-full" onClick={() => setNoteDish(null)}>
              Annuler
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/* ---------------- Choix de la table ---------------- */
function TablePicker({ tables, current, qrCode, onPick, onClose, error }) {
  const numbered = tables.filter(x => x.code !== 'EMP')
  const emporter = tables.find(x => x.code === 'EMP')

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center p-3 sm:items-center"
      style={{ background: 'rgba(15,3,7,.6)', backdropFilter: 'blur(8px)' }}
      role="dialog"
      aria-modal="true"
      aria-label="Choix de la table"
    >
      <div className="card pop w-full max-w-md p-4">
        <div className="mb-3 flex items-start justify-between gap-2">
          <div>
            <h3 className="serif text-lg font-bold">Quelle est votre table ?</h3>
            <p className="mut text-xs">Choisissez le numéro inscrit sur votre table.</p>
          </div>
          {onClose && (
            <button className="btn sm" onClick={onClose} aria-label="Retour">
              ← Retour
            </button>
          )}
        </div>

        {error && <p className="mb-3 text-sm" style={{ color: '#ff9a9a' }} role="alert">{error} — fermez et réessayez, ou demandez à l’équipe.</p>}
        {!error && !tables.length && <p className="mut mb-3 text-sm">Chargement des tables… si rien ne vient, fermez et réessayez.</p>}
        <div className="grid max-h-[52vh] grid-cols-4 gap-2 overflow-auto pr-1">
          {numbered.map(x => (
            <button
              key={x.code}
              onClick={() => onPick(x.code)}
              className={'btn justify-center ' + (current === x.code ? 'on' : '')}
              style={{ height: 46 }}
            >
              {x.label.replace(/^Table\s*/i, '')}
            </button>
          ))}
        </div>

        {emporter && (
          <button
            className={'btn mt-3 w-full ' + (current === emporter.code ? 'on' : '')}
            onClick={() => onPick(emporter.code)}
          >
            <Icon name="box" size={14} /> {emporter.label}
          </button>
        )}

        <p className="mut mt-3 text-[.7rem] leading-snug">
          {qrCode
            ? 'Le QR code de votre table a été reconnu — vous pouvez quand même corriger le numéro.'
            : 'Votre choix est mémorisé sur ce téléphone pour les prochaines commandes.'}
        </p>
      </div>
    </div>
  )
}
