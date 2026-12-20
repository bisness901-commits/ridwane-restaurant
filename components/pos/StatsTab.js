'use client'

import { useMemo, useState } from 'react'
import Icon from '@/components/Icon'
import { M, OP_LABEL, PAY_METHODS, TAKEAWAY_PRICE, countedOrders, dt, effUnitPrice, isTakeawayNote, periodWindow, recapWindow, rest, serviceDayKey, serviceDayWindow, shiftDayKey } from '@/lib/config'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { snapshotAge } from '@/lib/offline/cache'
import { Bars, Curve, Donut, HBars, Legend, SegTabs } from './Charts'

// Toutes les fenêtres Stats sont des fenêtres de service en UTC =
// Nouakchott (GMT), jamais le jour local de l'appareil (Primax décalé).
const parseAmount = v => Number(String(v ?? '').replace(/[\s\u00a0\u202f]/g, '').replace(',', '.'))

const KPI = ({ label, value, sub, tone = '' }) => (
  <div className="card p-4">
    <div className="mut text-sm">{label}</div>
    <div className={'serif mt-1 text-2xl font-bold ' + tone}>{value}</div>
    {sub && <div className="mut mt-1 text-xs">{sub}</div>}
  </div>
)

export default function StatsTab() {
  const { orders, expenses, addExpense, deleteExpense, tables, staff, refresh, offlineSince, menu, categories } = usePos()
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
  const [expenseBusy, setExpenseBusy] = useState(false)

  // Chiffres sans les commandes récap (ouvertes si impression ratée).
  const realOrders = useMemo(() => countedOrders(orders), [orders])

  const stats = useMemo(() => {
    // Commandes annulées exclues des paiements (leur encaissement éventuel
    // ne doit pas gonfler la recette) ; ot = heure d'ouverture, qui classe
    // la recette (règle Matin/Soir), p.t reste l'heure du paiement affiché.
    const validOrders = realOrders.filter(o => o.status !== 'annule')
    const pays = validOrders.flatMap(o => o.pays.map(p => ({ ...p, table: o.table, ot: o.t }))).sort((a, b) => b.t - a.t)
    const rev = pays.reduce((a, p) => a + p.amt, 0)
    const totalExp = expenses.reduce((a, e) => a + e.p, 0)
    // Espèces brutes reçues, puis net du tiroir : les dépenses sont payées
    // en cash, donc elles sortent du tiroir (Eod, 29/11).
    const cashGross = pays.filter(p => p.op === 'Espèces').reduce((a, p) => a + p.amt, 0)
    const cash = cashGross - totalExp
    // Reste à encaisser : commandes encore OUVERTES seulement — une
    // commande fermée impayée n'est plus payable depuis l'appli, elle ne
    // doit pas gonfler le reste à encaisser.
    const due = realOrders.filter(o => o.status !== 'annule' && !o.closed).reduce((a, o) => a + rest(o), 0)
    const today = serviceDayKey(Date.now())
    const todayCount = validOrders.filter(o => serviceDayKey(o.t) === today).length
    const closedCount = validOrders.filter(o => o.closed).length

    const agg = {}
    realOrders.filter(o => o.status !== 'annule').forEach(o => o.items.forEach(i => {
      const a = agg[i.name] || (agg[i.name] = { q: 0, r: 0 })
      a.q += i.qty
      a.r += i.qty * i.price
    }))
    const top = Object.entries(agg)
      .sort((a, b) => b[1].q - a[1].q)
      .slice(0, 5)

    const svcToday = serviceDayKey(Date.now())
    const days = [...Array(7)].map((_, i) => shiftDayKey(svcToday, i - 6))
    const byDay = days.map(key => {
      const d = new Date(key + 'T12:00:00Z')
      return {
        label: d.toLocaleDateString('fr-FR', { weekday: 'short', day: '2-digit', timeZone: 'UTC' }),
        rev: pays.filter(p => serviceDayKey(p.ot) === key).reduce((a, p) => a + p.amt, 0),
        exp: expenses.filter(e => serviceDayKey(e.t) === key).reduce((a, e) => a + e.p, 0)
      }
    })
    const maxDay = Math.max(1, ...byDay.map(d => Math.max(d.rev, d.exp)))
    const byMethod = PAY_METHODS.map(m => ({
      label: m,
      total: pays.filter(p => p.op === m).reduce((a, p) => a + p.amt, 0)
    }))
    return { pays, rev, cash, cashGross, due, todayCount, closedCount, top, byDay, maxDay, byMethod, totalExp }
  }, [realOrders, expenses, tables])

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
    // Jour de service courant : après minuit (et jusqu'à 7h) c'est encore
    // le service de la veille — « Aujourd'hui », Matin et Soir sans date
    // choisie visent ce service-là, pas le jour calendaire.
    const svcToday = serviceDayKey(now.getTime())
    // La date choisie ne vaut que pour le jour précis / Matin / Soir :
    // « Aujourd'hui » (et 7/30 jours) vise toujours le service courant,
    // jamais la date restée dans le sélecteur.
    const dayUTC = (repPeriod === 'day' || repPeriod === 'matin' || repPeriod === 'soir') ? repDay || null : null
    const inPeriod = t => {
      // Fenêtres de service (lib/config.js) : jour de service 7h->7h,
      // Matin 7h-16h, Soir 16h-2h + trou 2h-7h classé soir de la veille.
      if (repPeriod === '30d') return t >= serviceDayWindow(shiftDayKey(svcToday, -29)).start
      if (repPeriod === '7d') return t >= serviceDayWindow(shiftDayKey(svcToday, -6)).start
      if (repPeriod === 'matin' || repPeriod === 'soir') {
        const { start, end } = periodWindow(dayUTC || svcToday, repPeriod)
        return t >= start && t < end
      }
      const { start, end } = serviceDayWindow(dayUTC || svcToday)
      return t >= start && t < end
    }
    // Recette classée sur l'heure d'OUVERTURE de la commande (o.t), pas
    // sur l'heure du paiement : une commande du soir payée après minuit
    // reste dans le soir. Annulées exclues.
    const ps = realOrders.filter(o => o.status !== 'annule' && inPeriod(o.t)).flatMap(o => o.pays)
    const rev = ps.reduce((a, p) => a + p.amt, 0)
    const exp = expenses.filter(e => inPeriod(e.t)).reduce((a, e) => a + e.p, 0)
    const cashGross = ps.filter(p => p.op === 'Espèces').reduce((a, p) => a + p.amt, 0)
    const byMethod = PAY_METHODS.map(m => ({
      label: m,
      total: ps.filter(p => p.op === m).reduce((a, p) => a + p.amt, 0)
    }))
    const periodOrders = realOrders.filter(o => o.status !== 'annule' && inPeriod(o.t))
    const orderCount = periodOrders.length
    const openCount = periodOrders.filter(o => !o.closed).length
    const dayLabel = dayUTC
      ? new Date(dayUTC + 'T12:00:00Z').toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })
      : ''
    const label =
      repPeriod === '7d' ? '7 derniers jours'
      : repPeriod === '30d' ? '30 derniers jours'
      : repPeriod === 'day' && dayUTC ? 'du ' + dayLabel
      : repPeriod === 'matin' ? (dayUTC ? 'du matin du ' + dayLabel + ' (7h–16h)' : 'du matin (7h–16h)')
      : repPeriod === 'soir' ? (dayUTC ? 'du soir du ' + dayLabel + ' (16h–2h, retards 2h–7h inclus)' : 'du soir (16h–2h, retards 2h–7h inclus)')
      : 'du jour'
    const title =
      repPeriod === '7d'
        ? 'Rapport des 7 derniers jours par moyen de paiement'
        : repPeriod === '30d'
        ? 'Rapport des 30 derniers jours par moyen de paiement'
        : repPeriod === 'day' && dayUTC
          ? 'Rapport du ' + dayLabel + ' par moyen de paiement'
          : repPeriod === 'matin'
            ? 'Rapport du matin' + (dayUTC ? ' du ' + dayLabel : '') + ' (7h–16h) par moyen de paiement'
            : repPeriod === 'soir'
              ? 'Rapport du soir' + (dayUTC ? ' du ' + dayLabel : '') + ' (16h–2h, retards 2h–7h inclus) par moyen de paiement'
              : 'Rapport du jour par moyen de paiement'
    // Libellé court pour les cartes du haut.
    const shortLabel =
      repPeriod === '7d' ? '(7 j)'
      : repPeriod === '30d' ? '(30 j)'
      : repPeriod === 'matin' ? 'du matin (7h–16h)'
      : repPeriod === 'soir' ? 'du soir (16h–2h)'
      : repPeriod === 'day' && dayUTC ? 'du ' + dayLabel
      : 'du jour'
    const nDays = repPeriod === '30d' ? 30 : 7
    const seriesLabel = nDays + ' derniers jours'
    const series = [...Array(nDays)].map((_, i) => {
      const key = shiftDayKey(svcToday, i - (nDays - 1))
      const d = new Date(key + 'T12:00:00Z')
      return { label: d.toLocaleDateString('fr-FR', { ...(nDays > 7 ? { day: '2-digit', month: '2-digit' } : { weekday: 'short', day: '2-digit' }), timeZone: 'UTC' }),
        a: realOrders.filter(o => o.status !== 'annule' && serviceDayKey(o.t) === key).flatMap(o => o.pays).reduce((x, p) => x + p.amt, 0),
        b: expenses.filter(e => serviceDayKey(e.t) === key).reduce((x, e) => x + e.p, 0) }
    })
    let cum = 0
    const curve = series.map(d => ({ label: d.label, value: (cum += d.a - d.b) }))
    const catOf = {}; (menu || []).forEach(m => { catOf[m.id] = m.cat })
    const catLabel = {}; (categories || []).forEach(c => { catLabel[c.slug] = c.label })
    const catAgg = {}
    periodOrders.forEach(o => (o.items || []).forEach(i => {
      const k = catLabel[catOf[i.menu_item_id]] || 'Autres'
      catAgg[k] = (catAgg[k] || 0) + i.qty * i.price
    }))
    const byCategory = Object.entries(catAgg).map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value)
    const avgBasket = orderCount ? Math.round(periodOrders.reduce((a, o) => a + (o.items || []).reduce((x, i) => x + i.qty * i.price, 0), 0) / orderCount) : 0
    return { label, title, shortLabel, rev, exp, cashGross, cashNet: cashGross - exp, mobile: rev - cashGross, benefit: rev - exp, byMethod, orderCount, openCount, series, seriesLabel, curve, byCategory, avgBasket }
  }, [realOrders, expenses, repPeriod, repDay, menu, categories])

  const saveExpense = async () => {
    if (expenseBusy) return
    if (!label.trim() || !(parseAmount(amount) > 0)) return toast('Produit et prix requis', 'error')
    setExpenseBusy(true)
    try {
      const ok = await addExpense(label.trim(), parseAmount(amount))
      if (ok) {
        setLabel('')
        setAmount('')
      }
    } finally {
      setExpenseBusy(false)
    }
  }

  // ——— Récap tickets (Eod, 28/11) ———
  // Jours affichés : les 7 derniers jours, du plus ancien à aujourd'hui
  // (comme le croquis d'Eod : 27/11 puis 28/11).
  const recapDays = useMemo(() => {
    // 7 derniers jours de SERVICE (UTC = Nouakchott) : après minuit, la
    // dernière ligne est le service de la veille, dont le soir continue.
    const svcToday = serviceDayKey(Date.now())
    return [...Array(7)].map((_, i) => new Date(shiftDayKey(svcToday, i - 6) + 'T00:00:00Z'))
  }, [])

  // Agrégation des commandes d'un jour + période (matin 7h–16h / soir
  // 16h–6h du matin le lendemain, Eod 28/11). Exclut les commandes
  // annulées et les récaps (pour ne pas compter deux fois le même article).
  const recapFor = (day, period) => {
    const y = day.getUTCFullYear()
    const mo = day.getUTCMonth()
    const dd = day.getUTCDate()
    // Soir récap : jusqu'à 6h du matin le lendemain (exception documentée
    // dans lib/config.js : le classement Soir va jusqu'à 7h, le récap
    // imprimé s'arrête à 6h).
    const { start, end } = recapWindow(y, mo, dd, period)
    const list = realOrders.filter(o => o.t >= start && o.t < end && o.status !== 'annule')
    const agg = new Map()
    for (const o of list) {
      for (const i of o.items || []) {
        if (!i.menu_item_id || !(i.qty > 0)) continue
        // Une ligne « Emporté » sort à 60 MRU (Eod, 04/12) : on sépare les
        // unités emportées des unités sur place du même plat, sinon elles
        // fusionneraient au prix du menu (50).
        const tw = isTakeawayNote(i.note)
        // Prix de la LIGNE vendue, pas prix menu actuel : si le prix du
        // plat a changé pendant la période, chaque prix garde sa propre
        // ligne d'agrégation — sinon tout le récap sortait au premier
        // prix rencontré et le total était faux.
        const unitPrice = effUnitPrice(i)
        const key = i.menu_item_id + '::' + (tw ? 'E' : '') + '::' + unitPrice
        const a = agg.get(key) || { menu_item_id: i.menu_item_id, name: i.name, price: unitPrice, qty: 0, takeaway: tw }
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
    const dayKey = day.toISOString().slice(0, 10)
    const key = dayKey + '|' + period
    if (recapBusy) return
    const { list, dishes, total } = recapFor(day, period)
    if (!dishes.length) {
      toast('Aucune commande ' + (period === 'matin' ? 'le matin' : 'le soir') + ' ce jour-là.', 'error')
      return
    }
    // Table RÉELLE du restaurant (prop tables), active et libre : aucune
    // commande ouverte dessus. Jamais un code en dur d'un autre restaurant.
    const openSet = new Set(orders.filter(o => !o.closed).map(o => o.tableCode))
    const table = (tables || []).find(t => t.code && t.is_active !== false && !openSet.has(t.code))?.code
    if (!table) {
      toast('Aucune table active libre pour le récap.', 'error')
      return
    }
    // Toutes les lignes, sans troncature : découpées en plusieurs
    // commandes récap de 40 lignes max (99 max par ligne, « suite » si
    // besoin). Les lignes Emporté portent la note « Emporté » (60 MRU).
    // Même plat vendu à plusieurs prix de ligne : une note « prix … »
    // par prix, sinon la base fusionnerait les lignes en une seule.
    const priceBuckets = {}
    for (const d of dishes) priceBuckets[d.menu_item_id] = (priceBuckets[d.menu_item_id] || 0) + 1
    const lines = []
    for (const d of dishes) {
      let restQ = d.qty
      let first = true
      const priceNote = priceBuckets[d.menu_item_id] > 1 ? 'prix ligne ' + d.price + ' MRU' : null
      while (restQ > 0) {
        const q = Math.min(restQ, 99)
        const parts = [d.takeaway ? 'Emporté' : null, priceNote, first ? null : 'suite'].filter(Boolean)
        lines.push({ menu_item_id: d.menu_item_id, qty: q, note: parts.length ? parts.join(' · ') : null })
        first = false
        restQ -= q
      }
    }
    const chunks = []
    for (let i = 0; i < lines.length; i += 40) chunks.push(lines.slice(i, i + 40))
    const dateLabel = day.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })
    const periodLabel = period === 'matin' ? 'matin 7h-16h' : 'soir 16h-6h'
    const sb = supabaseBrowser()
    setRecapBusy(key)
    let done = 0
    const problems = []
    try {
      for (let ci = 0; ci < chunks.length; ci++) {
        const note = 'Recap ' + periodLabel + ' du ' + dateLabel + ' - ' + list.length + ' commandes' +
          (chunks.length > 1 ? ' (' + (ci + 1) + '/' + chunks.length + ')' : '')
        // Note : on ne passe PAS p_by — le RPC exige que p_by soit une
        // serveuse (role='serveur'), sinon « Serveuse inconnue ou inactive ».
        // Sans p_by, la commande est attribuée à celui qui clique (l'admin).
        const { data: orderId, error: placeErr } = await sb.rpc('staff_place_order', {
          p_table_code: table,
          p_items: chunks[ci],
          p_note: note, p_force_new: true
        })
        if (placeErr) { problems.push('partie ' + (ci + 1) + ' : ' + placeErr.message); break }
        // Attente de l'impression (Primax, impression auto), max 60 s.
        let printed = false
        for (let i = 0; i < 20; i++) {
          await new Promise(r => setTimeout(r, 3000))
          const { data: tix } = await sb.from('order_tickets').select('printed_at').eq('order_id', orderId)
          if (tix?.some(t => t.printed_at)) { printed = true; break }
        }
        if (!printed) {
          problems.push('partie ' + (ci + 1) + ' non imprimée (commande récap laissée ouverte sur ' + table + ', parties suivantes non tentées)')
          break
        }
        // Annulée (statut annule), jamais supprimée définitivement.
        const { error: delErr } = await sb.rpc('staff_cancel_order', { p_order: orderId })
        if (delErr) {
          problems.push('partie ' + (ci + 1) + ' imprimée mais non annulée : ' + delErr.message + ' (parties suivantes non tentées)')
          break
        }
        done++
      }
      // Toast de succès seulement si TOUT est imprimé ET annulé.
      if (done === chunks.length) {
        toast('Ticket ' + periodLabel + ' du ' + dateLabel + ' imprimé (' + M(total) + ')' +
          (chunks.length > 1 ? ' en ' + chunks.length + ' tickets' : '') + '.')
      } else {
        toast('Récap ' + periodLabel + ' du ' + dateLabel + ' incomplet : ' + done + '/' + chunks.length +
          ' partie(s) OK. ' + problems.join(' · ') +
          ' Vérifie l’Impression auto sur le Primax ; une commande récap restée ouverte est non payable, invisible en Liste paiement, et peut être réimprimée (bouton Bon) ou annulée depuis Commandes.', 'error')
      }
      refresh()
    } catch (e) {
      toast('Impossible d’imprimer le récap : ' + e.message, 'error')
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
      <div className="rw-dash">
      <SegTabs value={repPeriod} onChange={v => { if (v === 'today') setRepDay(''); setRepPeriod(v) }} options={[
        { value: 'today', label: "Aujourd'hui" }, { value: '7d', label: '7 jours' }, { value: '30d', label: '30 jours' },
        { value: 'matin', label: 'Matin 7h–16h' }, { value: 'soir', label: 'Soir 16h–2h' }
      ]} />
      <input type="date" className="inp" style={{ maxWidth: 190 }} value={repDay}
        onChange={e => { setRepDay(e.target.value); if (e.target.value) setRepPeriod('day') }} aria-label="Choisir un jour" />

      <div className="rw-hero">
        <div className="rw-hero-main">
          <small>Recette {rep.label}</small>
          <div className="rw-hero-total">{M(rep.rev)}</div>
          <div className="rw-hero-sub">{rep.orderCount} commande(s) · {rep.openCount} en cours · panier moyen {M(rep.avgBasket)}</div>
          <div className="rw-hero-sub">Bénéfice {rep.label} : <b>{M(rep.benefit)}</b></div>
        </div>
        <Donut data={rep.byMethod.map(m => ({ label: m.label, value: m.total }))} center={M(rep.rev)} sub="encaissé" />
      </div>

      <div className="rw-kpis">
        {[
          ['Commandes ' + rep.shortLabel, rep.orderCount, rep.openCount + ' en cours'],
          ['Espèces (tiroir)', M(rep.cashNet), 'liquide net après dépenses'],
          ['Mobile (Bankily, Masrvi…)', M(rep.mobile), 'virements'],
          ['Reste à encaisser', M(stats.due), 'commandes non payées'],
          ['Dépenses', M(rep.exp), rep.label],
          ['Bénéfice', M(rep.benefit), 'recette − dépenses'],
          ['Panier moyen', M(rep.avgBasket), 'par commande'],
          ['Commandes fermées', stats.closedCount, 'depuis le début']
        ].map(([l, v, sub]) => (
          <div key={l} className="card rw-kpi"><small>{l}</small><b>{v}</b><span className="rw-kpi-sub">{sub}</span></div>
        ))}
      </div>

      <div className="rw-grid2">
        <div className="card rw-panel">
          <h3>{rep.title}</h3>
          <div className="rw-donut-wrap">
            <Donut data={rep.byMethod.map(m => ({ label: m.label, value: m.total }))} center={M(rep.rev)} sub={rep.label} />
            <Legend data={rep.byMethod.map(m => ({ label: m.label, value: m.total }))} fmt={M} />
          </div>
        </div>
        <div className="card rw-panel">
          <h3>Répartition par rubrique {rep.label}</h3>
          <div className="rw-donut-wrap">
            <Donut data={rep.byCategory} center={rep.byCategory.length ? M(rep.byCategory.reduce((a, c) => a + c.value, 0)) : '—'} sub="ventes" />
            <Legend data={rep.byCategory} fmt={M} />
          </div>
        </div>
        <div className="card rw-panel">
          <h3>Recettes &amp; dépenses par jour <span className="mut text-xs font-normal">({rep.seriesLabel})</span></h3>
          <Bars data={rep.series} fmt={M} />
          <div className="rw-legend-keys"><span>■ Recettes</span><span>■ Dépenses</span></div>
        </div>
        <div className="card rw-panel">
          <h3>Bénéfice cumulé <span className="mut text-xs font-normal">({rep.seriesLabel})</span></h3>
          <Curve data={rep.curve} fmt={M} />
        </div>
        <div className="card rw-panel wide">
          <h3>Top des ventes</h3>
          <HBars data={stats.top.map(([name, a]) => ({ label: name, sub: a.q + ' vendu' + (a.q > 1 ? 's' : ''), value: a.r }))} fmt={M} />
        </div>
      </div>
      </div>

      {/* Récap tickets (Eod, 28/11) : une ligne par jour de service, un
          bouton « Imprimer » par période (Matin 7h–16h, Soir 16h–6h du
          matin — le classement Soir va jusqu'à 7h, le récap jusqu'à 6h).
          Impression MANUELLE uniquement : aucune impression automatique
          n'existe dans l'appli, ne pas la promettre à l'écran. */}
      <div className="card p-4">
        <h3 className="serif mb-1 font-bold">Récap tickets</h3>
        <p className="mut mb-3 text-xs">
          Un ticket par période : toutes les commandes du jour de service, articles regroupés par plat et par prix de ligne. Impression manuelle (bouton Imprimer) : le récap du soir couvre 16h–6h.
        </p>
        <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-sm">
          <thead>
            <tr className="mut text-left text-xs">
              <th className="pb-2">Date</th>
              <th className="pb-2">Matin (7h–16h)</th>
              <th className="pb-2">Soir (16h–6h)</th>
            </tr>
          </thead>
          <tbody>
            {recapDays.map(day => {
              const dayKey = day.toISOString().slice(0, 10)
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
                    {day.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })}
                  </td>
                  <td className="py-2">{cell('matin', matin)}</td>
                  <td className="py-2">{cell('soir', soir)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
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
              type="number" inputMode="decimal"
              className="inp"
              style={{ maxWidth: 110 }}
              placeholder="MRU"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              min="1"
            />
            <button className="btn gold" onClick={saveExpense} disabled={expenseBusy}>
              {expenseBusy ? 'Ajout…' : 'Ajouter'}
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
