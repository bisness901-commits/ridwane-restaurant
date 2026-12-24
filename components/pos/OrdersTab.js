'use client'

import { useEffect, useMemo, useState } from 'react'
import Icon from '@/components/Icon'
import GlassNav from '@/components/GlassNav'
import { CATEGORIES, M, OP_LABEL, ST_NEXT, TAKEAWAY_CHOICE_IDS, TAKEAWAY_ENABLED, TAKEAWAY_PRICE, can, currentPeriod, dt, effUnitPrice, formulaForDish, hm, hmDay, isRecapOrder, isTakeawayNote, nouakchottDayKey, periodOf, serviceDayKey, ticketNo, tot, paid, rest } from '@/lib/config'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import PayDialog from './PayDialog'
import FormulaChoiceDialog from './FormulaChoiceDialog'
import { reprintOrder } from './PrintStation'

const safeImg = u => (typeof u === 'string' && /^(https?:\/\/|data:image\/)/i.test(u) ? u : '')

/** Période Matin/Soir qui bascule seule à 7 h / 16 h si l'écran reste
 *  ouvert (20/12) : à 3 h on est encore dans le soir de la veille
 *  (trou 2h-7h classé soir de la veille, lib/config.js). */
function useAutoPeriod() {
  const [period, setPeriod] = useState(currentPeriod)
  useEffect(() => {
    let last = currentPeriod()
    const id = setInterval(() => {
      const now = currentPeriod()
      if (now !== last) { last = now; setPeriod(now) }
    }, 30000)
    return () => clearInterval(id)
  }, [])
  return [period, setPeriod]
}

/** Paiements gardés en file hors-ligne (Eod, 05/12, phase 1) : ils
 *  partent seuls dès que le réseau revient, sans jamais se doubler
 *  (SQL 35, client_ref). Un paiement en conflit a déjà été payé
 *  ailleurs entre-temps : il ne partira jamais — l'utilisateur
 *  l'abandonne ici après vérification (bouton « Abandonner »,
 *  conflit uniquement). Affichée en haut de l'onglet Commandes,
 *  comme les commandes en attente. */
function PendingPaymentsSection({ pendingPayments, retryPending, abandonPending }) {
  const [busy, setBusy] = useState(false)
  const [abandoning, setAbandoning] = useState(null)
  return (
    <section className="card mb-3 space-y-2 p-3" style={{ borderColor: '#ffb347' }}>
      <div className="flex items-center justify-between gap-2">
        <b className="text-base">● Paiements en attente d’envoi ({pendingPayments.length})</b>
        <button
          type="button"
          className="btn sm gold"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await retryPending()
            } finally {
              setBusy(false)
            }
          }}
        >
          Renvoyer maintenant
        </button>
      </div>
      <p className="mut text-xs">Paiements gardés sans réseau : ils partent seuls dès que le réseau revient, sans jamais se doubler. Un paiement en conflit a déjà été payé ailleurs : vérifiez, puis abandonnez-le.</p>
      {/* Liste défilante : avec beaucoup de paiements en file (longue
          coupure), la section ne pousse pas tout l'onglet vers le bas. */}
      <div className="max-h-64 space-y-2 overflow-y-auto">
      {pendingPayments.map(e => {
        const p = e.payload || {}
        const items = p.items || []
        const pays = p.payments || []
        const total = pays.reduce((a, x) => a + Number(x.amount || 0), 0)
        return (
          <div key={e.client_ref} className="bd flex justify-between gap-2 border-t pt-2 text-sm">
            <span>
              <b>{p.tableLabel || p.tableCode}</b> · {hm(e.created_at)}
              <span className="mut"> — {items.map(i => `${i.qty}× ${i.name}${i.takeaway ? ' (Importé)' : ''}`).join(', ')}</span>
              <span className="mut"> — {pays.map(x => `${OP_LABEL[x.method] || x.method} ${M(x.amount)}`).join(' + ')}</span>
              {e.conflict ? <b style={{ color: '#ff6b6b' }}> · Conflit : {e.conflictDetail || 'déjà payé ailleurs'}</b> : null}
            </span>
            <span className="flex shrink-0 items-start gap-2">
              <b className="whitespace-nowrap">{M(total)}</b>
              {e.conflict ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={abandoning === e.client_ref}
                  onClick={async () => {
                    if (!window.confirm('Abandonner ce paiement ? L’article a déjà été payé ailleurs : ce paiement ne partira jamais.')) return
                    setAbandoning(e.client_ref)
                    try {
                      await abandonPending(e.client_ref)
                    } finally {
                      setAbandoning(null)
                    }
                  }}
                >
                  Abandonner
                </button>
              ) : null}
            </span>
          </div>
        )
      })}
      </div>
    </section>
  )
}

/** Mutations gardées en file hors-ligne (Eod, 05/12, phase 3) : elles
 *  partent seules dès que le réseau revient (statuts et quantités
 *  absolues, suppressions par id, inserts dédupliqués par client_ref
 *  — SQL 36). Affichée en haut de l'onglet Commandes, comme les
 *  commandes et les paiements en attente. « Abandonner » retire la
 *  mutation de la file (la modification n'aura pas lieu — on peut la
 *  refaire ensuite). */
const MUTATION_LABEL = {
  status: 'Statut', item_qty: 'Quantité', cancel_order: 'Annulation',
  close_order: 'Clôture', move_order: 'Déplacement',
  reassign_order: 'Changement de serveuse', set_note: 'Description',
  expense: 'Dépense', expense_delete: 'Suppression de la dépense',
  dish_save: 'Plat', dish_toggle: 'Disponibilité du plat',
  dish_delete: 'Suppression du plat'
}
function PendingMutationsSection({ pendingMutations, orders, menu, retryPending, abandonPending }) {
  const [busy, setBusy] = useState(false)
  const [abandoning, setAbandoning] = useState(null)
  const orderOf = id => (orders || []).find(o => o.id === id)
  const describe = e => {
    const p = e.payload || {}
    switch (e.kind) {
      case 'status': {
        const o = orderOf(p.orderId)
        return `Statut → ${p.status}${o ? ' · ' + (o.tableLabel || o.tableCode) : ''}`
      }
      case 'item_qty': {
        let name = null
        let table = null
        for (const o of orders || []) {
          const it = (o.items || []).find(i => i.id === p.itemId)
          if (it) { name = it.name; table = o.tableLabel || o.tableCode; break }
        }
        return `Quantité → ${p.qty}${name ? ' · ' + name : ''}${table ? ' · ' + table : ''}`
      }
      case 'cancel_order': {
        const o = orderOf(p.orderId)
        return `Annulation${o ? ' · ' + (o.tableLabel || o.tableCode) : ''}`
      }
      case 'close_order': {
        const o = orderOf(p.orderId)
        return `Clôture${o ? ' · ' + (o.tableLabel || o.tableCode) : ''}`
      }
      case 'move_order': {
        const o = orderOf(p.orderId)
        return `Déplacement → ${p.tableLabel || p.tableCode}${o ? ' · ' + (o.tableLabel || o.tableCode) : ''}`
      }
      case 'reassign_order': {
        const o = orderOf(p.orderId)
        return `Serveuse → ${p.byName || ''}${o ? ' · ' + (o.tableLabel || o.tableCode) : ''}`
      }
      case 'set_note': {
        const o = orderOf(p.orderId)
        return `Description : « ${String(p.note || '').slice(0, 40)} »${o ? ' · ' + (o.tableLabel || o.tableCode) : ''}`
      }
      case 'expense': return `Dépense ${p.label || ''} · ${M(Number(p.amount || 0))}`
      case 'expense_delete': return 'Suppression de la dépense'
      case 'dish_save': return `Plat ${p.name || ''} · ${M(Number(p.price || 0))}${p.needsPhoto ? ' · photo à envoyer' : ''}`
      case 'dish_toggle': {
        const d = (menu || []).find(m => m.id === p.dishId)
        return `Plat ${d ? d.name : ''} → ${p.isAvailable ? 'disponible' : 'indisponible'}`
      }
      case 'dish_delete': {
        const d = (menu || []).find(m => m.id === p.dishId)
        return `Suppression du plat ${d ? d.name : ''}`
      }
      default: return e.kind
    }
  }
  return (
    <section className="card mb-3 space-y-2 p-3" style={{ borderColor: '#ffb347' }}>
      <div className="flex items-center justify-between gap-2">
        <b className="text-base">● Modifications en attente d’envoi ({pendingMutations.length})</b>
        <button
          type="button"
          className="btn sm gold"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await retryPending()
            } finally {
              setBusy(false)
            }
          }}
        >
          Renvoyer maintenant
        </button>
      </div>
      <p className="mut text-xs">Modifications gardées sans réseau : elles partent seules dès que le réseau revient. Abandonner une modification l’annule (elle n’aura pas lieu).</p>
      <div className="max-h-64 space-y-2 overflow-y-auto">
      {pendingMutations.map(e => (
        <div key={e.client_ref} className="bd flex justify-between gap-2 border-t pt-2 text-sm">
          <span>
            <b>{MUTATION_LABEL[e.kind] || e.kind}</b> · {hm(e.created_at)}
            <span className="mut"> — {describe(e)}</span>
            {e.tries > 0 ? <span className="mut"> · {e.tries} essai{e.tries > 1 ? 's' : ''}</span> : null}
          </span>
          <button
            type="button"
            className="btn sm shrink-0"
            disabled={abandoning === e.client_ref}
            onClick={async () => {
              if (!window.confirm('Abandonner cette modification ? Elle n’aura pas lieu.')) return
              setAbandoning(e.client_ref)
              try {
                await abandonPending(e.client_ref)
              } finally {
                setAbandoning(null)
              }
            }}
          >
            Abandonner
          </button>
        </div>
      ))}
      </div>
    </section>
  )
}

export function OrderLines({ items }) {
  return (
    <div className="space-y-0.5">
      {items.map(i => {
        const paidQ = i.paidQty || 0
        return (
          <div key={i.id} className="flex justify-between gap-2 text-sm">
            <span>
              {i.qty}× {i.name}
              {i.note && <i className="mut"> ({i.note})</i>}
              {paidQ >= i.qty ? (
                <b style={{ color: '#4cc38a' }}> · Payé</b>
              ) : paidQ > 0 ? (
                <b style={{ color: '#ffb347' }}> · Payé {paidQ}/{i.qty}</b>
              ) : null}
            </span>
            <span className="whitespace-nowrap">{M(i.qty * effUnitPrice(i))}</span>
          </div>
        )
      })}
    </div>
  )
}

export default function OrdersTab() {
  const { orders, menu, staff, isAdmin, setStatus, removeOrder, moveOrder, reassignOrder, setOrderNote, addItems, tables, closeOrder, pendingOrders, pendingPayments, pendingMutations, retryPending, abandonPending } = usePos()
  // Fenêtres Paiement / Ajouter / Modifier : on ne garde que l'ID, la
  // commande est redérivée à chaque rendu depuis `orders` à jour —
  // avant, la fenêtre travaillait sur la photo figée à l'ouverture
  // (articles payés ailleurs, quantités changées, commande fermée ou
  // annulée entre-temps restaient invisibles dedans).
  const [payOrderId, setPayOrderId] = useState(null)
  const [editOrderId, setEditOrderId] = useState(null)
  const [addOrderId, setAddOrderId] = useState(null)
  const liveOf = id => (id ? orders.find(o => o.id === id) || null : null)
  const payOrder = liveOf(payOrderId)
  const editOrder = liveOf(editOrderId)
  const addOrder = liveOf(addOrderId)
  const goneOrClosed = o => !o || o.closed || o.status === 'annule'
  // Commande fermée / annulée / disparue (ou soldée, pour le paiement) :
  // la fenêtre se ferme d'elle-même au lieu d'agir sur une commande morte.
  useEffect(() => {
    if (payOrderId && (goneOrClosed(payOrder) || isRecapOrder(payOrder) || rest(payOrder) <= 0)) setPayOrderId(null)
    if (addOrderId && goneOrClosed(addOrder)) setAddOrderId(null)
    if (editOrderId && goneOrClosed(editOrder)) setEditOrderId(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orders, payOrderId, addOrderId, editOrderId])
  const [view, setView] = useState('cards') // 'cards' | 'list'
  // Équipes matin / soir (Eod, 26/11) : les équipes du matin (7h-16h) et
  // du soir (16h-2h du matin, Eod 30/11) ne sont pas les mêmes — chaque
  // équipe ne voit que ses commandes. RÈGLE Eod 30/11 : une commande est
  // classée sur son HEURE D'OUVERTURE et ne change JAMAIS de période —
  // S1 matin reste matin, S1 soir reste soir, on ne mélange jamais (le
  // matin et soir séparés). Heures UTC (Nouakchott = GMT) :
  // le Primax est 1h en avance, getHours() local décalerait la coupure.
  // Par défaut, la période en cours selon l'heure.
  const [period, setPeriod] = useAutoPeriod()
  void menu

  const canPay = can(staff?.role, 'o') // serveur, gérant, admin
  // Commandes OUVERTES (27/11) : une commande ouverte reste visible tant
  // qu'elle n'est pas payée, même si elle a été ouverte un jour précédent
  // — sinon elle continue d'absorber les nouvelles commandes de sa table
  // (fusion par table) tout en étant invisible et impayable (CD-0257,
  // Table 1, ouverte le 26/11, 102 articles le 27/11). Les commandes
  // CLÔTURÉES, elles, ne se voient que le jour de leur ouverture (règle
  // d'Eod 24/11) — les anciennes restent dans Historique → « Tout (30 j) ».
  const openAll = orders.filter(o => !o.closed && o.status !== 'annule')
  // Matin 7h-16h / Soir 16h-2h, trou 2h-7h = soir de la veille
  // (periodOf, lib/config.js — même règle partout).
  const openMatin = openAll.filter(o => periodOf(o.t) === 'matin')
  const openSoir = openAll.filter(o => periodOf(o.t) === 'soir')
  const open = period === 'matin' ? openMatin : openSoir
  // Récap restée ouverte (impression ratée) : visible ici pour la
  // réimprimer/annuler, mais NON payable et hors compteur Liste paiement.
  const payLinesCount = open.filter(o => !isRecapOrder(o)).reduce(
    (n, o) => n + (o.items || []).reduce((a, i) => a + Math.max(0, i.qty - (i.paidQty || 0)), 0),
    0
  )

  if (!openAll.length && !pendingOrders.length && !pendingPayments.length && !pendingMutations.length) return <p className="mut">Aucune commande en cours.</p>

  return (
    <>
      {/* Commandes en file hors-ligne (Eod, 04/12) : visibles tant
          qu'elles ne sont pas parties. */}
      {pendingOrders.length > 0 && (
        <section className="card mb-3 flex items-center justify-between gap-2 p-3" style={{ borderColor: '#ffb347' }}>
          <span className="text-sm"><b>● Hors-ligne : {pendingOrders.length} commande{pendingOrders.length > 1 ? 's' : ''} en attente d’envoi</b> — déjà dans la liste ci-dessous, payables sans réseau, elles partiront seules au retour du réseau.</span>
          <button type="button" className="btn sm gold shrink-0" onClick={() => retryPending()}>Renvoyer maintenant</button>
        </section>
      )}
      {/* Paiements en file hors-ligne (Eod, 05/12, phase 1) : visibles
          tant qu'ils ne sont pas partis, conflits compris. */}
      {pendingPayments.length > 0 && <PendingPaymentsSection pendingPayments={pendingPayments} retryPending={retryPending} abandonPending={abandonPending} />}
      {pendingMutations.length > 0 && <PendingMutationsSection pendingMutations={pendingMutations} orders={orders} menu={menu} retryPending={retryPending} abandonPending={abandonPending} />}
      {/* Filtre Matin / Soir (Eod, 26/11) : on ne voit que les commandes
          de son équipe. Le compteur indique combien il y en a par période. */}
      <div className="mb-3 flex flex-wrap gap-2">
        <button type="button" className={'btn ' + (period === 'matin' ? 'on' : '')} onClick={() => setPeriod('matin')}>
          Matin (7h-16h) · {openMatin.length}
        </button>
        <button type="button" className={'btn ' + (period === 'soir' ? 'on' : '')} onClick={() => setPeriod('soir')}>
          Soir (16h-2h) · {openSoir.length}
        </button>
      </div>
      <GlassNav
        className="mb-3"
        ariaLabel="Vue des commandes"
        value={view}
        onChange={setView}
        items={[
          { id: 'cards', label: 'Commandes (' + open.length + ')' },
          { id: 'list', label: 'Liste paiement (' + payLinesCount + ')' },
        ]}
      />
      {view === 'list' ? (
        <PayList period={period} onPeriodChange={setPeriod} />
      ) : (
      <div className="pos-cards-grid grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {open.length ? open.map(o => {
          const recap = isRecapOrder(o)
          const r = rest(o)
          const nextLabel = ST_NEXT[Math.min(ST_NEXT.indexOf(o.st) + 1, 2)]
          return (
            <article key={o.id} className="card rw-order-card space-y-1 p-3 text-sm">
              <div className="flex items-baseline justify-between">
                <b className="serif text-base">{o.table}</b>
                <span className="mut text-xs">
                  {hmDay(o.t)} · {o.pendingCode || ticketNo(o)}
                </span>
              </div>
              {o.by ? <div className="mut text-xs">Pris par {o.by}</div> : null}
              {o.pendingLocal ? <div className="text-xs font-bold" style={{ color: '#ffb347' }}>● Hors-ligne — en attente d’envoi</div> : null}
              {o.note ? <div className="text-xs italic">« {o.note} »</div> : null}
              {recap ? <div className="text-xs font-bold" style={{ color: '#ffb347' }}>Ticket récap — non payable, à réimprimer ou annuler</div> : null}
              <OrderLines items={o.items} />
              <div className="bd flex justify-between border-t pt-1 font-bold">
                <span>Total</span>
                <span className="gt">{M(o.subtotal)}</span>
              </div>
              <div className={'flex justify-between ' + (r > 0 ? 'text-red-300' : 'text-emerald-400')}>
                <span>{'Payé ' + M(paid(o))}</span>
                <span>{r > 0 ? 'Reste ' + M(r) : 'Soldé'}</span>
              </div>
              <div className="rw-order-actions grid grid-cols-4 gap-2 pt-2">
                <button className="btn col-span-2" disabled={!!o.pendingCode} title={o.pendingCode ? 'Disponible après la synchro' : undefined} onClick={() => setStatus(o.id, nextLabel)}>
                  {o.st} ›
                </button>
                <button className="btn" disabled={!!o.pendingCode} onClick={() => reprintOrder(o.id)} aria-label={'Réimprimer le bon ' + o.table} title="Réimprimer le bon">
                  <Icon name="printer" size={14} />
                </button>
                {canPay && (
                  <button
                    className={'rw-pay btn ' + (r > 0 && !recap ? 'gold' : 'opacity-50')}
                    onClick={() => setPayOrderId(o.id)}
                    disabled={r <= 0 || recap}
                  >
                    Payer
                  </button>
                )}
                {canPay && (
                  <button
                    className="btn"
                    disabled={!!o.pendingCode}
                    onClick={() => setEditOrderId(o.id)}
                    aria-label={'Modifier ' + o.table}
                    title="Changer de table / imprimer"
                  >
                    <Icon name="pencil" size={14} />
                  </button>
                )}
              </div>
              {canPay && !recap && (
                <button className="btn gold rw-order-add mt-2 w-full" onClick={() => setAddOrderId(o.id)}>
                  <Icon name="plus" size={14} /> Ajouter des produits
                </button>
              )}
              {(isAdmin || staff?.role === 'gerant') && (
                <button
                  className="btn red w-full"
                  onClick={() => {
                    if (confirm('Annuler la commande ' + (o.pendingCode || ticketNo(o)) + ' ? Elle passera en statut Annulé (pas de suppression définitive, même si elle est déjà payée).')) removeOrder(o.id)
                  }}
                >
                  <Icon name="trash" size={13} /> Annuler
                </button>
              )}
            </article>
          )
        }) : (
          <p className="mut">Aucune commande {period === 'matin' ? 'du matin (7h-16h)' : 'du soir (16h-2h)'}.</p>
        )}
      </div>
      )}

      {payOrder && !goneOrClosed(payOrder) && rest(payOrder) > 0 && <PayDialog key={payOrder.id} order={payOrder} onClose={() => setPayOrderId(null)} />}
      {editOrder && !goneOrClosed(editOrder) && (
        <MoveDialog key={editOrder.id} order={editOrder} onClose={() => setEditOrderId(null)} onMove={moveOrder} onReassign={reassignOrder} onSetNote={setOrderNote} />
      )}
      {addOrder && !goneOrClosed(addOrder) && (
        <AddItemsDialog key={addOrder.id} order={addOrder} onClose={() => setAddOrderId(null)} onAdd={addItems} />
      )}
    </>
  )
}

// Moyens de paiement (codes base) : espèces = vert, mobile money = jaune.
const MOBILE_METHODS = ['bankily', 'masrivi', 'sedad', 'click']
const METHOD_LABEL = { especes: 'espèces', bankily: 'Bankily', masrivi: 'Masrvi', sedad: 'Sedad', click: 'Click' }

/** Liste de paiement rapide : TOUS les produits des commandes en cours,
 *  groupés par serveuse (par serveuse), comme le « Top des ventes » —
 *  nom à gauche, bouton à droite de chaque ligne. Une ligne = UN produit
 *  (une ligne de 3 unités = 3 lignes séparées). Couleur du bouton :
 *  ROUGE = pas encore payé (« Payer »), VERT = payé en espèces (« Payé »),
 *  JAUNE = payé par mobile money (« Payé »). Les produits payés restent
 *  visibles (ils ne disparaissent plus). Une touche sur un bouton rouge
 *  paie ce produit avec le moyen choisi — chacun paie les siens.
 *  Autonome (lit les commandes elle-même) : utilisée par l'onglet
 *  « Liste paiement » de la navigation principale et par la bascule
 *  « Liste paiement » dans l'onglet Commandes. Chaque nouvelle commande
 *  apparaît ici dès qu'elle est lancée (actualisation auto). */
export function PayList({ period: periodProp, onPeriodChange }) {
  const { orders, staff, tables, isAdmin, removeOrder, setItemQty } = usePos()
  const [quickPay, setQuickPay] = useState(null)
  // Fenêtre paiement rapide : ligne redérivée de la commande à jour
  // (par orderId + itemId) — prix/quantité actuels, et fermeture si la
  // commande est fermée/annulée/disparue ou le produit déjà payé
  // ailleurs entre-temps.
  const quickOrder = quickPay ? orders.find(o => o.id === quickPay.orderId) || null : null
  const quickItem = quickOrder ? (quickOrder.items || []).find(i => i.id === quickPay.itemId) || null : null
  const quickLine =
    quickPay && quickOrder && quickItem && !quickOrder.closed && quickOrder.status !== 'annule' && (quickItem.paidQty || 0) < quickItem.qty
      ? { ...quickPay, name: quickItem.name, price: quickItem.price, qty: quickItem.qty, table: quickOrder.table, by: quickOrder.by || quickPay.by, takeawayNote: isTakeawayNote(quickItem.note) }
      : null
  useEffect(() => {
    if (quickPay && !quickLine) setQuickPay(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orders, quickPay])
  // Équipes matin / soir (Eod, 26/11) : contrôlée par l'onglet Commandes
  // quand elle est dedans (periodProp), sinon son propre filtre ici
  // (onglet Liste paiement seul) — par défaut la période en cours.
  const [periodSelf, setPeriodSelf] = useAutoPeriod()
  const period = periodProp || periodSelf
  const setPeriod = onPeriodChange || setPeriodSelf
  const canPay = can(staff?.role, 'o') // serveur, gérant, admin
  const todayStr = nouakchottDayKey(Date.now())
  // Équipes matin / soir (Eod, 26/11) : quand une période est donnée, on
  // ne montre que ses commandes (matin 7h-16h, soir 16h-2h, trou 2h-7h =
  // soir de la veille — periodOf, classé sur l'ouverture, jamais mélangé).
  const inPeriod = o => !period || periodOf(o.t) === period
  // Commandes OUVERTES (27/11) : une commande ouverte reste visible tant
  // qu'elle n'est pas payée, même si elle a été ouverte un jour précédent
  // (CD-0257, Table 1, ouverte le 26/11 — sinon ses articles sont
  // Plus anciennes d'abord : l'ordre des commandes, comme sur les notes.
  // Récap restée ouverte : invisible ici et non payable (ce n'est pas une
  // vente) — elle se réimprime/annule depuis Commandes ou Statistiques.
  const open = orders.filter(o => !o.closed && o.status !== 'annule' && !isRecapOrder(o) && inPeriod(o)).sort((a, b) => a.t - b.t)
  // Commandes payées du service en cours : clôturées, ouvertes pendant le
  // jour de service courant (après minuit, le soir de la veille reste le
  // service en cours jusqu'à 7h) et dans la période affichée.
  // Règle d'Eod (24/11) : une commande d'un service précédent, même payée
  // aujourd'hui, n'apparaît plus — elle ne se voit que dans Historique
  // → « Tout (30 j) ».
  const serviceToday = serviceDayKey(Date.now())
  const paidToday = orders.filter(o => o.closed && o.status !== 'annule' && !isRecapOrder(o) && serviceDayKey(o.t) === serviceToday && inPeriod(o)).sort((a, b) => a.t - b.t)
  const openMatinCount = orders.filter(o => !o.closed && o.status !== 'annule' && !isRecapOrder(o) && periodOf(o.t) === 'matin').length
  const openSoirCount = orders.filter(o => !o.closed && o.status !== 'annule' && !isRecapOrder(o) && periodOf(o.t) === 'soir').length

  // Lignes par unité, avec le moyen de chaque unité payée (SQL 18 ; pour
  // les unités payées avant : jaune si tous les paiements de la commande
  // sont en mobile money, sinon vert).
  const buildLines = list => {
    const lines = []
    for (const o of list) {
      for (const i of o.items || []) {
        for (let u = 0; u < i.qty; u++) {
          const paid = u < (i.paidQty || 0)
          let method = null
          if (paid) {
            method = (i.paidMethods && i.paidMethods[u]) || null
            if (!method) {
              const pays = o.pays || []
              method = pays.length && pays.every(p => p.op !== 'Espèces') ? 'bankily' : 'especes'
            }
          }
          lines.push({ orderId: o.id, orderNo: o.no, pendingCode: o.pendingCode || null, pendingLocal: !!o.pendingLocal, itemId: i.id, unit: u, name: i.name, table: o.table, by: o.by || 'Équipe', price: i.price, qty: i.qty, paid, method, day: nouakchottDayKey(o.t) === todayStr ? null : dt(o.t), takeaway: paid && !!(i.takeawayFlags && i.takeawayFlags[u]), takeawayNote: isTakeawayNote(i.note) })
        }
      }
    }
    return lines
  }
  const serveuseRank = n => (n === 'Serveuse 1' ? 0 : 1)
  const groupLines = lines => {
    const byServeuse = {}
    for (const l of lines) (byServeuse[l.by] ||= []).push(l)
    const serveuses = Object.keys(byServeuse).sort((a, b) => serveuseRank(a) - serveuseRank(b) || a.localeCompare(b, 'fr'))
    return { byServeuse, serveuses }
  }
  const openGroups = groupLines(buildLines(open))
  const paidGroups = groupLines(buildLines(paidToday))

  // Une ligne = UN produit (une unité). Côté payé, la ligne montre
  // « Payé » ; côté ouvert, un bouton « Payer » rouge. Le n° CD- ne
  // s'affiche que côté payé (comme avant).
  const unitLine = (l, showNo) => (
    <div
      key={l.orderId + ':' + l.itemId + ':' + l.unit}
      className="bd flex items-center justify-between gap-2 border-b pb-2 last:border-0 last:pb-0"
    >
      <div className="min-w-0">
        <div className="rw-pay-name truncate text-sm font-bold">{l.name}</div>
        <div className="mut text-xs">
          {l.day ? l.day + ' · ' : ''}{l.table} ·{' '}
          {l.paid
            ? 'Payé ' + (l.method === 'especes' ? 'en espèces' : 'par ' + (METHOD_LABEL[l.method] || 'mobile money')) + (l.takeaway || l.takeawayNote ? ' · Importé' : '') + (showNo && l.orderNo != null ? ' · CD-' + String(l.orderNo).padStart(4, '0') : '')
            : M(l.takeawayNote ? TAKEAWAY_PRICE : l.price)}
        </div>
      </div>
      {l.paid ? (
        <span
          className={'btn shrink-0 ' + (MOBILE_METHODS.includes(l.method) ? 'ylw' : 'grn')}
          aria-label={l.name + ' payé'}
        >
          Payé
        </span>
      ) : (
        canPay && (
          <div className="flex shrink-0 items-center gap-1">
            <button className="btn red rw-pay-btn shrink-0" onClick={() => setQuickPay(l)} aria-label={'Payer ' + l.name + ' ' + l.table}>
              Payer {M(l.takeawayNote ? TAKEAWAY_PRICE : l.price)}
            </button>
            {/*
              Bouton « Annuler » par PRODUIT (Eod, 28/11) : chaque produit a
              son propre bouton — un tap annule UNE unité de ce produit
              seulement (pas toute la commande). Pour annuler toute la
              commande, c'est le bouton « Annuler » dans l'en-tête de la
              commande. « Tout effacer » (tout supprimer d'un coup) reste
              retiré : Eod ne veut pas un seul bouton pour tout supprimer.
            */}
            {(isAdmin || staff?.role === 'gerant') && (
              <button
                className="btn red sm rw-quiet shrink-0"
                aria-label={'Annuler 1 ' + l.name + ' ' + l.table}
                onClick={() => {
                  if (confirm('Annuler 1 ' + l.name + ' (' + l.table + ') ?')) setItemQty(l.itemId, (l.qty || 1) - 1)
                }}
              >
                Annuler
              </button>
            )}
          </div>
        )
      )}
    </div>
  )

  const sections = (groups, paidOnly) => (
    <div className="space-y-4">
      {groups.serveuses.map(by => {
        const lines = groups.byServeuse[by]
        const total = lines.reduce((a, l) => a + l.price, 0)
        const rest = lines.filter(l => !l.paid).reduce((a, l) => a + l.price, 0)
        // On groupe par commande (payée ET ouverte) pour pouvoir
        // ANNULER une commande — bouton « Annuler » par commande
        // (admin / gérant seulement, comme « Annuler » dans Commandes).
        // Côté ouvert (Eod, 27/11) : le bouton est dans l'en-tête de la
        // commande, juste au-dessus des boutons « Payer » des articles —
        // sans lui, une commande lancée par erreur restait impossible
        // à annuler depuis la liste.
        const byOrder = {}
        for (const l of lines) (byOrder[l.orderId] ||= []).push(l)
        const orderIds = Object.keys(byOrder)
        return (
          <section key={by} className="card p-3">
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <h3 className="serif text-lg font-bold">{by}</h3>
              <span className="mut whitespace-nowrap text-xs">
                {lines.length} produit{lines.length > 1 ? 's' : ''} · {paidOnly ? 'payé ' + M(total) : 'reste ' + M(rest)}
              </span>
            </div>
            {paidOnly ? (
              <div className="space-y-3">
                {orderIds.map(oid => {
                  const olines = byOrder[oid]
                  const oTotal = olines.reduce((a, l) => a + l.price, 0)
                  const oNo = olines[0].orderNo
                  const oCode = olines[0].pendingCode || ('CD-' + (oNo != null ? String(oNo).padStart(4, '0') : '????'))
                  const oTable = olines[0].table
                  return (
                    <div key={oid} className="bd rounded border p-2">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-sm font-bold">
                          {oCode} · {oTable} · {M(oTotal)}{olines[0].pendingLocal ? ' · hors-ligne' : ''}
                        </span>
                        {(isAdmin || staff?.role === 'gerant') && (
                          <button
                            className="btn red sm rw-quiet shrink-0"
                            onClick={() => {
                              if (confirm('Annuler la commande ' + oCode + ' (' + oTable + ', ' + M(oTotal) + ') ? Elle passera en statut Annulé (pas de suppression définitive, même si elle est déjà payée).')) removeOrder(oid)
                            }}
                          >
                            Annuler
                          </button>
                        )}
                      </div>
                      <div className="space-y-2">{olines.map(l => unitLine(l, true))}</div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="space-y-3">
                {orderIds.map(oid => {
                  const olines = byOrder[oid]
                  const oTotal = olines.reduce((a, l) => a + l.price, 0)
                  const oNo = olines[0].orderNo
                  const oCode = olines[0].pendingCode || ('CD-' + (oNo != null ? String(oNo).padStart(4, '0') : '????'))
                  const oTable = olines[0].table
                  return (
                    <div key={oid} className="bd rounded border p-2">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-sm font-bold">
                          {oCode} · {oTable} · {M(oTotal)}{olines[0].pendingLocal ? ' · hors-ligne' : ''}
                        </span>
                        {(isAdmin || staff?.role === 'gerant') && (
                          <button
                            className="btn red sm rw-quiet shrink-0"
                            onClick={() => {
                              if (confirm('Annuler la commande ' + oCode + ' (' + oTable + ', ' + M(oTotal) + ') ? Elle passera en statut Annulé (pas de suppression définitive, même si elle est déjà payée).')) removeOrder(oid)
                            }}
                          >
                            Annuler
                          </button>
                        )}
                      </div>
                      <div className="space-y-2">{olines.map(l => unitLine(l, false))}</div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )

  // Filtre Matin / Soir (Eod, 26/11) : affiché seulement quand la Liste
  // paiement est seule (onglet) — dans l'onglet Commandes, c'est le
  // filtre du haut qui commande. Il doit rester visible même quand il
  // n'y a aucune commande dans la période (sinon on ne peut plus
  // basculer vers l'autre période).
  const periodToggle = !periodProp ? (
    <div className="mb-3 flex flex-wrap gap-2">
      <button type="button" className={'btn ' + (period === 'matin' ? 'on' : '')} onClick={() => setPeriod('matin')}>
        Matin (7h-16h) · {openMatinCount}
      </button>
      <button type="button" className={'btn ' + (period === 'soir' ? 'on' : '')} onClick={() => setPeriod('soir')}>
        Soir (16h-2h) · {openSoirCount}
      </button>
    </div>
  ) : null

  if (!openGroups.serveuses.length && !paidGroups.serveuses.length) return (
    <>
      {periodToggle}
      <p className="mut">Aucune commande en cours.</p>
    </>
  )
  return (
    <>
      {periodToggle}
      {openGroups.serveuses.length > 0 && sections(openGroups, false)}
      {paidGroups.serveuses.length > 0 && (
        <div className="mt-6">
          <h2 className="serif mb-2 text-lg font-bold">Payées aujourd&apos;hui</h2>
          {sections(paidGroups, true)}
        </div>
      )}
      {quickLine && <QuickPayDialog key={quickLine.orderId + ':' + quickLine.itemId} line={quickLine} onClose={() => setQuickPay(null)} />}
    </>
  )
}

/** Choix du moyen pour un paiement rapide d'UN produit : Espèces, Bankily,
 *  Masrvi, Sedad ou Click. Une touche = un produit payé (plus de ticket de
 *  caisse — Eod, 27/11 : ça gaspille du papier). Le bouton ne reste jamais
 *  bloqué (try/finally).
 *  « Importé » (à emporter) : le prix du produit devient 60 MRU
 *  (TAKEAWAY_PRICE) — le choix se fait à la commande pour NSNS, expresso,
 *  café au lait et zrig (Eod, 04/12 : note « Emporté », Importé déjà
 *  activé ici) ; pour les autres lignes, il se fait au moment du paiement. */
function QuickPayDialog({ line, onClose }) {
  const { payItems } = usePos()
  const [busy, setBusy] = useState(false)
  const [takeaway, setTakeaway] = useState(!!line.takeawayNote)
  const amount = takeaway ? TAKEAWAY_PRICE : line.price

  const pay = async method => {
    if (busy) return
    setBusy(true)
    try {
      const ok = await payItems(line.orderId, [{ id: line.itemId, qty: 1, takeaway }], [{ method, amount, phone: null }])
      if (ok) onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog title={'Payer · ' + line.name} onClose={onClose}>
      <p className="mut mb-3 text-sm">
        {line.table} · {line.by} · <b className="gt">{M(amount)}</b>
        {takeaway && ' · Importé'}
      </p>
      {TAKEAWAY_ENABLED && <button type="button" className={'btn mb-3 w-full ' + (takeaway ? 'on' : '')} onClick={() => setTakeaway(t => !t)} disabled={busy}>
        {takeaway ? '✓ Importé (à emporter) · 60 MRU' : 'Importé (à emporter) · 60 MRU'}
      </button>}
      <div className="grid grid-cols-2 gap-2">
        {['Espèces', 'Bankily', 'Masrvi', 'Sedad', 'Click'].map(m => (
          <button key={m} className="btn gold" onClick={() => pay(m)} disabled={busy}>
            {busy ? 'Enregistrement…' : m}
          </button>
        ))}
      </div>
    </Dialog>
  )
}

/** Ajout de produits à une commande déjà lancée : on choisit les plats,
 *  ils sont fusionnés dans la commande (même table) et un bon cuisine +
 *  un ticket client sont imprimés avec les nouveaux produits. */
function AddItemsDialog({ order, onClose, onAdd }) {
  const { menu, categories } = usePos()
  const [cat, setCat] = useState('')
  const [q, setQ] = useState('')
  const [cart, setCart] = useState({}) // clé -> { key, id, name, price, qty, note, takeaway }
  // Clé d'une ligne : plat + note + emporté (comme Nouvelle commande :
  // deux lignes d'un même plat avec des choix différents restent séparées).
  const lineKey = (id, note, takeaway) => id + '::' + (note || '') + '::' + (takeaway ? 'E' : '')
  // Note envoyée à la base : « Emporté » (+ la note libre après « · »)
  // quand la ligne est à emporter, sinon la note libre.
  const sendNote = l => (l.takeaway ? 'Emporté' + (l.note ? ' · ' + l.note : '') : l.note || '')
  const [formulaDish, setFormulaDish] = useState(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  // Stock cuisine (SQL 24) + rupture (SQL 23/24) : même plafond que la
  // grille — on ne peut pas ajouter plus que le stock, même dans une
  // commande déjà ouverte.
  const [stockCount, setStockCount] = useState({})
  const [rupture, setRupture] = useState({})
  // MÊME réglage « Dépendance du stock » que Nouvelle commande (même
  // clé localStorage, relu à chaque ouverture de la fenêtre) : OFF
  // (défaut) = ni rupture ni plafond ne bloquent l'ajout ; ON = les
  // deux bloquent, comme dans la grille. Avant, l'ajout bloquait
  // toujours, même stock OFF dans Nouvelle commande.
  const [stockOn] = useState(() => {
    try {
      return localStorage.getItem('dugout:stockdep') === '1'
    } catch {
      return false
    }
  })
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
  }, [])

  const cats = categories.length ? categories : CATEGORIES
  const dishes = useMemo(
    () =>
      menu
        .filter(d => d.on !== false)
        .filter(d => !cat || d.cat === cat)
        .filter(d => d.name.toLowerCase().includes(q.trim().toLowerCase())),
    [menu, cat, q]
  )
  const lines = Object.values(cart)
  // Lignes telles qu'envoyées à onAdd (note composée) — le panier garde
  // la note libre et le booléen takeaway séparés.
  const sendLines = lines.map(l => ({ ...l, note: sendNote(l) }))
  // Total de l'ajout : 60 MRU l'unité Emporté, prix du menu sinon.
  const total = lines.reduce((a, l) => a + (l.takeaway ? TAKEAWAY_PRICE : l.price) * l.qty, 0)

  // Quantité totale d'un plat dans l'ajout (toutes lignes confondues).
  const dishQty = d => lines.filter(l => l.id === d.id).reduce((a, l) => a + l.qty, 0)
  // Plafond stock (unités seulement) : menu_stock_counts donne le stock
  // cuisine RESTANT, déjà déstocké des commandes lancées (y compris
  // celle-ci) — on compare donc le seul ajout au restant. Rajouter ce
  // que la commande contient déjà comptait le stock deux fois et
  // bloquait l'ajout alors qu'il restait des unités en cuisine.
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
    if (delta > 0 && stockOn && rupture[d.id]) return
    if (delta > 0 && stockOn && atCap(d)) return toast('Stock atteint : ' + stockCap(d) + ' en cuisine pour ' + d.name, 'error')
    if (delta > 0 && formulaForDish(d.id)) { setFormulaDish(d); return }
    // « Sur place ou Emporté ? » (Eod, 04/12) : NSNS, expresso, café au
    // lait, zrig — la fenêtre demande le choix à chaque ajout.
    if (delta > 0 && TAKEAWAY_CHOICE_IDS.includes(d.id)) { setTakeawayDish(d); return }
    setCart(c => {
      const next = { ...c }
      if (delta < 0) {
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
  // unité du plat dans la ligne correspondante (Emporté = 60 MRU).
  const addTakeaway = (dish, takeaway) => {
    if (stockOn && rupture[dish.id]) { setTakeawayDish(null); return }
    if (stockOn && atCap(dish)) {
      setTakeawayDish(null)
      return toast('Stock atteint : ' + stockCap(dish) + ' en cuisine pour ' + dish.name, 'error')
    }
    const key = lineKey(dish.id, '', takeaway)
    setCart(c => {
      const cur = c[key]
      const qty = (cur?.qty || 0) + 1
      return { ...c, [key]: { key, id: dish.id, name: dish.name, price: dish.price, qty: Math.min(qty, 99), note: cur?.note || '', takeaway } }
    })
    setTakeawayDish(null)
  }

  const addFormula = (dish, note) => {
    if (stockOn && rupture[dish.id]) { setFormulaDish(null); return }
    if (stockOn && atCap(dish)) {
      setFormulaDish(null)
      return toast('Stock atteint : ' + stockCap(dish) + ' en cuisine pour ' + dish.name, 'error')
    }
    const key = lineKey(dish.id, note, false)
    setCart(c => {
      const cur = c[key]
      const qty = (cur?.qty || 0) + 1
      return { ...c, [key]: { key, id: dish.id, name: dish.name, price: dish.price, qty: Math.min(qty, 99), note, takeaway: false } }
    })
    setFormulaDish(null)
  }

  // Plat « Sur place ou Emporté ? » en cours de choix (fenêtre modale).
  const [takeawayDish, setTakeawayDish] = useState(null)

  const setLineNote = (key, v) => setCart(c => ({ ...c, [key]: { ...c[key], note: v.slice(0, 140) } }))

  const send = async () => {
    if (!lines.length) return
    setBusy(true)
    const r = await onAdd(order, sendLines, note)
    setBusy(false)
    // Hors-ligne (Eod, 04/12) : l'ajout gardé en file est pris en compte.
    if (r?.ok || r?.queued) onClose()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center p-3 sm:items-center"
      style={{ background: 'rgba(15,3,7,.55)', backdropFilter: 'blur(8px)' }}
      role="dialog"
      aria-modal="true"
    >
      <div className="card pop flex max-h-[88dvh] w-full max-w-2xl flex-col overflow-hidden p-4">
        <div className="mb-2 flex items-start justify-between gap-2">
          <div>
            <h3 className="serif text-lg font-bold">Ajouter — {ticketNo(order)}</h3>
            <p className="mut text-xs">
              {order.table} · déjà commandé : {M(order.subtotal)}
            </p>
          </div>
          <button className="btn sm" onClick={onClose} aria-label="Retour">
            ← Retour
          </button>
        </div>
        <div className="mb-3 max-h-24 overflow-y-auto">
          <OrderLines items={order.items} />
        </div>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <input type="search" enterKeyHint="search" autoComplete="off" aria-label="Rechercher un plat" className="inp" style={{ maxWidth: 200 }} placeholder="Rechercher un plat" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <GlassNav
          className="mb-3"
          ariaLabel="Catégories"
          value={cat}
          onChange={setCat}
          items={[{ id: '', label: 'Tout' }, ...cats.map(c => ({ id: c.slug, label: c.label }))]}
        />
        <div className="grid flex-1 grid-cols-2 gap-3 overflow-y-auto pr-1 sm:grid-cols-3">
          {dishes.map(d => {
            const qty = dishQty(d)
            const rupt = rupture[d.id]
            const capped = atCap(d)
            return (
              <article key={d.id} className="card flex flex-col overflow-hidden" style={stockOn && rupt ? { borderColor: '#ef4444' } : null}>
                <div
                  className="relative flex h-20 items-center justify-center"
                  style={{ background: 'rgba(20,5,9,.4)', cursor: stockOn && (rupt || capped) ? 'not-allowed' : 'pointer' }}
                  onClick={() => change(d, 1)}
                  role="button"
                  aria-label={'Ajouter ' + d.name}
                >
                  {safeImg(d.img) ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={safeImg(d.img)} alt={d.name} loading="lazy" className="h-full w-full object-cover" />
                  ) : (
                    <span className="gt opacity-70" aria-hidden="true">
                      <Icon name="plate" size={28} />
                    </span>
                  )}
                  {stockCount[d.id] && (
                    <span
                      className="chip absolute left-2 top-2"
                      style={{ background: '#d9a521', color: '#241207', fontSize: '.8rem', fontWeight: 800 }}
                      title={'Stock cuisine : ' + stockCount[d.id].qty + ' ' + (stockCount[d.id].unit || '')}
                    >
                      {stockCount[d.id].unit && stockCount[d.id].unit !== 'unité' ? stockCount[d.id].qty + ' ' + stockCount[d.id].unit : stockCount[d.id].qty}
                    </span>
                  )}
                  <span className="chip absolute bottom-2 right-2" style={{ background: 'rgba(36,11,17,.88)', fontSize: '.8rem' }}>
                    {M(d.price)}
                  </span>
                </div>
                <div className="flex flex-1 flex-col gap-1 p-2">
                  <h3 className="text-sm font-bold leading-tight">{d.name}</h3>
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
                    <button className="btn gold mt-auto w-full" onClick={() => change(d, 1)}>
                      + Ajouter
                    </button>
                  )}
                </div>
              </article>
            )
          })}
          {!dishes.length && <p className="mut text-sm">Aucun plat.</p>}
        </div>
        {lines.length > 0 && (
          <div className="mt-3 space-y-2 border-t pt-3">
            {lines.map(l => (
              <div key={l.key} className="space-y-1">
                <div className="flex justify-between gap-2 text-sm">
                  <span className="min-w-0 flex-1">
                    {l.qty}× {l.name}
                    {l.takeaway && <span className="ml-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800">Emporté · 60</span>}
                  </span>
                  <span className="whitespace-nowrap font-bold">{M((l.takeaway ? TAKEAWAY_PRICE : l.price) * l.qty)}</span>
                </div>
                <input className="inp" placeholder="Note (sans oignon, bien cuit…)" maxLength={140} value={l.note} onChange={e => setLineNote(l.key, e.target.value)} />
              </div>
            ))}
            <input className="inp" placeholder="Note pour l'ajout (facultatif)" maxLength={200} value={note} onChange={e => setNote(e.target.value)} />
            <div className="bd flex justify-between border-t pt-2 font-bold">
              <span>Total de l&apos;ajout</span>
              <span className="gt">{M(total)}</span>
            </div>
          </div>
        )}
        <button className="btn gold mt-3 w-full" onClick={send} disabled={busy || !lines.length}>
          {busy ? 'Envoi…' : 'Ajouter à la commande'}
        </button>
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
            lait, zrig — Emporté = 60 MRU au ticket, Sur place = prix du menu. */}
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
    </div>
  )
}

function MoveDialog({ order, onClose, onMove, onReassign, onSetNote }) {
  const { tables, canPickServeuse, pickServeuses } = usePos()
  const [code, setCode] = useState(order.tableCode)
  const [busy, setBusy] = useState(false)
  // Serveuse actuelle : son id si c'est une serveuse de la liste, sinon
  // 'keep' (la commande appartient à l'admin, au gérant ou au compte
  // partagé Serveur — on la laisse telle quelle sauf choix explicite).
  const ownerId = (pickServeuses || []).find(s => s.full_name === order.by)?.id || 'keep'
  const [byId, setById] = useState(ownerId)
  // Description de la commande — visible SEULEMENT quand la serveuse
  // choisie est l'Admin (Eod, 24/11) : c'est lui qui la prend, il veut
  // pouvoir dire pour qui / pourquoi. Préremplie avec la description
  // actuelle (s'il y en a une) pour pouvoir la corriger.
  const [note, setNote] = useState(order.note || '')
  const isAdmin = byId === 'keep' && order.by === 'Admin'

  const save = async () => {
    setBusy(true)
    let ok = true
    if (byId !== 'keep' && byId !== ownerId) ok = await onReassign(order.id, byId)
    if (ok && code !== order.tableCode) ok = await onMove(order.id, code)
    if (ok && isAdmin && note !== (order.note || '')) ok = await onSetNote(order.id, note)
    setBusy(false)
    if (ok) onClose()
  }

  return (
    <Dialog title={'Commande ' + ticketNo(order)} onClose={onClose}>
      <label className="mut text-xs">Table</label>
      <select className="inp mb-3" value={code} onChange={e => setCode(e.target.value)}>
        {tables.map(t => (
          <option key={t.code} value={t.code}>
            {t.label}
          </option>
        ))}
      </select>
      {canPickServeuse && (
        <>
          <div className="mut text-xs">Serveuse</div>
          <div className="mb-3 flex flex-wrap gap-2">
            {pickServeuses.map(s => (
              <button key={s.id} type="button" className={'btn ' + (byId === s.id ? 'on' : '')} onClick={() => setById(s.id)}>
                {s.full_name}
              </button>
            ))}
            {ownerId === 'keep' && (
              <button type="button" className={'btn ' + (byId === 'keep' ? 'on' : '')} onClick={() => setById('keep')}>
                Actuelle : {order.by || '—'}
              </button>
            )}
          </div>
        </>
      )}
      {isAdmin && (
        <>
          <label className="mut text-xs">Description</label>
          <input
            className="inp mb-3"
            placeholder="Description (pour qui, pourquoi…)"
            maxLength={300}
            value={note}
            onChange={e => setNote(e.target.value)}
          />
        </>
      )}
      <button className="btn gold w-full" onClick={save} disabled={busy}>
        Enregistrer
      </button>
    </Dialog>
  )
}

export function Dialog({ title, children, onClose, wide }) {
  return (
    <div
      className="fixed inset-0 z-50 !m-0 flex items-end justify-center p-3 sm:items-center"
      style={{ background: 'rgba(15,3,7,.55)', backdropFilter: 'blur(8px)' }}
      role="dialog"
      aria-modal="true"
    >
      {/* Fenêtre : hauteur limitée + défilement interne — sur un petit écran
          de caisse (Primax, 768 px de haut), une longue fenêtre de paiement
          dépassait sinon du haut et du bas sans aucun moyen de la faire défiler.
          `wide` (Eod, 26/11) : grande fenêtre pour les plats d'une rubrique
          (Café, Jus…) — cartes en grand format, comme la fenêtre « Pause café ». */}
      <div className={'card pop max-h-[92dvh] w-full overflow-y-auto p-4 ' + (wide ? 'max-w-3xl' : 'max-w-sm')}>
        <div className="mb-3 flex items-start justify-between gap-2">
          <h3 className="serif text-lg font-bold">{title}</h3>
          <button className="btn sm" onClick={onClose} aria-label="Retour">
            ← Retour
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

export { tot }
