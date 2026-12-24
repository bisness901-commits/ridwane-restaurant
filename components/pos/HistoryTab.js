'use client'

import { useEffect, useMemo, useState } from 'react'
import Icon from '@/components/Icon'
import { BRAND, M, TZ_NOUAKCHOTT, countedOrders, dt, hm, serviceDayKey, ticketNo } from '@/lib/config'
import { readList } from '@/lib/offline/ops'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { usePos } from './PosProvider'
import { OrderLines, Dialog } from './OrdersTab'

/** Nom affiché pour une commande sans serveuse (commande en ligne). */
const byName = o => o.by || 'Client'

export default function HistoryTab() {
  const { orders, isAdmin, tables } = usePos()
  const [todayOnly, setTodayOnly] = useState(true)
  const [ticket, setTicket] = useState(null)
  const [who, setWho] = useState('Toutes')
  const [serveuses, setServeuses] = useState([])

  // Liste des serveuses (comptes Serveur) : pour le filtre et les cartes
  // « Par serveuse », même celles sans ticket sur la période.
  useEffect(() => {
    readList('serveuses', () =>
      supabaseBrowser().from('staff').select('full_name').eq('role', 'serveur').eq('is_active', true).order('full_name')
        .then(({ data, error }) => { if (error) throw error; return data })
    )
      .then(rows => setServeuses(rows.map(s => s.full_name)))
      .catch(() => {})
  }, [])

  // « Aujourd'hui » = jour de service courant (après minuit, le soir de
  // la veille jusqu'à 7h), heures affichées à Nouakchott (hm/dt).
  const today = serviceDayKey(Date.now())
  const realOrders = useMemo(() => countedOrders(orders), [orders]) // récap ouvert : pas un ticket de vente
  const list = useMemo(
    () =>
      realOrders
        .filter(o => o.status !== 'annule')
        .filter(o => !todayOnly || serviceDayKey(o.t) === today)
        .filter(o => who === 'Toutes' || byName(o) === who)
        .sort((a, b) => b.t - a.t),
    [realOrders, todayOnly, today, who]
  )

  const pays = list.flatMap(o => o.pays)
  const rev = pays.reduce((a, p) => a + p.amt, 0)
  const cash = pays.filter(p => p.op === 'Espèces').reduce((a, p) => a + p.amt, 0)

  // Par serveuse, sur la période affichée (avant le filtre « qui ») :
  // tickets pris, total commandé, encaissé PAR ELLE (elle a validé le
  // paiement), reste à payer sur SES tickets.
  const perServeuse = useMemo(() => {
    const base = realOrders
      .filter(o => o.status !== 'annule')
      .filter(o => !todayOnly || serviceDayKey(o.t) === today)
    const m = new Map()
    const entry = name => {
      if (!m.has(name)) m.set(name, { name, tickets: 0, commande: 0, reste: 0, encaisse: 0 })
      return m.get(name)
    }
    for (const o of base) {
      const e = entry(byName(o))
      e.tickets += 1
      e.commande += o.subtotal
      // Reste à payer : commandes ouvertes seulement (une fermée impayée
      // n'est plus payable depuis l'appli).
      if (!o.closed) e.reste += Math.max(0, o.subtotal - (o.paid || 0))
    }
    for (const o of base) {
      for (const p of o.pays) {
        // Paiement sans nom (ancienne donnée) : attribué à la serveuse du ticket.
        entry(p.by || byName(o)).encaisse += p.amt
      }
    }
    // Les serveuses sans ticket apparaissent quand même, à zéro.
    for (const name of serveuses) entry(name)
    return [...m.values()].sort((a, b) => b.commande - a.commande)
  }, [realOrders, todayOnly, today, serveuses, tables])

  const whoList = ['Toutes', ...perServeuse.map(s => s.name)]

  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-center justify-between gap-3 p-4">
        <div>
          <h2 className="serif text-xl font-bold">Historique &amp; tickets</h2>
          <p className="mut text-sm">
            {list.length} ticket(s) · encaissé {M(rev)} · espèces {M(cash)} · mobile {M(rev - cash)}
          </p>
        </div>
        <div className="flex gap-2">
          <button className={'btn ' + (todayOnly ? 'on' : '')} onClick={() => setTodayOnly(true)}>
            Aujourd’hui
          </button>
          <button className={'btn ' + (!todayOnly ? 'on' : '')} onClick={() => setTodayOnly(false)}>
            Tout (30 j)
          </button>
          {/*
            Boutons « Purger » et « Tout effacer » RETIRÉS le 28/11 (Eod) :
            ils supprimaient des commandes sans retour possible (49 commandes
            perdues le 25/11, commandes chicha perdues le 28/11). Les commandes
            restent en base — on ne les supprime plus. Ne pas les remettre.
          */}
        </div>
      </div>

      {/* Par serveuse : ce qu'elle a commandé, ce qu'elle a encaissé. */}
      <div className="pos-cards-grid grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {perServeuse.map(s => (
          <button key={s.name} type="button" className={'card p-4 text-left ' + (who === s.name ? 'gb' : '')} onClick={() => setWho(who === s.name ? 'Toutes' : s.name)}>
            <div className="serif text-lg font-bold">{s.name}</div>
            <div className="mut text-xs">
              {s.tickets} ticket(s) · commandé <b className="gt">{M(s.commande)}</b>
            </div>
            <div className="mt-1 text-sm">
              Encaissé par elle : <b className="gt">{M(s.encaisse)}</b>
            </div>
            <div className="text-sm">
              Reste à payer sur ses tickets : <b className={s.reste > 0 ? 'text-red-400' : 'gt'}>{M(s.reste)}</b>
            </div>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        {whoList.map(w => (
          <button key={w} type="button" className={'btn sm ' + (who === w ? 'on' : '')} onClick={() => setWho(w)}>
            {w}
          </button>
        ))}
      </div>

      {/* Mobile : tickets en cartes empilées, tout visible sans défiler sur le côté. */}
      <div className="space-y-3 md:hidden">
        {list.map(o => (
          <div key={o.id} className="card p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold">{ticketNo(o)}</span>
              <span className="mut text-xs">
                {hm(o.t)} · {new Date(o.t).toLocaleDateString('fr-FR', { timeZone: TZ_NOUAKCHOTT })}
              </span>
            </div>
            <div className="mut mt-1 text-xs">
              {o.table} · {byName(o)}
            </div>
            <div className="mt-2 text-sm">{o.items.map(i => i.qty + 'x ' + i.name).join(', ')}</div>
            <div className="mt-2 flex items-start justify-between gap-2">
              <div>
                <div className="flex flex-wrap gap-1">
                  {o.pays.length ? (
                    o.pays.map((p, i) => (
                      <span key={i} className="chip">
                        {p.op} {M(p.amt)}
                      </span>
                    ))
                  ) : (
                    <span className="mut">non payé</span>
                  )}
                </div>
                {o.pays.some(p => p.by) && (
                  <div className="mut mt-1 text-xs">
                    Encaissé par : {[...new Set(o.pays.map(p => p.by).filter(Boolean))].join(', ')}
                  </div>
                )}
              </div>
              <span className="gt whitespace-nowrap font-bold">{M(o.subtotal)}</span>
            </div>
            <button className="btn sm mt-2 w-full" onClick={() => setTicket(o)}>
              <Icon name="printer" size={14} /> Voir le ticket
            </button>
          </div>
        ))}
        {!list.length && <div className="card mut p-4 text-center">Aucun ticket pour le moment.</div>}
      </div>

      {/* Bureau / tablette : tableau classique. */}
      <div className="card hidden overflow-hidden md:block">
        <div className="overflow-x-auto">
          <table className="w-full text-xs" style={{ minWidth: 720 }}>
            <thead>
              <tr className="mut text-left" style={{ background: 'rgba(217,180,63,.08)' }}>
                <th className="p-2">Heure / Date</th>
                <th>N° Ticket</th>
                <th>Table</th>
                <th>Serveuse</th>
                <th>Articles</th>
                <th>Paiement</th>
                <th className="text-right">Total</th>
                <th className="text-center">Ticket</th>
              </tr>
            </thead>
            <tbody>
              {list.map(o => (
                <tr key={o.id} className="bd border-t align-top">
                  <td className="p-2">
                    {hm(o.t)}
                    <div className="mut">{new Date(o.t).toLocaleDateString('fr-FR', { timeZone: TZ_NOUAKCHOTT })}</div>
                  </td>
                  <td className="font-bold">{ticketNo(o)}</td>
                  <td>{o.table}</td>
                  <td>{byName(o)}</td>
                  <td className="mut">{o.items.map(i => i.qty + 'x ' + i.name).join(', ')}</td>
                  <td>
                    <div className="flex flex-wrap gap-1">
                      {o.pays.length ? (
                        o.pays.map((p, i) => (
                          <span key={i} className="chip">
                            {p.op} {M(p.amt)}
                          </span>
                        ))
                      ) : (
                        <span className="mut">non payé</span>
                      )}
                    </div>
                    {o.pays.some(p => p.by) && (
                      <div className="mut mt-1">
                        Encaissé par : {[...new Set(o.pays.map(p => p.by).filter(Boolean))].join(', ')}
                      </div>
                    )}
                  </td>
                  <td className="gt text-right font-bold">{M(o.subtotal)}</td>
                  <td className="text-center">
                    <button className="btn sm" onClick={() => setTicket(o)} aria-label="Voir le ticket">
                      <Icon name="printer" size={14} />
                    </button>
                  </td>
                </tr>
              ))}
              {!list.length && (
                <tr>
                  <td colSpan={8} className="mut p-4 text-center">
                    Aucun ticket pour le moment.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {ticket && <TicketModal order={orders.find(o => o.id === ticket.id) || ticket} onClose={() => setTicket(null)} />}
    </div>
  )
}

export function TicketModal({ order, onClose }) {
  return (
    <Dialog title={'Ticket ' + ticketNo(order)} onClose={onClose}>
      <div id="print-area">
        <div className="serif text-center text-lg font-bold">{BRAND.n}</div>
        <div className="mut text-center text-xs">
          Ticket {ticketNo(order)} · {dt(order.t)}
          <br />
          {order.table}
        </div>
        <div className="bd mt-2 border-t pt-2 text-sm">
          <OrderLines items={order.items} />
        </div>
        <div className="bd mt-1 flex justify-between border-t pt-1 font-bold">
          <span>Total</span>
          <span>{M(order.subtotal)}</span>
        </div>
        <div className="mt-1 flex justify-between text-sm">
          <span>Payé</span>
          <span>{M(order.paid || 0)}</span>
        </div>
        <div className="flex justify-between text-sm font-bold">
          <span>Reste à payer</span>
          <span className={order.subtotal - (order.paid || 0) > 0 ? 'text-red-400' : 'gt'}>{M(Math.max(0, order.subtotal - (order.paid || 0)))}</span>
        </div>
        <div className="mut mt-1 text-xs">
          {order.pays.length ? order.pays.map(p => p.op + ' ' + M(p.amt)).join(' · ') : 'Non payé'}
        </div>
        <div className="mt-1 text-center text-xs">Merci de votre visite !</div>
      </div>
      <button className="btn gold mt-3 w-full no-print" onClick={() => window.print()}>
        <Icon name="printer" /> Imprimer
      </button>
    </Dialog>
  )
}
