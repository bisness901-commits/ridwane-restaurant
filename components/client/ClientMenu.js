'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import Icon from '@/components/Icon'
import { InstallButton } from '@/components/PwaRegister'
import { BRAND, CATEGORIES, CLIENT_ORDERING, M, SPEC_SLUGS, ST_LABEL } from '@/lib/config'
import { DELIVERY_QUARTERS, DELIVERY_TYPE_LABEL, isValidPhone, normalizePhone } from '@/lib/delivery'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import { enqueue, startAutoSync, newClientRef } from '@/lib/offline/outbox'

const safeImg = u => (typeof u === 'string' && /^(https?:\/\/|data:image\/|\/produits\/|\/brand\/)/i.test(u) ? u : '')
const TABLE_KEY = 'cc_table'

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

  // Signale au surveilleur de version qu'une commande est en cours :
  // il attendra que le panier soit vide avant de recharger la page.
  useEffect(() => {
    window.__dugoutDraft = cart.length > 0
    return () => {
      window.__dugoutDraft = false
    }
  }, [cart])
  const [noteText, setNoteText] = useState('')
  // --- commande en ligne (Pilier 4) : livraison / à emporter / sur place ---
  const [orderType, setOrderType] = useState('sur_place')
  const [quarter, setQuarter] = useState('')
  const [address, setAddress] = useState('')
  const [phone, setPhone] = useState('')
  const [deliveryFee, setDeliveryFee] = useState(0)
  const [confirmation, setConfirmation] = useState(null)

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
      const [m, tb, cr, st] = await Promise.all([
        sb.from('menu_items').select('id,name,description,price,category_slug,image_url,sort_order').order('sort_order'),
        sb.from('v_tables_public').select('code,label').order('code'),
        sb.from('categories').select('slug,label,icon_url,sort_order'),
        sb.from('settings').select('delivery_fee_mru').eq('id', 1).maybeSingle()
      ])
      if (!alive) return
      if (m.error) toast('Menu indisponible : ' + m.error.message, 'error')
      else setMenu(m.data || [])
      if (tb.data) setTables(tb.data)
      if (cr.data) setCats(cr.data)
      if (st.data && Number(st.data.delivery_fee_mru) >= 0) setDeliveryFee(Number(st.data.delivery_fee_mru))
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

      if (k) {
        const { data: info } = await sb.rpc('client_table_info', { p_token: k })
        if (!alive) return
        if (info) {
          setQrCode(info.code)
          start = info.code
        }
      } else if (sessionToken) {
        // QR de session signé : le serveur seul sait quelle table il désigne
        try {
          const r = await fetch('/api/table/session?s=' + encodeURIComponent(sessionToken))
          const d = await r.json()
          if (!alive) return
          if (d?.ok && d.table) start = d.table
          else toast(d?.message || 'QR expiré : choisissez votre table', 'error')
        } catch {
          /* hors ligne : on retombe sur le choix manuel */
        }
      } else if (t) {
        start = t
        setQrCode(t)
      }

      setCode(start)
      if (!start) setPicker(true)
    })()
    return () => {
      alive = false
    }
    // `sessionToken` est une prop constante pour la durée de vie de la page :
    // inutile de relancer l'effet si elle change (elle ne change pas).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sb, k, t])

  /* ---------------- commande en cours de la table ---------------- */
  const loadOrder = useCallback(async () => {
    if (!sb || !code) return
    const useToken = Boolean(k) && code === qrCode
    const { data } = useToken
      ? await sb.rpc('client_open_order', { p_token: k })
      : await sb.rpc('client_open_order_by_table', { p_code: code })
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

  const chooseTable = c => {
    setCode(c)
    setPicker(false)
    try {
      localStorage.setItem(TABLE_KEY, c)
    } catch {}
  }

  /* ---------------- panier ---------------- */
  const addToCart = (dish, note = '') => {
    setCart(prev => {
      const key = dish.id + '|' + note
      const found = prev.find(i => i.key === key)
      if (found) return prev.map(i => (i.key === key ? { ...i, qty: Math.min(i.qty + 1, 99) } : i))
      return [...prev, { key, id: dish.id, name: dish.name, price: Number(dish.price), qty: 1, note }]
    })
    toast('Ajouté : ' + dish.name)
  }

  const changeQty = (key, delta) =>
    setCart(prev =>
      prev.map(i => (i.key === key ? { ...i, qty: Math.min(99, i.qty + delta) } : i)).filter(i => i.qty > 0)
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
      fetch('/api/orders', {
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
    })
  }, [sb, postOrder, loadOrder])

  const send = async () => {
    if (!cart.length) return toast('Choisissez au moins un plat')
    const online = orderType !== 'sur_place'
    if (!online && !code) {
      setPicker(true)
      return toast('Choisissez votre table')
    }
    if (orderType === 'livraison') {
      if (!DELIVERY_QUARTERS.includes(quarter)) return toast('Choisissez votre quartier', 'error')
      if (address.trim().length < 5) return toast('Indiquez votre adresse de livraison', 'error')
      if (!isValidPhone(phone)) return toast('Téléphone invalide (ex. 46 12 34 56)', 'error')
    }
    if (orderType === 'emporter' && phone.trim() && !isValidPhone(phone)) {
      return toast('Téléphone invalide (ex. 46 12 34 56)', 'error')
    }
    setBusy(true)
    const items = cart.map(i => ({ menu_item_id: i.id, qty: i.qty, note: i.note || null }))
    const useToken = Boolean(k) && code === qrCode
    // client_ref : identifiant unique -> un renvoi ne crée jamais de doublon
    const entry = online
      ? {
          client_ref: newClientRef(),
          channel: 'online',
          type: orderType,
          ...(orderType === 'livraison'
            ? { quarter, address: address.trim(), phone: normalizePhone(phone) }
            : phone.trim()
              ? { phone: normalizePhone(phone) }
              : {}),
          items,
          note: null
        }
      : {
          client_ref: newClientRef(),
          ...(useToken ? { qr_token: k } : { table: code }),
          items,
          note: null
        }
    try {
      const res = await postOrder(entry)
      const data = await res.json().catch(() => ({}))
      setBusy(false)
      if (!res.ok) {
        return toast(
          res.status === 429
            ? data.message || 'Trop de commandes, patientez une minute.'
            : 'Refusé : ' + (data.message || 'commande refusée'),
          'error'
        )
      }
      setCart([])
      if (online) {
        setConfirmation({
          orderId: data.order_id || null,
          type: orderType,
          quarter: orderType === 'livraison' ? quarter : '',
          total: Number(data.total ?? cartTotal + (orderType === 'livraison' ? deliveryFee : 0))
        })
        toast('Commande en ligne envoyée')
      } else {
        await loadOrder()
        toast('Commande envoyée en cuisine')
      }
    } catch {
      // Coupure réseau : la commande reste sur le téléphone et partira seule.
      await enqueue(entry)
      setBusy(false)
      setCart([])
      toast('Réseau coupé : commande gardée sur ce téléphone, elle partira automatiquement.')
    }
  }

  const deliveryFeeDue = orderType === 'livraison' ? deliveryFee : 0
  const grandTotal = cartTotal + deliveryFeeDue

  const dishes = useMemo(() => menu.filter(m => cat === 'Tous' || m.category_slug === cat), [menu, cat])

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

  // Les 4 spécialités (Petit déjeuner, Cascroute, Snack, Salle sucrée) sont
  // vides : on cache la section tant qu'aucune n'a de plat (sinon elle
  // mène vers un menu vide).
  const specHasDishes = SPEC_SLUGS.some(slug => menu.some(m => m.category_slug === slug))

  return (
    <div className="min-h-dvh">
      <header className="bar sticky top-0 z-20" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <span
              className="gt flex h-11 w-11 items-center justify-center rounded-xl"
              style={{ border: '1px solid var(--gold)', background: 'rgba(217,180,63,.08)' }}
            >
              <img src="/brand/logo.jpg" alt="Logo Ridwane Restaurant" width={44} height={44} className="h-11 w-11 rounded-xl object-contain" />
            </span>
            <div>
              <div className="serif text-xl font-bold leading-tight">
                {BRAND.n} <span className="gt text-lg">{BRAND.ar}</span>
              </div>
              <div className="mut text-xs">{BRAND.tag}</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button className="btn on" onClick={() => setPicker(true)} title="Changer de table">
              <Icon name="table" size={14} /> {tableLabel} ▾
            </button>
            <InstallButton className="btn" />
            <Link href="/login" className="btn">
              <Icon name="lock" size={14} /> Équipe
            </Link>
          </div>
        </div>
      </header>

      <main className="relative z-10 mx-auto max-w-6xl p-3 sm:p-5">
        <section className="hero" aria-label="Ridwane Restaurant — Saveurs, Qualité, Accueil">
          <div className="hero-text">
            <div className="hero-over">Café artisanal · Nouakchott</div>
            <h2 className="serif">Bon café,<br /><span className="accent">beaux moments</span></h2>
            <p>Café fait main, pâtisseries fraîches et bonne ambiance. Commandez depuis votre table.</p>
            <a href="#menu" className="btn gold">Voir le menu</a>
            <div className="hero-script">Le café rend tout meilleur</div>
          </div>
        </section>
        
        <section aria-label="Notre menu" className="mb-5">
          <h3 className="serif mb-3 text-xl font-bold">Notre menu</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <article className="card overflow-hidden" style={{ border: '1px solid var(--gold)' }}>
              <img src="/produits/menu-basic.webp" alt="Menu Basic — petit déjeuner" loading="lazy" className="h-40 w-full object-cover" />
              <div className="p-4">
              <div className="flex items-baseline justify-between gap-2">
                <h4 className="serif text-lg font-bold">Menu Basic — petit déjeuner</h4>
                <span className="gt text-lg font-bold">180 MRU</span>
              </div>
              <p className="mut mt-2 text-sm leading-relaxed">
                Café au choix, crêpe chocolat, jus d&apos;orange ou Zrig, pain chocolat,
                croissant, pain normal, omelette, miel, petit beurre, petit confiture.
              </p>
              </div>
            </article>
            <article className="card overflow-hidden" style={{ border: '1px solid var(--gold)' }}>
              <img src="/produits/menu-premium.webp" alt="Menu Premium — grand petit déjeuner complet" loading="lazy" className="h-40 w-full object-cover" />
              <div className="p-4">
              <div className="flex items-baseline justify-between gap-2">
                <h4 className="serif text-lg font-bold">Menu Premium — grand petit déjeuner complet</h4>
                <span className="gt text-lg font-bold">350 MRU</span>
              </div>
              <p className="mut mt-2 text-sm leading-relaxed">
                Café au choix, croissant, pain au chocolat, pain raisin, pain normal,
                jus au choix (orange, avocat, mangue, banane, zrig), omelette au choix,
                fondant au chocolat, crêpe au choix, datte, miel, petit confiture,
                petit beurre, yaourt, salade de fruit, oeuf.
              </p>
              </div>
            </article>
          </div>
        </section>

        <section aria-label="Nos produits" className="mb-5">
          <h3 className="serif mb-3 text-xl font-bold">Nos produits</h3>
          {[
            ['Boissons chaudes', [['Café au choix', 'cafe']]],
            ['Jus', [['Jus au choix (orange, avocat, mangue, banane, zrig)', 'jus']]],
            ['Viennoiseries & Pains', [['Croissant', 'croissant'], ['Pain au chocolat', 'pain-chocolat'], ['Pain raisin', 'pain-raisin'], ['Pain normal', 'pain-normal']]],
            ['Plats', [['Omelette au choix', 'omelette'], ['Œuf', 'oeuf'], ['Crêpe au choix', 'crepe'], ['Fondant au chocolat', 'fondant']]],
            ['Douceurs & Accompagnements', [['Datte', 'datte'], ['Miel', 'miel'], ['Petit confiture', 'confiture'], ['Petit beurre', 'beurre'], ['Yaourt', 'yaourt'], ['Salade de fruit', 'salade-fruit']]],
          ].map(([cat, items]) => (
            <div key={cat} className="mb-4">
              <h4 className="serif mb-2 font-bold">{cat}</h4>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {items.map(([name, img]) => (
                  <article key={name} className="card overflow-hidden">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={`/produits/${img}.webp`} alt={name} loading="lazy" className="h-32 w-full object-cover" />
                    <div className="p-2 text-sm font-bold leading-tight">{name}</div>
                  </article>
                ))}
              </div>
            </div>
          ))}
        </section>

        {specHasDishes && (
        <section className="spec" id="specialites" aria-label="Nos spécialités">
          <img className="spec-beans l" src="/brand/beans.webp" alt="" aria-hidden="true" /><img className="spec-beans r" src="/brand/beans.webp" alt="" aria-hidden="true" />
          <img className="spec-title" src="/brand/coffee-title.webp" alt="Coffee" width="520" height="407" />
          <h3>Nos spécialités</h3>
          <div className="spec-grid">
            {SPEC_SLUGS.map(slug => {
              const c = cats.find(x => x.slug === slug)
              const prices = menu.filter(m => m.category_slug === slug).map(m => Number(m.price))
              return (
                <button
                  key={slug}
                  type="button"
                  className="spec-item"
                  onClick={() => {
                    setCat(slug)
                    document.getElementById('menu')?.scrollIntoView({ behavior: 'smooth' })
                  }}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={safeImg(c?.icon_url) || `/brand/spec-${slug}.webp`} alt="" width="84" height="84" loading="lazy" />
                  <span>{c?.label || CATEGORIES.find(x => x.slug === slug)?.label || slug}</span>
                  {prices.length > 0 && <small>dès {M(Math.min(...prices))}</small>}
                </button>
              )
            })}
          </div>
        </section>
        )}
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
            ) : cat === 'Tous' ? (
              // Vue rubriques (Eod, 26/11) : une image par catégorie. On clique
              // sur l'image, on voit tous les plats de la rubrique, on choisit,
              // puis on revient ici pour une autre rubrique avant de lancer.
              <div>
                <h3 className="serif mb-3 text-lg font-bold">Choisissez une rubrique</h3>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {catCards.map(c => (
                    <button
                      key={c.id}
                      type="button"
                      className="card rise flex flex-col overflow-hidden text-left"
                      onClick={() => setCat(c.id)}
                    >
                      <div className="relative flex h-36 items-center justify-center text-4xl" style={{ background: 'rgba(20,5,9,.4)' }}>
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
                      <div className="flex flex-1 items-baseline justify-between gap-2 p-3">
                        <span className="serif font-bold leading-tight">{c.label}</span>
                        <span className="mut whitespace-nowrap text-xs">{c.count} plat{c.count > 1 ? 's' : ''}</span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div>
                <div className="mb-3 flex items-center gap-3">
                  <button type="button" className="btn sm" onClick={() => setCat('Tous')}>
                    ← Rubriques
                  </button>
                  <h3 className="serif text-lg font-bold">{navCats.find(c => c.id === cat)?.label || cat}</h3>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {dishes.map((m, i) => {
                  const qty = dishQty(m)
                  return (
                  <article key={m.id} className="card rise flex flex-col overflow-hidden" style={{ animationDelay: Math.min(i, 5) * 30 + 'ms' }}>
                    <div
                      className="relative flex h-36 items-center justify-center text-4xl"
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
                    <div className="flex flex-1 flex-col gap-1 p-3">
                      <h3 className="serif font-bold leading-tight">{m.name}</h3>
                      {m.description && <p className="mut text-xs leading-snug">{m.description}</p>}
                      {CLIENT_ORDERING && (
                        <div className="bd mt-auto flex items-center justify-between gap-2 border-t pt-3">
                          <button
                            className="mut text-xs font-bold underline"
                            onClick={() => {
                              setNoteDish(m)
                              setNoteText('')
                            }}
                          >
                            Note &amp; Options
                          </button>
                          {qty > 0 ? (
                            <span className="flex items-center gap-1">
                              <button className="btn qty" onClick={() => changeDishQty(m, -1)} aria-label={'Retirer ' + m.name}>−</button>
                              <span className="gt text-sm font-bold" style={{ minWidth: '1.4rem', textAlign: 'center' }}>{qty}</span>
                              <button className="btn qty" onClick={() => changeDishQty(m, 1)} aria-label={'Ajouter ' + m.name}>+</button>
                            </span>
                          ) : (
                            <button className="btn gold" onClick={() => addToCart(m)}>
                              + Ajouter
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
          <aside className="space-y-3" id="cart-anchor">
            {order && (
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
                  <b>Commande confirmée</b>
                  <div className="mt-1">
                    {DELIVERY_TYPE_LABEL[confirmation.type]}
                    {confirmation.quarter ? ' · ' + confirmation.quarter : ''} · Total{' '}
                    <b className="gt">{M(confirmation.total)}</b>
                  </div>
                  <div className="mut text-xs">
                    {confirmation.type === 'livraison'
                      ? 'Le restaurant vous appellera pour confirmer la livraison.'
                      : confirmation.type === 'emporter'
                        ? 'Présentez-vous au comptoir pour récupérer votre commande.'
                        : ''}
                  </div>
                  <button className="btn sm mt-2" onClick={() => setConfirmation(null)}>
                    Nouvelle commande
                  </button>
                </div>
              )}

              {/* Choix du mode : sur place / à emporter / livraison (Pilier 4) */}
              <div className="grid grid-cols-3 gap-1" role="group" aria-label="Mode de commande">
                {['sur_place', 'emporter', 'livraison'].map(t => (
                  <button
                    key={t}
                    type="button"
                    className={'btn sm justify-center ' + (orderType === t ? 'on' : '')}
                    onClick={() => setOrderType(t)}
                  >
                    {DELIVERY_TYPE_LABEL[t]}
                  </button>
                ))}
              </div>

              {orderType === 'sur_place' && (
                <button
                  className="row w-full justify-between text-left"
                  onClick={() => setPicker(true)}
                  title="Changer de table"
                >
                  <span className="mut text-sm">Ma table</span>
                  <b className="gt">{tableLabel} ▾</b>
                </button>
              )}

              {orderType === 'livraison' && (
                <>
                  <select className="inp" value={quarter} onChange={e => setQuarter(e.target.value)} aria-label="Quartier de livraison">
                    <option value="">Quartier de livraison…</option>
                    {DELIVERY_QUARTERS.map(q => (
                      <option key={q} value={q}>
                        {q}
                      </option>
                    ))}
                  </select>
                  <input
                    className="inp"
                    placeholder="Adresse (rue, repère…)"
                    value={address}
                    maxLength={200}
                    onChange={e => setAddress(e.target.value)}
                  />
                  <input
                    className="inp"
                    placeholder="Téléphone * (ex. 46 12 34 56)"
                    value={phone}
                    inputMode="tel"
                    maxLength={20}
                    onChange={e => setPhone(e.target.value)}
                  />
                </>
              )}

              {orderType === 'emporter' && (
                <input
                  className="inp"
                  placeholder="Téléphone (facultatif, ex. 46 12 34 56)"
                  value={phone}
                  inputMode="tel"
                  maxLength={20}
                  onChange={e => setPhone(e.target.value)}
                />
              )}

              {cart.length === 0 && <p className="mut text-sm">Appuyez sur « + Ajouter » pour choisir un plat.</p>}
              {cart.map(i => (
                <div key={i.key} className="flex items-center gap-2 text-sm">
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
                {orderType === 'livraison' && (
                  <div className="flex justify-between">
                    <span className="mut">Frais de livraison{quarter ? ' · ' + quarter : ''}</span>
                    <span>{deliveryFee > 0 ? M(deliveryFee) : 'Gratuite'}</span>
                  </div>
                )}
              </div>
              <div className="flex justify-between font-bold">
                <span>Total</span>
                <span className="gt">{M(grandTotal)}</span>
              </div>
              <button className="btn gold w-full" onClick={send} disabled={busy}>
                {busy ? 'Envoi…' : orderType !== 'sur_place' ? 'Valider ma commande' : order ? 'Ajouter à ma commande' : 'Envoyer la commande'}
              </button>
              <p className="mut text-[.7rem] leading-snug">
                Les prix sont relus en base au moment de l’envoi : impossible de payer moins cher que le menu.
              </p>
            </div>
          </aside>
          )}
        </div>
      </main>

      {CLIENT_ORDERING && cartCount > 0 && (
        <button
          className="btn gold fixed right-4 z-30 shadow-lg lg:hidden"
          style={{ bottom: 'calc(1rem + env(safe-area-inset-bottom))' }}
          onClick={() => document.getElementById('cart-anchor')?.scrollIntoView({ behavior: 'smooth' })}
        >
          Ma commande ({cartCount}) · {M(grandTotal)}
        </button>
      )}

      {CLIENT_ORDERING && picker && (
        <TablePicker
          tables={tables}
          current={code}
          qrCode={qrCode}
          onPick={chooseTable}
          onClose={code ? () => setPicker(false) : null}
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
                <button key={o} className="chip" onClick={() => setNoteText(v => (v ? v + ', ' : '') + o)}>
                  {o}
                </button>
              ))}
            </div>
            <textarea
              rows={2}
              className="inp mb-3"
              placeholder="Ex. : peu de sel…"
              value={noteText}
              maxLength={200}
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
function TablePicker({ tables, current, qrCode, onPick, onClose }) {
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
            <button className="btn sm" onClick={onClose} aria-label="Fermer">
              ✕
            </button>
          )}
        </div>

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
