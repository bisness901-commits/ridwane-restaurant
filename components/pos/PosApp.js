'use client'

import { useEffect, useState } from 'react'
import Icon from '@/components/Icon'
import GlassNav from '@/components/GlassNav'
import { APP_ENTRY_STORAGE_KEY, BRAND, CLIENT_ORDERING, ROLE_LABEL, TABS, can } from '@/lib/config'
import { isCreditTable } from '@/lib/orders'
import { supabaseBrowser } from '@/lib/supabase/browser'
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
import FloorPlan3D from './FloorPlan3D'
import CreditTab from './CreditTab'
import DeliveryTab from './DeliveryTab'
import ClosingTab from './ClosingTab'
import AccountingTab from './AccountingTab'
import RecipesTab from './RecipesTab'
import SyncBadge from './SyncBadge'
import { snapshotAge } from '@/lib/offline/cache'

const ICONS = { new: 'plate', orders: 'chef', paylist: 'chart', kds: 'flame', hist: 'clock', stats: 'chart', menu: 'box', qr: 'qr', stock: 'box', kstock: 'chef', inventory: 'box', salle3d: 'box', credit: 'clock', delivery: 'chef', closing: 'chart', accounting: 'chart', recipes: 'box' }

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
  const { staff, orders, menu, tables, loading, error, readyAlerts, dismissReady, lowStock, pendingCount, offlineSince } = usePos()
  const [tab, setTab] = useState('orders')
  const [busy, setBusy] = useState(false)
  const [displayMode, setDisplayMode] = useState('auto')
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
  // Les commandes à crédit (Moc, Vh, Br) ne comptent pas : elles se paient
  // dans l'onglet Crédit, en fin de mois.
  const payLinesCount = orders
    .filter(o => !o.closed && o.st !== 'Annulé' && !isCreditTable(tables, o.tableCode))
    .reduce((n, o) => n + (o.items || []).reduce((a, i) => a + Math.max(0, i.qty - (i.paidQty || 0)), 0), 0)

  const onlineOrders = orders.filter(o => o.channel === 'online' && !o.closed)

  const logout = async () => {
    setBusy(true)
    try {
      sessionStorage.removeItem(APP_ENTRY_STORAGE_KEY)
    } catch {}
    await supabaseBrowser()?.auth.signOut()
    window.location.href = '/'
  }

  return (
    <div className="min-h-dvh" data-display={displayMode}>
      <header className="bar sticky top-0 z-20" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        {/* Pleine largeur (Eod, 05/12) : le contenu était centré en
            max-w-6xl (1152 px) avec des marges sombres de chaque côté —
            le menu ne « prenait pas tout » l'écran. Plus de max-width ici
            ni sur <main> : le POS utilise toute la largeur du Primax. */}
        <div className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            {/* Logo = verrouillage discret (Eod, 24/11) : un tap sur le logo
                déconnecte et ramène à l'écran des profils, pour changer de
                profil sans que les serveuses connaissent le bouton. Il n'y a
                plus de bouton « Verrouiller » visible nulle part (ni en-tête,
                ni menu ⋮). */}
            <button
              type="button"
              onClick={logout}
              disabled={busy}
              className="gt flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl"
              style={{ border: '1px solid var(--gold)', background: 'rgba(217,180,63,.08)' }}
              aria-label="Verrouiller — changer de profil"
            >
              <img src="/brand/logo.jpg" alt="Logo Ridwane Restaurant" width={44} height={44} className="h-11 w-11 rounded-xl object-contain" />
            </button>
            <div>
              <div className="serif text-xl font-bold leading-tight">
                {BRAND.n} <span className="gt text-lg">{BRAND.ar}</span>
              </div>
              <div className="mut text-xs">
                ● {ROLE_LABEL[staff?.role] || 'Équipe'} · {staff?.full_name || ''}
              </div>
            </div>
          </div>
          {/* Onglets DANS le header (Eod, 05/12) : ils étaient dans une
              2e rangée sous le header et disparaissaient en défilant — la
              serveuse devait remonter en haut pour changer d'onglet. Ici,
              dans le header fixe, ils restent toujours visibles ; la barre
              défile horizontalement (‹ ›) si elle dépasse. Les boutons
              « Nouveau dossier » et « Sauvegarder maintenant » ont été
              retirés (Eod, 05/12) : la sauvegarde auto (toutes les 5 min)
              continue sans eux. Moindre privilège : on n'affiche QUE les
              onglets autorisés (les données restent de toute façon
              protégées par la RLS : cacher l'onglet est un confort, pas
              la sécurité). */}
          <GlassNav
            className="min-w-0 flex-1"
            ariaLabel="Sections"
            value={tab}
            onChange={setTab}
            items={TABS.filter(t => can(staff?.role, t.level) && (t.key !== 'qr' || CLIENT_ORDERING)).map(t => ({
              id: t.key,
              label:
                t.label +
                (t.key === 'orders' && openCount ? ` (${openCount})` : '') +
                (t.key === 'paylist' && payLinesCount ? ` (${payLinesCount})` : '') +
                (t.key === 'menu' ? ` (${menu.length})` : ''),
              icon: <Icon name={ICONS[t.key]} size={15} />,
            }))}
          />
          {/* Côté serveuse (Eod, 05/12) : plus QUE les pastilles de statut
              (hors-ligne / en attente). Les boutons « Arabe », « Écran » et
              « Actualiser » ont été retirés du header — l'appli reste en
              français, le mode d'affichage enregistré reste appliqué, et
              l'actualisation est automatique (toutes les 2 s). Plus de
              bouton « Verrouiller » visible : on verrouille en tapant sur
              le logo, en haut à gauche. */}
          {staff?.role === 'serveur' ? (
            <div className="flex items-center gap-2">
              {/* Commandes hors-ligne en attente (Eod, 04/12) : la serveuse
                  voit tout de suite combien de ses commandes n'ont pas
                  encore été envoyées. */}
              {offlineSince !== null && (
                <span className="rounded-full px-2 py-1 text-xs font-bold" style={{ background: 'rgba(255,179,71,.15)', color: '#ffb347', border: '1px solid #ffb347' }}>
                  ● Hors-ligne — données de {snapshotAge(offlineSince).hhmm}
                </span>
              )}
              {pendingCount > 0 && (
                <span className="rounded-full px-2 py-1 text-xs font-bold" style={{ background: 'rgba(255,179,71,.15)', color: '#ffb347', border: '1px solid #ffb347' }}>
                  ● {pendingCount} en attente
                </span>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <SyncBadge pendingCount={pendingCount} offlineSince={offlineSince} />
            </div>
          )}
        </div>
      </header>

      <main className="w-full p-3 sm:p-5">
        {/* Alerte stock cuisine (SQL 21) : un article sous son seuil
            s'affiche en rouge en haut, sur TOUS les profils. « Voir le
            stock » n'apparaît que pour ceux qui ont l'onglet Stock Cuisine
            (admin, gérant, cuisine) — pour les serveuses, juste le message. */}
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
        {loading && <p className="mut">Chargement des commandes…</p>}

        {tab === 'new' && can(staff?.role, 'o') && <NewOrderTab onDone={() => setTab('orders')} onNavigate={setTab} />}
        {tab === 'orders' && <OrdersTab />}
        {tab === 'paylist' && <PayList />}
        {tab === 'kds' && can(staff?.role, 'k') && <KdsTab />}
        {tab === 'hist' && <HistoryTab />}
        {tab === 'stats' && can(staff?.role, 'a') && <StatsTab />}
        {tab === 'menu' && can(staff?.role, 'a') && <MenuTab />}
        {tab === 'stock' && can(staff?.role, 'm') && <StockTab />}
        {tab === 'kstock' && can(staff?.role, 'k') && <KitchenStockTab />}
        {tab === 'inventory' && can(staff?.role, 'm') && <InventoryTab />}
        {tab === 'qr' && can(staff?.role, 'a') && <QrTab />}
        {tab === 'salle3d' && can(staff?.role, 'm') && <FloorPlan3D />}
        {tab === 'credit' && can(staff?.role, 'm') && <CreditTab />}
        {tab === 'delivery' && can(staff?.role, 'm') && <DeliveryTab />}
        {tab === 'closing' && can(staff?.role, 'm') && <ClosingTab ownerPhone="" />}
        {tab === 'accounting' && can(staff?.role, 'a') && <AccountingTab />}
        {tab === 'recipes' && can(staff?.role, 'a') && <RecipesTab />}

        {/* Impression auto EN BAS (Eod, 28/11) : les boutons étaient en haut
            et poussaient les Menus hors de l'écran — le menu doit apparaître
            en entier sans défiler. */}
        <div className="mt-3">
          <PrintStation />
        </div>

        {onBackToMenu && (
          <button className="btn mt-4" onClick={onBackToMenu}>
            <Icon name="back" size={14} /> Retour au menu client
          </button>
        )}
      </main>

      {/* Bouton « Menu » flottant (Eod, 05/12) : en bas de la Liste
          paiement (ou de n'importe quel onglet), un tap ramène au menu
          sans remonter en haut. En bas à GAUCHE : Lia est en bas à droite.
          Caché sur l'onglet Nouvelle commande lui-même, et pour les rôles
          qui n'ont pas le droit de commander (cuisine). */}
      {tab !== 'new' && can(staff?.role, 'o') && (
        <button
          type="button"
          className="btn gold"
          style={{ position: 'fixed', left: 14, bottom: 14, zIndex: 40, fontSize: '1.15rem', padding: '.8rem 1.2rem', boxShadow: '0 4px 18px rgba(0,0,0,.5)' }}
          onClick={() => { setTab('new'); window.scrollTo({ top: 0, behavior: 'smooth' }) }}
          aria-label="Retour au menu"
        >
          <Icon name="plate" size={18} /> Menu
        </button>
      )}

      {/* Assistant de la caisse : petit bouton flottant, on lui écrit ce
          qu'il doit remplir (inventaire, produits…), et on vérifie juste
          après dans l'onglet — les données s'y actualisent en temps réel. */}
      <AssistantChat onNavigate={setTab} />
    </div>
  )
}
