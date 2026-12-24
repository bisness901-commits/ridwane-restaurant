'use client'

import { useEffect, useState } from 'react'
import Icon from '@/components/Icon'
import ThemeToggle from '@/components/ThemeToggle'
import { InstallButton } from '@/components/PwaRegister'
import { APP_ENTRY_STORAGE_KEY, BRAND, CLIENT_ORDERING, ROLE_LABEL, TABS, can, isRecapOrder } from '@/lib/config'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import NewOrderTab from './NewOrderTab'
import AssistantChat from './AssistantChat'
import PrintStation from './PrintStation'
import OrdersTab, { PayList } from './OrdersTab'
import KdsTab from './KdsTab'
import HistoryTab from './HistoryTab'
import StatsTab from './StatsTab'
import MenuTab from './MenuTab'
import QrTab from './QrTab'
import StockTab from './StockTab'
import KitchenStockTab from './KitchenStockTab'
import InventoryTab from './InventoryTab'
import DeliveryTab from './DeliveryTab'
import ClosingTab from './ClosingTab'
import AccountingTab from './AccountingTab'
import RecipesTab from './RecipesTab'
import ResetTab from './ResetTab'
import PendingOps from './PendingOps'
import SyncBadge from './SyncBadge'
import { snapshotAge } from '@/lib/offline/cache'

const ICONS = { new: 'plate', orders: 'box', paylist: 'chart', kds: 'chef', hist: 'clock', stats: 'chart', menu: 'fork', qr: 'qr', stock: 'box', kstock: 'chef', inventory: 'box', delivery: 'chef', closing: 'lock', accounting: 'chart', recipes: 'box', reset: 'trash' }

// Mode d'affichage : Auto suit la largeur de l'écran ; Téléphone /
// Tablette / Grand écran forcent la mise en page, quel que soit l'écran
// (écrans de caisse Primax, petits ou tactiles).
// Choix mémorisé par appareil (localStorage) ; voir les règles
// [data-display] dans app/globals.css.
const DISPLAY_MODES = [
  { id: 'auto', label: 'Auto' },
  { id: 'phone', label: 'Tél.' },
  { id: 'tablet', label: 'Tab.' },
  { id: 'desktop', label: 'Écran' },
]

export default function PosApp({ onBackToMenu }) {
  const { staff, orders, menu, tables, loading, error, readyAlerts, dismissReady, lowStock, pendingCount, offlineSince, ordersTruncated } = usePos()
  const [tab, setTab] = useState(() => (can(staff?.role, 'o') ? 'new' : 'orders'))
  const [busy, setBusy] = useState(false)
  const [displayMode, setDisplayMode] = useState('auto')
  const [topQ, setTopQ] = useState('')
  const [moreOpen, setMoreOpen] = useState(false)
  // Articles réellement dans le panier en saisie (remonté par NewOrderTab) :
  // le badge « Panier » affichait le nombre de commandes ouvertes.
  const [cartCount, setCartCount] = useState(0)
  useEffect(() => {
    try {
      const saved = localStorage.getItem('dugout-display-mode')
      if (saved && DISPLAY_MODES.some(m => m.id === saved)) setDisplayMode(saved)
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Mode d'affichage mémorisé par appareil (localStorage) ; voir les règles
  // [data-display] dans app/globals.css. Le bouton « Écran » qui permettait
  // de le changer a été RETIRÉ du header (Eod, 05/12) : le mode enregistré
  // reste appliqué, on ne peut plus le changer depuis l'écran.
  const openCount = orders.filter(o => !o.closed && o.st !== 'Annulé').length
  // Produits non payés des commandes en cours (compteur de l'onglet Liste paiement).
  const payLinesCount = orders
    .filter(o => !o.closed && o.status !== 'annule' && !isRecapOrder(o))
    .reduce((n, o) => n + (o.items || []).reduce((a, i) => a + Math.max(0, i.qty - (i.paidQty || 0)), 0), 0)

  const onlineOrders = orders.filter(o => o.channel === 'online' && !o.closed)

  const logout = async () => {
    // Sans réseau, impossible de se reconnecter : on garde la session ouverte.
    if (navigator.onLine === false) return toast('Sans réseau, vous ne pourriez pas vous reconnecter : attendez le Wi-Fi pour vous déconnecter.', 'error')
    // Logo = déconnexion : un tap accidentel ne doit pas fermer la session.
    if (!window.confirm('Se déconnecter et revenir au choix Admin / Serveuse ?')) return
    setBusy(true)
    try {
      sessionStorage.removeItem(APP_ENTRY_STORAGE_KEY)
    } catch {}
    await supabaseBrowser()?.auth.signOut()
    // Logo = bouton (Eod, 20/12) : ramène au choix du côté Admin / Serveuse.
    window.location.href = '/login'
  }

  const visibleTabs = TABS.filter(
    t =>
      can(staff?.role, t.level) &&
      (t.key !== 'qr' || CLIENT_ORDERING) &&
      // Cuisine : écran cuisine + stock cuisine seulement (pas Commandes,
      // Historique ni Liste paiement, que le niveau 'g' lui ouvrait).
      (staff?.role !== 'cuisine' || t.key === 'kds' || t.key === 'kstock')
  )
  const canTab = key => visibleTabs.some(t => t.key === key)
  const firstTab = visibleTabs[0]?.key || 'orders'
  const goTab = key => { if (canTab(key)) setTab(key) }
  // Onglet courant hors droits du rôle (ex. cuisine sur Commandes) :
  // retour au premier onglet autorisé.
  useEffect(() => {
    if (staff?.role && visibleTabs.length && !canTab(tab)) setTab(firstTab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staff?.role, tab])
  // Brouillon paiement : tant qu'une fenêtre Paiement est ouverte, pas de
  // rechargement PWA/version (saisie en cours).
  useEffect(() => {
    const check = () => {
      window.__dugoutDrafts = window.__dugoutDrafts || new Set()
      const open = [...document.querySelectorAll('[role="dialog"] h3')].some(h => /^Paiement\b/.test(h.textContent || ''))
      if (open) window.__dugoutDrafts.add('pay')
      else window.__dugoutDrafts.delete('pay')
    }
    check()
    const mo = new MutationObserver(check)
    mo.observe(document.body, { childList: true, subtree: true })
    return () => { mo.disconnect(); window.__dugoutDrafts?.delete('pay') }
  }, [])
  const tabLabel = t => (t?.key === 'kds' ? 'Écran Cuisine' : t?.key === 'menu' ? 'Menu & Produits' : t?.label || '')
  const tabCount = key =>
    key === 'orders' && openCount ? openCount : key === 'paylist' && payLinesCount ? payLinesCount : key === 'menu' ? menu.length : 0

  return (
    <div className="rw-pos" data-display={displayMode} data-tab={tab} data-cart={cartCount > 0 ? '1' : undefined}>
      <div className="rw-shell">
        {/* Barre latérale admin validée par Eod (19/12) : claire, logo,
            onglets réels selon le rôle, actif vert foncé. Sur téléphone
            elle devient une barre du haut défilante. Tap logo = verrouiller
            (changer de profil), comme avant. */}
        <aside className="rw-side">
          <button type="button" className="rw-logo" onClick={logout} disabled={busy} aria-label="Logo Ridwane — retour au choix Admin / Serveuse" title="Retour au choix Admin / Serveuse">
            <img src="/brand/logo.webp" alt="Logo Ridwane Restaurant" width={74} height={74} />
            <span>
              <b>Ridwane</b>
              <small>RESTAURANT</small>
            </span>
          </button>
          <nav className="rw-nav" aria-label="Sections">
            {visibleTabs.map(t => (
              <button key={t.key} type="button" className={tab === t.key ? 'on' : ''} onClick={() => setTab(t.key)} title={t.key === 'kds' ? 'Écran Cuisine' : t.key === 'menu' ? 'Menu' : t.label} aria-label={t.key === 'kds' ? 'Écran Cuisine' : t.key === 'menu' ? 'Menu' : t.label}>
                <Icon name={ICONS[t.key]} size={20} />
                <span className="rw-label">{t.key === 'kds' ? 'Écran Cuisine' : t.key === 'menu' ? 'Menu' : t.label}</span>
                {tabCount(t.key) > 0 && <span className="rw-count">{tabCount(t.key)}</span>}
              </button>
            ))}
          </nav>
          <div className="rw-user">
            <b>{ROLE_LABEL[staff?.role] || 'Équipe'}</b>
            <small>{staff?.full_name || BRAND.n}</small>
            <small>📍 Nouakchott, Mauritanie</small>
          </div>
        </aside>
        <div className="rw-main">
          <div className="rw-top">
            {/* Hamburger téléphone (Eod, 20/12) : comme la photo modèle,
                ouvre le panneau latéral des sections, comme sur
                l'ordinateur. Caché sur grand écran. */}
            <button type="button" className="rw-burger" onClick={() => setMoreOpen(true)} aria-label="Ouvrir le menu des sections" aria-expanded={moreOpen}><Icon name="menu" size={22} /></button>
            <b className="rw-top-title">{tabLabel(TABS.find(t => t.key === tab))}</b>
            <span className="rw-loc">📍 Nouakchott, Mauritanie</span>
            <label className="rw-search">
              <Icon name="search" size={18} />
              <input type="search" enterKeyHint="search" autoComplete="off" value={topQ} onChange={e => { setTopQ(e.target.value); if (can(staff?.role, 'o')) setTab('new') }} placeholder="Rechercher un plat, une boisson…" aria-label="Rechercher un plat, une boisson" />
            </label>
            <ThemeToggle />
            <InstallButton className="btn sm rw-install-btn" />
            <button type="button" className="rw-topbtn" onClick={() => goTab(canTab('orders') ? 'orders' : firstTab)} aria-label="Notifications — commandes en cours">
              <Icon name="bell" size={20} />{readyAlerts.length > 0 && <span className="rw-badge">{readyAlerts.length}</span>}
            </button>
            <button type="button" className="rw-topbtn" onClick={() => goTab(canTab('new') ? 'new' : firstTab)} aria-label="Panier — commande en cours">
              <Icon name="cart" size={20} />{cartCount > 0 && <span className="rw-badge">{cartCount}</span>}
            </button>
            <button type="button" className="rw-hello rw-hello-btn" onClick={logout} disabled={busy} aria-label="Logo Ridwane — retour au choix Admin / Serveuse" title="Retour au choix Admin / Serveuse"><img src="/brand/logo.webp" alt="" width={38} height={38} /><span><small>Bonjour,</small><b>Ridwane</b></span></button>
            <span className="rw-syncwrap flex items-center gap-2">
              {staff?.role === 'serveur' && offlineSince !== null && (
                <span className="rounded-full px-2 py-1 text-xs font-bold" style={{ background: '#fff3d6', color: '#8a5a00', border: '1px solid #e8c552' }}>
                  ● Hors-ligne — données de {snapshotAge(offlineSince).hhmm}
                </span>
              )}
              {staff?.role === 'serveur' && pendingCount > 0 && (
                <span className="rounded-full px-2 py-1 text-xs font-bold" style={{ background: '#fff3d6', color: '#8a5a00', border: '1px solid #e8c552' }}>
                  ● {pendingCount} en attente
                </span>
              )}
              {staff?.role !== 'serveur' && <SyncBadge pendingCount={pendingCount} offlineSince={offlineSince} />}
            </span>
          </div>
      <main className="w-full px-3 pb-3 pt-1 sm:px-5 sm:pb-5 sm:pt-2">
        {/* Alerte stock cuisine (SQL 21) : un article sous son seuil
            s'affiche en rouge en haut, sur TOUS les profils. « Voir le
            stock » n'apparaît que pour ceux qui ont l'onglet Stock Cuisine
            (admin, gérant, cuisine) — pour les serveuses, juste le message. */}
        {ordersTruncated && (
          <div
            className="mb-4 rounded-xl p-3 text-sm font-bold"
            role="alert"
            style={{ background: '#fff3d6', border: '1px solid #e8c552', color: '#8a5a00' }}
          >
            ⚠ Commandes : limite de chargement de 2000 atteinte, les plus anciennes ne sont pas affichées — les chiffres (Statistiques, reste à encaisser, Historique) peuvent être incomplets.
          </div>
        )}
        {lowStock.length > 0 && (
          <div
            className="mb-4 flex flex-wrap items-center gap-3 rounded-xl p-3 text-sm font-bold"
            role="alert"
            style={{ background: '#7f1d1d', border: '1px solid #ef4444', color: '#fecaca' }}
          >
            <span>
              ⚠ Stock cuisine bas : {lowStock.map(s => `${s.name} (${Number(s.qty || 0).toLocaleString('fr-FR', { maximumFractionDigits: 3 })} ${s.unit})`).join(' · ')}
            </span>
            {can(staff?.role, 'k') && (
              <button className="btn sm" onClick={() => setTab('kstock')}>
                Voir le stock
              </button>
            )}
          </div>
        )}
        {/* Onglets : déplacés dans le header (Eod, 05/12) — voir ci-dessus. */}

        {onlineOrders.length > 0 && (
          <div className="card gb mb-3 p-3 text-sm" role="status">
            <b>{onlineOrders.length} commande(s) en ligne</b>
            {' — '}
            {onlineOrders.map(o => `${o.delivery_type === 'livraison' ? 'Livraison ' + (o.delivery_quarter || '') : o.delivery_type === 'emporter' ? 'À emporter' : 'Sur place'} (${o.customer_phone || 'sans tél.'})`).join(' · ')}
          </div>
        )}

        {/* Alarme « plat prêt » : la cuisine a marqué « prêt », on prévient
            la serveuse — gros bandeau rouge clignotant (comme l'alarme
            cuisine) + bouton pour arrêter l'alarme et aller récupérer. */}
        {readyAlerts.length > 0 && staff?.role !== 'cuisine' && (
          <div className="alert-flash mb-3 rounded-xl p-4 text-center" role="alert" style={{ background: '#b91c1c', color: '#fff' }}>
            {readyAlerts.map(a => (
              <div key={a.id} className="py-1">
                <div className="serif text-2xl font-bold">PLAT PRÊT — {a.table}</div>
                <div className="text-sm font-bold">À récupérer{a.by ? ` · pris par ${a.by}` : ''}</div>
                <button className="btn gold mt-3 w-full py-3 text-lg font-bold" onClick={() => dismissReady(a.id)}>
                  J&apos;arrive — arrêter l&apos;alarme
                </button>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="card mb-4 p-3 text-sm" style={{ borderColor: 'rgba(255,90,90,.5)' }}>
            Erreur de lecture : {error}
          </div>
        )}
        <PendingOps />
        {loading && <p className="mut">Chargement des commandes…</p>}

        {/* Nouvelle commande TOUJOURS montée (masquée hors onglet) : le
            panier en cours (plats, table, notes, serveuse) survit à un
            aller-retour dans Commandes / Liste paiement — avant, changer
            d'onglet démontait l'écran et perdait toute la commande en
            saisie. */}
        {can(staff?.role, 'o') && (
          <div style={{ display: tab === 'new' ? undefined : 'none' }} aria-hidden={tab !== 'new'}>
            <NewOrderTab onDone={() => goTab('orders')} onNavigate={goTab} search={topQ} onSearch={setTopQ} onCount={setCartCount} />
          </div>
        )}
        {tab === 'orders' && canTab('orders') && <OrdersTab />}
        {tab === 'paylist' && canTab('paylist') && <PayList />}
        {tab === 'kds' && can(staff?.role, 'k') && <KdsTab />}
        {tab === 'hist' && canTab('hist') && <HistoryTab />}
        {tab === 'stats' && can(staff?.role, 'a') && <StatsTab />}
        {tab === 'menu' && can(staff?.role, 'a') && <MenuTab />}
        {tab === 'stock' && can(staff?.role, 'm') && <StockTab />}
        {tab === 'kstock' && can(staff?.role, 'k') && <KitchenStockTab />}
        {tab === 'inventory' && can(staff?.role, 'm') && <InventoryTab />}
        {tab === 'qr' && can(staff?.role, 'a') && <QrTab />}
        {tab === 'delivery' && can(staff?.role, 'm') && <DeliveryTab />}
        {tab === 'closing' && can(staff?.role, 'm') && <ClosingTab ownerPhone="" />}
        {tab === 'accounting' && can(staff?.role, 'a') && <AccountingTab />}
        {tab === 'recipes' && can(staff?.role, 'a') && <RecipesTab />}
        {tab === 'reset' && can(staff?.role, 'a') && <ResetTab />}

        {/* Impression auto EN BAS (Eod, 28/11) : les boutons étaient en haut
            et poussaient les Menus hors de l'écran — le menu doit apparaître
            en entier sans défiler. */}
        <div className="rw-printstation mt-3">
          <PrintStation role={staff?.role || ''} />
        </div>

        {onBackToMenu && (
          <button className="btn mt-4" onClick={onBackToMenu}>
            <Icon name="back" size={14} /> Retour au menu client
          </button>
        )}
      </main>
        </div>
      </div>

      {/* Bouton « Menu » flottant (Eod, 05/12) : en bas de la Liste
          paiement (ou de n'importe quel onglet), un tap ramène au menu
          sans remonter en haut. En bas à GAUCHE : Lia est en bas à droite.
          Caché sur l'onglet Nouvelle commande lui-même, et pour les rôles
          qui n'ont pas le droit de commander (cuisine). */}
      {tab !== 'new' && can(staff?.role, 'o') && (
        <button
          type="button"
          className="btn gold rw-menu-btn"
          style={{ position: 'fixed', left: 14, bottom: 14, zIndex: 40, fontSize: '1.15rem', padding: '.8rem 1.2rem', boxShadow: '0 4px 18px rgba(0,0,0,.5)' }}
          onClick={() => { setTab('new'); window.scrollTo({ top: 0, behavior: 'smooth' }) }}
          aria-label="Retour au menu"
        >
          <Icon name="plate" size={18} /> Menu
        </button>
      )}

      {/* Barre du bas téléphone (Eod, 20/12) : comme l'image, navigation
          principale en bas, panier au centre. Le panneau commande de
          droite devient accessible par le bouton central. */}
      <nav className="rw-bottomnav" aria-label="Navigation téléphone">
        <button type="button" className={tab === firstTab ? 'on' : ''} onClick={() => { goTab(firstTab); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>
          <Icon name="plate" size={21} /><span>Accueil</span>
        </button>
        {canTab('orders') && (
        <button type="button" className={tab === 'orders' ? 'on' : ''} onClick={() => goTab('orders')}>
          <Icon name="box" size={21} /><span>Commandes</span>
          {openCount > 0 && <span className="rw-badge">{openCount}</span>}
        </button>
        )}
        <button type="button" className="rw-cartbtn" aria-label="Panier — ma commande" onClick={() => { goTab(canTab('new') ? 'new' : firstTab); setTimeout(() => document.getElementById('rw-cart')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80) }}>
          <span className="rw-cartbtn-ic"><Icon name="cart" size={21} />{cartCount > 0 && <span className="rw-badge">{cartCount}</span>}</span><span>Panier</span>
        </button>
        {canTab('paylist') && (
        <button type="button" className={tab === 'paylist' ? 'on' : ''} onClick={() => goTab('paylist')}>
          <Icon name="chart" size={21} /><span>Paiement</span>
          {payLinesCount > 0 && <span className="rw-badge">{payLinesCount}</span>}
        </button>
        )}
        <button type="button" className={moreOpen ? 'on' : ''} onClick={() => setMoreOpen(true)}>
          <Icon name="menu" size={21} /><span>Plus</span>
        </button>
      </nav>
      {/* Panneau latéral téléphone (Eod, 20/12) : la grille « Toutes
          les sections » n'était pas jolie — remplacée par un seul
          panneau qui glisse depuis la gauche, comme la barre de
          l'ordinateur : logo, liste verticale icônes + libellés,
          actif en vert doux, Verrouiller en bas. */}
      <div className={`rw-drawer-wrap${moreOpen ? ' open' : ''}`} aria-hidden={!moreOpen}>
        <div className="rw-drawer-back" onClick={() => setMoreOpen(false)} />
        <aside className="rw-drawer" role="dialog" aria-label="Menu des sections">
          <div className="rw-drawer-head">
            <button type="button" className="rw-drawer-logo" onClick={logout} disabled={busy} aria-label="Logo Ridwane — retour au choix Admin / Serveuse">
              <img src="/brand/logo.webp" alt="" width={46} height={46} />
              <span><b>Ridwane</b><small>RESTAURANT</small></span>
            </button>
            <button type="button" className="rw-drawer-close" aria-label="Retour" onClick={() => setMoreOpen(false)}>← Retour</button>
          </div>
          <nav className="rw-drawer-nav" aria-label="Sections">
            {visibleTabs.map(t => (
              <button key={t.key} type="button" className={tab === t.key ? 'on' : ''} onClick={() => { setTab(t.key); setMoreOpen(false); window.scrollTo({ top: 0 }) }}>
                <Icon name={ICONS[t.key]} size={21} />
                <span>{t.key === 'kds' ? 'Écran Cuisine' : t.key === 'menu' ? 'Menu' : t.label}</span>
                {tabCount(t.key) > 0 && <span className="rw-count">{tabCount(t.key)}</span>}
              </button>
            ))}
          </nav>
          <div className="rw-drawer-foot">
            <div className="rw-drawer-user">
              <b>{ROLE_LABEL[staff?.role] || 'Équipe'}</b>
              <small>{staff?.full_name || BRAND.n}</small>
            </div>
            <button type="button" className="rw-drawer-lock" onClick={logout} disabled={busy}>
              <Icon name="lock" size={20} /><span>Verrouiller</span>
            </button>
          </div>
        </aside>
      </div>

      {/* Assistant de la caisse : petit bouton flottant, on lui écrit ce
          qu'il doit remplir (inventaire, produits…), et on vérifie juste
          après dans l'onglet — les données s'y actualisent en temps réel. */}
      <AssistantChat onNavigate={goTab} />
    </div>
  )
}
