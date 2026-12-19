'use client'

import { useMemo, useState } from 'react'
import Icon from '@/components/Icon'
import { M, OP_LABEL, PAY_METHODS, TAKEAWAY_PRICE, dt, effUnitPrice, isTakeawayNote, rest } from '@/lib/config'
import { isCreditTable } from '@/lib/orders'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { snapshotAge } from '@/lib/offline/cache'

const KPI = ({ label, value, sub, tone = '' }) => (
  <div className="card p-4">
    <div className="mut text-sm">{label}</div>
    <div className={'serif mt-1 text-2xl font-bold ' + tone}>{value}</div>
    {sub && <div className="mut mt-1 text-xs">{sub}</div>}
  </div>
)

export default function StatsTab() {
  const { orders, expenses, addExpense, deleteExpense, tables, staff, refresh, offlineSince } = usePos()
  const [label, setLabel] = useState('')
  const [amount, setAmount] = useState('')
  // Récap tickets (Eod, 28/11) : tableau — une ligne par jour, deux boutons
  // « Imprimer » (Matin 7h–16h, Soir 16h–6h du matin). Chaque bouton imprime dans
  // UN SEUL ticket la liste des commandes de cette période, comme le ticket
  // CD-0422 fait à la main. La commande récap est annulée dès que
  // l'impression est confirmée, pour ne pas fausser les ventes.
  const [recapBusy, setRecapBusy] = useState('') // 'AAAA-MM-JJ|matin' | '...|soir'
  // Période du rapport par moyen de paiement (Eod, 25/11) : aujourd'hui,
  // 30 derniers jours, ou un jour précis (sélecteur de date). Avant, le
  // rapport ne montrait que le jour même — impossible de voir les
  // paiements d'un autre jour ou du mois.
  const [repPeriod, setRepPeriod] = useState('today') // 'today' | '30d' | 'day'
  const [repDay, setRepDay] = useState('') // 'AAAA-MM-JJ' quand repPeriod === 'day'

  const stats = useMemo(() => {
    const pays = orders.flatMap(o => o.pays.map(p => ({ ...p, table: o.table }))).sort((a, b) => b.t - a.t)
    const rev = pays.reduce((a, p) => a + p.amt, 0)
    const totalExp = expenses.reduce((a, e) => a + e.p, 0)
    // Espèces brutes reçues, puis net du tiroir : les dépenses sont payées
    // en cash, donc elles sortent du tiroir (Eod, 29/11).
    const cashGross = pays.filter(p => p.op === 'Espèces').reduce((a, p) => a + p.amt, 0)
    const cash = cashGross - totalExp
    // « Reste à encaisser » : les commandes à crédit (Moc, Vh, Br — SQL 22)
    // ne comptent pas — elles se paient dans l'onglet Crédit, en fin de mois.
    const due = orders.reduce((a, o) => a + (isCreditTable(tables, o.tableCode) ? 0 : rest(o)), 0)
    const today = new Date().toDateString()
    const todayCount = orders.filter(o => new Date(o.t).toDateString() === today).length
    const closedCount = orders.filter(o => o.closed).length

    const agg = {}
    orders.forEach(o => o.items.forEach(i => {
      const a = agg[i.name] || (agg[i.name] = { q: 0, r: 0 })
      a.q += i.qty
      a.r += i.qty * i.price
    }))
    const top = Object.entries(agg)
      .sort((a, b) => b[1].q - a[1].q)
      .slice(0, 5)

    const days = [...Array(7)].map((_, i) => {
      const d = new Date()
      d.setDate(d.getDate() - 6 + i)
      return d
    })
    const byDay = days.map(d => {
      const key = d.toDateString()
      return {
        label: d.toLocaleDateString('fr-FR', { weekday: 'short', day: '2-digit' }),
        rev: pays.filter(p => new Date(p.t).toDateString() === key).reduce((a, p) => a + p.amt, 0),
        exp: expenses.filter(e => new Date(e.t).toDateString() === key).reduce((a, e) => a + e.p, 0)
      }
    })
    const maxDay = Math.max(1, ...byDay.map(d => Math.max(d.rev, d.exp)))
    const byMethod = PAY_METHODS.map(m => ({
      label: m,
      total: pays.filter(p => p.op === m).reduce((a, p) => a + p.amt, 0)
    }))
    return { pays, rev, cash, cashGross, due, todayCount, closedCount, top, byDay, maxDay, byMethod, totalExp }
  }, [orders, expenses, tables])

  // Rapport par moyen de paiement sur la période choisie (Eod, 25/11) :
  // aujourd'hui, 30 derniers jours, ou un jour précis. Les paiements et
  // les dépenses sont filtrés sur la même période ; les pourcentages sont
  // calculés sur le total de la période.
  // Période choisie (Eod, 29/11) : elle pilote TOUTE la page — les cartes du
  // haut ET le rapport par moyen de paiement. Par défaut le jour, 30 jours
  // seulement si on le sélectionne, Matin 7h-16h / Soir 16h-2h (Eod, 30/11).
  // Fenêtres en UTC (Nouakchott = GMT) : insensible au fuseau de l'appareil.
  const rep = useMemo(() => {
    const now = new Date()
    const todayUTC = now.toISOString().slice(0, 10)
    const dayUTC = repDay || null // 'AAAA-MM-JJ', déjà en UTC
    const from30 = now.getTime() - 30 * 24 * 60 * 60 * 1000
    const inPeriod = t => {
      if (repPeriod === '30d') return t >= from30
      const d = new Date(t)
      const dk = d.toISOString().slice(0, 10)
      if (repPeriod === 'day' && dayUTC) return dk === dayUTC
      if (repPeriod === 'matin' || repPeriod === 'soir') {
        // Matin 7h-16h : le jour choisi, sinon aujourd'hui.
        // Soir 16h-2h du matin (Eod, 30/11) : de 16h du jour choisi à 2h
        // le lendemain — pas 23h seulement, le service du soir va jusqu'à 2h.
        const base = dayUTC || todayUTC
        if (repPeriod === 'matin') {
          if (dk !== base) return false
          const h = d.getUTCHours()
          return h >= 7 && h < 16
        }
        const next = new Date(base + 'T12:00:00Z')
        next.setUTCDate(next.getUTCDate() + 1)
        const nextKey = next.toISOString().slice(0, 10)
        const h = d.getUTCHours()
        if (dk === base) return h >= 16
        if (dk === nextKey) return h < 2
        return false
      }
      return dk === todayUTC
    }
    const ps = orders.flatMap(o => o.pays).filter(p => inPeriod(p.t))
    const rev = ps.reduce((a, p) => a + p.amt, 0)
    const exp = expenses.filter(e => inPeriod(e.t)).reduce((a, e) => a + e.p, 0)
    const cashGross = ps.filter(p => p.op === 'Espèces').reduce((a, p) => a + p.amt, 0)
    const byMethod = PAY_METHODS.map(m => ({
      label: m,
      total: ps.filter(p => p.op === m).reduce((a, p) => a + p.amt, 0)
    }))
    const periodOrders = orders.filter(o => inPeriod(o.t))
    const orderCount = periodOrders.length
    const openCount = periodOrders.filter(o => !o.closed).length
    const dayLabel = dayUTC
      ? new Date(dayUTC + 'T12:00:00').toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : ''
    const label =
      repPeriod === '30d' ? '30 derniers jours'
      : repPeriod === 'day' && dayUTC ? 'du ' + dayLabel
      : repPeriod === 'matin' ? (dayUTC ? 'du matin du ' + dayLabel + ' (7h–16h)' : 'du matin (7h–16h)')
      : repPeriod === 'soir' ? (dayUTC ? 'du soir du ' + dayLabel + ' (16h–2h)' : 'du soir (16h–2h)')
      : 'du jour'
    const title =
      repPeriod === '30d'
        ? 'Rapport des 30 derniers jours par moyen de paiement'
        : repPeriod === 'day' && dayUTC
          ? 'Rapport du ' + dayLabel + ' par moyen de paiement'
          : repPeriod === 'matin'
            ? 'Rapport du matin' + (dayUTC ? ' du ' + dayLabel : '') + ' (7h–16h) par moyen de paiement'
            : repPeriod === 'soir'
              ? 'Rapport du soir' + (dayUTC ? ' du ' + dayLabel : '') + ' (16h–2h) par moyen de paiement'
              : 'Rapport du jour par moyen de paiement'
    // Libellé court pour les cartes du haut.
    const shortLabel =
      repPeriod === '30d' ? '(30 j)'
      : repPeriod === 'matin' ? 'du matin (7h–16h)'
      : repPeriod === 'soir' ? 'du soir (16h–2h)'
      : repPeriod === 'day' && dayUTC ? 'du ' + dayLabel
      : 'du jour'
    return { label, title, shortLabel, rev, exp, cashGross, cashNet: cashGross - exp, mobile: rev - cashGross, benefit: rev - exp, byMethod, orderCount, openCount }
  }, [orders, expenses, repPeriod, repDay])

  const saveExpense = async () => {
    if (!label.trim() || !(Number(amount) > 0)) return toast('Produit et prix requis', 'error')
    const ok = await addExpense(label.trim(), amount)
    if (ok) {
      setLabel('')
      setAmount('')
    }
  }

  // ——— Récap tickets (Eod, 28/11) ———
  // Jours affichés : les 7 derniers jours, du plus ancien à aujourd'hui
  // (comme le croquis d'Eod : 27/11 puis 28/11).
  const recapDays = useMemo(() => {
    const days = []
    for (let i = 6; i >= 0; i--) {
      const d = new Date()
      d.setDate(d.getDate() - i)
      days.push(d)
    }
    return days
  }, [])

  // Agrégation des commandes d'un jour + période (matin 7h–16h / soir
  // 16h–6h du matin le lendemain, Eod 28/11). Exclut les commandes
  // annulées et les récaps (pour ne pas compter deux fois le même article).
  const recapFor = (day, period) => {
    const y = day.getFullYear()
    const mo = day.getMonth()
    const dd = day.getDate()
    const start = new Date(y, mo, dd, period === 'matin' ? 7 : 16, 0, 0).getTime()
    // Soir : jusqu'à 6h du matin le lendemain (les commandes de 23h58 → 6h
    // n'apparaissent que quand on réimprime le ticket du soir).
    const endDate = new Date(y, mo, dd)
    if (period === 'soir') endDate.setDate(endDate.getDate() + 1)
    const end = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate(), period === 'matin' ? 16 : 6, 0, 0).getTime()
    const list = orders.filter(
      o =>
        o.t >= start &&
        o.t < end &&
        o.status !== 'annule' &&
        !/r[eé]cap|r[eé]impression/i.test(o.note || '')
    )
    const agg = new Map()
    for (const o of list) {
      for (const i of o.items || []) {
        if (!i.menu_item_id || !(i.qty > 0)) continue
        // Une ligne « Emporté » sort à 60 MRU (Eod, 04/12) : on sépare les
        // unités emportées des unités sur place du même plat, sinon elles
        // fusionneraient au prix du menu (50).
        const tw = isTakeawayNote(i.note)
        const key = i.menu_item_id + '::' + (tw ? 'E' : '')
        const a = agg.get(key) || { menu_item_id: i.menu_item_id, name: i.name, price: effUnitPrice(i), qty: 0, takeaway: tw }
        a.qty += i.qty
        agg.set(key, a)
      }
    }
    const dishes = [...agg.values()].sort((a, b) => b.qty - a.qty)
    const total = dishes.reduce((s, d) => s + d.qty * d.price, 0)
    return { list, dishes, total }
  }

  // Imprime le récap d'un jour + période dans un seul ticket (via une
  // commande récap sur une table libre, comme CD-0422). La commande récap
  // est annulée dès que l'impression est confirmée (Primax), pour ne pas
  // fausser les ventes ni la caisse de 4h.
  const printRecap = async (day, period) => {
    const dayKey = day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0')
    const key = dayKey + '|' + period
    if (recapBusy) return
    const { list, dishes, total } = recapFor(day, period)
    if (!dishes.length) {
      toast('Aucune commande ' + (period === 'matin' ? 'le matin' : 'le soir') + ' ce jour-là.', 'error')
      return
    }
    // Table libre : aucune commande ouverte dessus, jamais une table à crédit.
    const openSet = new Set(orders.filter(o => !o.closed).map(o => o.tableCode))
    const preferred = ['S3', 'S4', 'S5', 'S7', 'S8', 'S6', 'C1', 'Z1T2', 'Z1T3', 'Z1T4', 'Z2T1', 'Z2T2', 'Z2T3', 'Z2T4', 'Z2T5', 'Z2T6', 'Z3T1', 'Z3T2', 'Z3T3', 'Z3T4']
    let table = preferred.find(c => !openSet.has(c) && !isCreditTable(tables, c))
    if (!table) {
      const cand = (tables || []).filter(t => t.code && !openSet.has(t.code) && !isCreditTable(tables, t.code))
      table = cand[0]?.code
    }
    if (!table) {
      toast('Aucune table libre pour le récap.', 'error')
      return
    }
    // Lignes (40 max, 99 max par ligne — découpe en « suite » si besoin).
    // Les lignes Emporté portent la note « Emporté » pour sortir à 60 MRU.
    const lines = []
    for (const d of dishes.slice(0, 40)) {
      let restQ = d.qty
      let first = true
      while (restQ > 0) {
        const q = Math.min(restQ, 99)
        lines.push({ menu_item_id: d.menu_item_id, qty: q, note: d.takeaway ? (first ? 'Emporté' : 'Emporté · suite') : (first ? null : 'suite') })
        first = false
        restQ -= q
      }
    }
    const dateLabel = day.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' })
    const periodLabel = period === 'matin' ? 'matin 7h-16h' : 'soir 16h-6h'
    const note = 'Recap ' + periodLabel + ' du ' + dateLabel + ' - ' + list.length + ' commandes'
    const sb = supabaseBrowser()
    setRecapBusy(key)
    try {
      // Note : on ne passe PAS p_by — le RPC exige que p_by soit une
      // serveuse (role='serveur'), sinon « Serveuse inconnue ou inactive ».
      // Sans p_by, la commande est attribuée à celui qui clique (l'admin).
      const { data: orderId, error: placeErr } = await sb.rpc('staff_place_order', {
        p_table_code: table,
        p_items: lines,
        p_note: note
      })
      if (placeErr) throw new Error(placeErr.message)
      // Attente de l'impression (Primax, impression auto), max 60 s.
      let printed = false
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 3000))
        const { data: tix } = await sb.from('order_tickets').select('printed_at').eq('order_id', orderId)
        if (tix?.some(t => t.printed_at)) {
          printed = true
          break
        }
      }
      if (printed) {
        await sb.rpc('staff_delete_order', { p_order: orderId })
        toast('Ticket ' + periodLabel + ' du ' + dateLabel + ' imprimé (' + M(total) + ').')
      } else {
        toast('Le ticket n\'a pas été imprimé (vérifie l\'Impression auto sur le Primax). La commande récap reste ouverte — tu peux la réimprimer (bouton Bon) ou l\'annuler.', 'error')
      }
      refresh()
    } catch (e) {
      toast('Impossible d\'imprimer le récap : ' + e.message, 'error')
    } finally {
      setRecapBusy('')
    }
  }

  return (
    <div className="space-y-4">
      {offlineSince !== null && (
        <div className="rounded-xl px-3 py-2 text-sm font-bold" style={{ background: 'rgba(255,179,71,.15)', color: '#ffb347', border: '1px solid #ffb347' }}>
          Hors-ligne — chiffres calculés sur les données de {snapshotAge(offlineSince).hhmm}, paiements en attente inclus
        </div>
      )}
      {/* Période (Eod, 29/11) : pilote les cartes du haut ET le rapport. */}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={'btn sm ' + (repPeriod === 'today' ? 'on' : '')} onClick={() => setRepPeriod('today')}>
          Aujourd&apos;hui
        </button>
        <button type="button" className={'btn sm ' + (repPeriod === 'matin' ? 'on' : '')} onClick={() => setRepPeriod('matin')}>
          Matin 7h–16h
        </button>
        <button type="button" className={'btn sm ' + (repPeriod === 'soir' ? 'on' : '')} onClick={() => setRepPeriod('soir')}>
          Soir 16h–2h
        </button>
        <button type="button" className={'btn sm ' + (repPeriod === '30d' ? 'on' : '')} onClick={() => setRepPeriod('30d')}>
          30 derniers jours
        </button>
        <input
          type="date"
          className="inp"
          style={{ maxWidth: 170 }}
          value={repDay}
          onChange={e => {
            setRepDay(e.target.value)
            if (e.target.value) setRepPeriod('day')
          }}
          aria-label="Choisir un jour"
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KPI label={'Recette ' + rep.shortLabel} value={M(rep.rev)} sub={rep.orderCount + ' commande(s)'} tone="gt" />
        <KPI label={'Commandes ' + rep.shortLabel} value={rep.orderCount} sub={rep.openCount + ' en cours'} />
        <KPI label="Espèces (tiroir)" value={M(rep.cashNet)} sub="Liquide net (après dépenses)" />
        <KPI label="Mobile (Bankily, Masrvi…)" value={M(rep.mobile)} sub="Virements" />
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <KPI label="Dépenses" value={M(rep.exp)} tone="text-red-300" />
        <KPI label="Bénéfice" value={M(rep.benefit)} />
        <KPI label="Reste à encaisser" value={M(stats.due)} tone="text-amber-300" />
      </div>

      {/* Rapport par moyen de paiement (Pilier 7) — période au choix :
          aujourd'hui, 30 derniers jours, ou un jour précis. */}
      <div className="card p-4">
        <h3 className="serif mb-1 font-bold">{rep.title}</h3>
        <p className="mut mb-3 text-xs">
          Recettes {rep.label} {M(rep.rev)} · dépenses {rep.label} {M(rep.exp)} · net {rep.label}{' '}
          <b className="gt">{M(rep.rev - rep.exp)}</b>
        </p>
        <div className="grid gap-2 sm:grid-cols-5">
          {rep.byMethod.map(m => {
            const pct = rep.rev ? Math.round((m.total / rep.rev) * 100) : 0
            return (
              <div key={m.label} className="card p-3 text-center" style={{ background: 'rgba(255,255,255,.03)' }}>
                <div className="mut text-xs">{m.label}</div>
                <div className="gt text-lg font-bold">{M(m.total)}</div>
                <div className="mut text-xs">{pct} % {rep.label}</div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Récap tickets (Eod, 28/11) : une ligne par jour, un bouton
          « Imprimer » par période (Matin 7h–16h, Soir 16h–6h du matin).
          Le bouton imprime dans UN SEUL ticket la liste des commandes de cette
          période pour ce jour. Le soir s'imprime aussi tout seul à 23h58
          (16h–23h58 seulement) ; les commandes de 23h58 → 6h apparaissent
          quand on réimprime le ticket du soir. */}
      <div className="card p-4">
        <h3 className="serif mb-1 font-bold">Récap tickets</h3>
        <p className="mut mb-3 text-xs">
          Un ticket par période : toutes les commandes du jour, articles regroupés par plat. Le récap du soir
          s&apos;imprime aussi tout seul chaque jour à 23h58.
        </p>
        <table className="w-full text-sm">
          <thead>
            <tr className="mut text-left text-xs">
              <th className="pb-2">Date</th>
              <th className="pb-2">Matin (7h–16h)</th>
              <th className="pb-2">Soir (16h–6h)</th>
            </tr>
          </thead>
          <tbody>
            {recapDays.map(day => {
              const dayKey = day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0')
              const matin = recapFor(day, 'matin')
              const soir = recapFor(day, 'soir')
              const cell = (period, r) => {
                const busy = recapBusy === dayKey + '|' + period
                const empty = !r.dishes.length
                return (
                  <div>
                    <button
                      type="button"
                      className="btn gold sm"
                      disabled={empty || !!recapBusy}
                      onClick={() => printRecap(day, period)}
                    >
                      {busy ? 'Impression…' : 'Imprimer'}
                    </button>
                    <div className="mut mt-1 text-xs">
                      {empty ? '—' : r.list.length + ' cmd · ' + M(r.total)}
                    </div>
                  </div>
                )
              }
              return (
                <tr key={dayKey} className="bd border-t">
                  <td className="py-2 font-semibold">
                    {day.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' })}
                  </td>
                  <td className="py-2">{cell('matin', matin)}</td>
                  <td className="py-2">{cell('soir', soir)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <div className="card p-3 lg:col-span-2">
          <h3 className="serif mb-3 text-sm font-bold">Revenus &amp; dépenses (7 jours)</h3>
          <div className="flex h-40 items-end justify-between gap-2">
            {stats.byDay.map(d => (
              <div key={d.label} className="flex flex-1 flex-col items-center gap-1">
                <div className="flex h-32 w-full items-end justify-center gap-1">
                  <div
                    className="w-1/2 rounded-t"
                    style={{
                      height: d.rev ? (d.rev / stats.maxDay) * 100 + '%' : 0,
                      background: 'var(--gold)'
                    }}
                    title={'Revenus ' + M(d.rev)}
                  />
                  <div
                    className="w-1/2 rounded-t"
                    style={{
                      height: d.exp ? (d.exp / stats.maxDay) * 100 + '%' : 0,
                      background: '#d9556a'
                    }}
                    title={'Dépenses ' + M(d.exp)}
                  />
                </div>
                <span className="mut text-[.65rem]">{d.label}</span>
              </div>
            ))}
          </div>
          <div className="mut mt-2 flex gap-4 text-xs">
            <span><b style={{ color: 'var(--gold)' }}>■</b> Revenus</span>
            <span><b style={{ color: '#d9556a' }}>■</b> Dépenses</span>
          </div>
        </div>

        <div className="card p-3">
          <h3 className="serif mb-3 text-sm font-bold">Paiements par moyen</h3>
          <div className="space-y-2">
            {stats.byMethod.map(m => {
              const pct = stats.rev ? Math.round((m.total / stats.rev) * 100) : 0
              return (
                <div key={m.label}>
                  <div className="flex justify-between text-xs">
                    <span>{m.label}</span>
                    <span className="mut">
                      {M(m.total)} · {pct}%
                    </span>
                  </div>
                  <div className="mt-1 h-2 overflow-hidden rounded-full" style={{ background: 'rgba(255,255,255,.08)' }}>
                    <div className="h-full rounded-full" style={{ width: pct + '%', background: 'var(--gold)' }} />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>

      <div className="card p-4">
        <h3 className="serif gt mb-3 font-bold">Top des ventes</h3>
        <div className="space-y-2">
          {stats.top.map(([name, a], i) => (
            <div key={name} className="row">
              <span className="rank">#{i + 1}</span>
              <span className="flex-1 text-sm font-semibold">{name}</span>
              <div className="text-right">
                <div className="gt text-sm font-bold">{a.q} vendu{a.q > 1 ? 's' : ''}</div>
                <div className="mut text-xs">{M(a.r)}</div>
              </div>
            </div>
          ))}
          {!stats.top.length && <p className="mut text-sm">Pas encore de ventes.</p>}
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <div className="card p-3">
          <h3 className="serif mb-2 font-bold">Paiements reçus</h3>
          <div className="max-h-80 overflow-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="mut text-left">
                  <th className="pb-1">Date</th>
                  <th>Table</th>
                  <th>Moyen</th>
                  <th className="text-right">Montant</th>
                </tr>
              </thead>
              <tbody>
                {stats.pays.slice(0, 60).map((p, i) => (
                  <tr key={i} className="bd border-t">
                    <td className="py-1">{dt(p.t)}</td>
                    <td>{p.table}</td>
                    <td>{OP_LABEL[p.op] || p.op}</td>
                    <td className="gt text-right font-bold">{M(p.amt)}</td>
                  </tr>
                ))}
                {!stats.pays.length && (
                  <tr>
                    <td colSpan={4} className="mut py-3 text-center">
                      Aucun paiement enregistré.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card p-3">
          <h3 className="serif mb-2 font-bold">Dépenses (stock, charges)</h3>
          <div className="mb-2 flex gap-2">
            <input
              className="inp"
              placeholder="Produit (gaz, charbon…)"
              value={label}
              onChange={e => setLabel(e.target.value)}
              maxLength={120}
            />
            <input
              type="number"
              className="inp"
              style={{ maxWidth: 110 }}
              placeholder="MRU"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              min="1"
            />
            <button className="btn gold" onClick={saveExpense}>
              Ajouter
            </button>
          </div>
          <div className="max-h-64 overflow-auto">
            {expenses.map(e => (
              <div key={e.id} className="bd flex items-center gap-2 border-t py-1.5 text-sm">
                <span className="flex-1">{e.n}</span>
                <span className="mut text-xs">{dt(e.t)}</span>
                <b className="text-red-300">{M(e.p)}</b>
                <button className="btn sm red" onClick={() => deleteExpense(e.id)} aria-label="Supprimer">
                  <Icon name="trash" size={12} />
                </button>
              </div>
            ))}
            {!expenses.length && <p className="mut py-2 text-sm">Aucune dépense enregistrée.</p>}
          </div>
        </div>
      </div>
    </div>
  )
}
