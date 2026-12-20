'use client'

import { useEffect, useMemo, useState } from 'react'
import { M, countedOrders, serviceDayKey, serviceDayWindow, shiftDayKey } from '@/lib/config'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { addFixedCharge, deleteFixedCharge, listFixedCharges, listLosses, safeQuery } from '@/lib/api/pilier78'
import { listIngredients, listRecipes, listRecipeOptions } from '@/lib/api/pilier78'
import { Bars, Curve, Donut, HBars, Legend, SegTabs } from './Charts'

const KPI = ({ label, value, sub, tone = '' }) => (
  <div className="card p-4">
    <div className="mut text-sm">{label}</div>
    <div className={'serif mt-1 text-2xl font-bold ' + tone}>{value}</div>
    {sub && <div className="mut mt-1 text-xs">{sub}</div>}
  </div>
)

// Périodes en jours de SERVICE (7h -> 7h, UTC = Nouakchott), jamais le
// jour calendaire ni le fuseau de l'appareil : après minuit, la soirée
// de la veille compte encore dans son jour de service.
const parseAmount = v => Number(String(v ?? '').replace(/[\s\u00a0\u202f]/g, '').replace(',', '.'))

const toCsv = rows => rows.map(r => r.map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\n')

/**
 * Comptabilité (Pilier 8).
 * - Recettes (paiements encaissés) vs Dépenses (dépenses + charges fixes)
 *   vs Bénéfice net réel, sur la période choisie (7 / 30 jours).
 * - Marge / food cost par plat = prix − coût ingrédients (fiches RecipesTab).
 * - Seuil de rentabilité journalier = charges fixes du mois / 30 / taux de
 *   marge moyen (recettes à atteindre chaque jour pour couvrir les fixes).
 * - Export CSV (Blob, téléchargement, s'ouvre dans Excel) + Imprimer / PDF.
 *   Pas de bouton .xlsx : SheetJS n'est pas dans le projet, un bouton qui
 *   ne fait qu'afficher une erreur est un bouton mort.
 * Nécessite supabase/13_pilier78.sql pour charges fixes et pertes.
 */
export default function AccountingTab() {
  const { orders, expenses, menu } = usePos()
  const [period, setPeriod] = useState(30)
  const [charges, setCharges] = useState([])
  const [losses, setLosses] = useState([])
  const [ingredients, setIngredients] = useState([])
  const [recipes, setRecipes] = useState([])
  const [options, setOptions] = useState([])
  const [label, setLabel] = useState('')
  const [amount, setAmount] = useState('')
  const [freq, setFreq] = useState('mensuel')
  const [chargeBusy, setChargeBusy] = useState(false)
  const [deletingCharge, setDeletingCharge] = useState(null)

  useEffect(() => {
    safeQuery(listFixedCharges).then(r => r && setCharges(r))
    safeQuery(listLosses).then(r => r && setLosses(r))
    safeQuery(listIngredients).then(r => r && setIngredients(r))
    safeQuery(listRecipes).then(r => r && setRecipes(r))
    safeQuery(listRecipeOptions).then(r => r && setOptions(r))
  }, [])

  const ingById = useMemo(() => Object.fromEntries(ingredients.map(i => [i.id, i])), [ingredients])
  const unitCost = ing => {
    const q = Number(ing?.purchase_unit_qty || 0)
    return q > 0 ? Number(ing.purchase_price || 0) / q : 0
  }
  const dishCost = useMemo(() => {
    const map = {}
    menu.forEach(m => {
      let c = 0
      recipes.filter(r => r.menu_item_id === m.id).forEach(r => { c += Number(r.qty) * unitCost(ingById[r.ingredient_id]) })
      options.filter(o => o.menu_item_id === m.id && o.required).forEach(o => { c += Number(o.qty) * unitCost(ingById[o.ingredient_id]) })
      map[m.id] = c
    })
    return map
  }, [menu, recipes, options, ingById])

  const stats = useMemo(() => {
    const svcToday = serviceDayKey(Date.now())
    const since = serviceDayWindow(shiftDayKey(svcToday, -(period - 1))).start
    // Récap ouverte : pas une recette. Annulées exclues des paiements.
    const realOrders = countedOrders(orders).filter(o => o.status !== 'annule')
    // Même horloge que Statistiques : recette ET food cost classés sur
    // l'heure d'OUVERTURE de la commande (o.t), pas sur l'heure du
    // paiement — une commande du soir payée après minuit reste dans son
    // service, et marge/food cost portent sur exactement les mêmes
    // commandes que la recette.
    const periodOrders = realOrders.filter(o => o.t >= since)
    const pays = periodOrders.flatMap(o => o.pays)
    const rev = pays.reduce((a, p) => a + p.amt, 0)
    const expVar = expenses.filter(e => e.t >= since).reduce((a, e) => a + e.p, 0)
    const fixedMonthly = charges.reduce((a, c) => a + (c.frequency === 'mensuel' ? Number(c.amount) : c.frequency === 'annuel' ? Number(c.amount) / 12 : Number(c.amount) * 30), 0)
    const fixedPeriod = fixedMonthly * ((period === 1 ? 1 : period) / 30)
    const totalExp = expVar + fixedPeriod
    const net = rev - totalExp
    // Food cost des ventes de la période (lignes vendues × coût fiche),
    // sur les mêmes commandes (heure d'ouverture) que la recette ci-dessus.
    let foodCost = 0
    let soldQty = 0
    periodOrders.forEach(o => o.items.forEach(i => {
      soldQty += i.qty
      foodCost += i.qty * (dishCost[i.menu_item_id] || 0)
    }))
    const marginRate = rev > 0 ? (rev - foodCost) / rev : 0
    const dailyFixed = fixedMonthly / 30
    const breakEvenDaily = marginRate > 0 ? dailyFixed / marginRate : null
    const lossCost = losses.filter(l => new Date(l.created_at).getTime() >= since).reduce((a, l) => {
      const ing = ingById[l.ingredient_id]
      return a + Number(l.qty) * unitCost(ing)
    }, 0)
    const nDays = period === 1 ? 7 : period
    const seriesLabel = nDays + ' derniers jours'
    const series = [...Array(nDays)].map((_, i) => {
      const key = shiftDayKey(svcToday, i - (nDays - 1))
      const d = new Date(key + 'T12:00:00Z')
      return { label: d.toLocaleDateString('fr-FR', { ...(nDays > 7 ? { day: '2-digit', month: '2-digit' } : { weekday: 'short', day: '2-digit' }), timeZone: 'UTC' }),
        a: realOrders.filter(o => serviceDayKey(o.t) === key).flatMap(o => o.pays).reduce((x, p) => x + p.amt, 0),
        b: expenses.filter(e => serviceDayKey(e.t) === key).reduce((x, e) => x + e.p, 0) }
    })
    let cum = 0
    const curve = series.map(d => ({ label: d.label, value: (cum += d.a - d.b) }))
    return { rev, expVar, fixedMonthly, fixedPeriod, totalExp, net, foodCost, soldQty, marginRate, dailyFixed, breakEvenDaily, lossCost, series, seriesLabel, curve }
  }, [orders, expenses, charges, losses, period, dishCost, ingById])

  const margins = useMemo(() => menu.map(m => {
    const cost = dishCost[m.id] || 0
    return { name: m.name, price: m.price, cost, margin: m.price - cost, rate: m.price > 0 ? (m.price - cost) / m.price : 0, hasRecipe: recipes.some(r => r.menu_item_id === m.id) }
  }).sort((a, b) => a.rate - b.rate), [menu, dishCost, recipes])

  const addCharge = async () => {
    if (chargeBusy) return
    if (!label.trim() || !(parseAmount(amount) > 0)) return toast('Libellé et montant requis', 'error')
    setChargeBusy(true)
    try {
      const row = await safeQuery(() => addFixedCharge({ label: label.trim(), amount: parseAmount(amount), frequency: freq }))
      if (row) {
        toast('Charge fixe ajoutée')
        setLabel('')
        setAmount('')
        setCharges(c => [...c, row])
      }
    } finally {
      setChargeBusy(false)
    }
  }

  // Impression : globals.css ne montre que #print-area par défaut ; on
  // marque le body le temps de l'impression pour rendre la compta visible.
  const printAccounting = () => {
    document.body.classList.add('printing-accounting')
    // Aperçu blanc (bug) : l'ancien setTimeout(1000) retirait la classe
    // pendant que l'aperçu Chrome, en direct, était encore ouvert.
    // On ne nettoie qu'à la fermeture (afterprint), avec un filet de
    // sécurité long si afterprint ne vient jamais.
    let timer = null
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      document.body.classList.remove('printing-accounting')
      window.removeEventListener('afterprint', cleanup)
    }
    window.addEventListener('afterprint', cleanup)
    timer = setTimeout(cleanup, 60_000)
    // Laisser le navigateur appliquer la classe avant l'aperçu.
    requestAnimationFrame(() => window.print())
  }

  const exportCsv = () => {
    const rows = [
      ['Ridwane Restaurant — Comptabilité', `Période : ${period} jours`],
      [],
      ['Recettes', stats.rev],
      ['Dépenses variables', stats.expVar],
      ['Charges fixes (période)', Math.round(stats.fixedPeriod)],
      ['Dépenses totales', Math.round(stats.totalExp)],
      ['Bénéfice net', Math.round(stats.net)],
      ['Food cost', Math.round(stats.foodCost)],
      ['Taux de marge', Math.round(stats.marginRate * 100) + ' %'],
      ['Seuil de rentabilité / jour', stats.breakEvenDaily ? Math.round(stats.breakEvenDaily) : '—'],
      [],
      ['Plat', 'Prix', 'Coût ingrédients', 'Marge', 'Taux'],
      ...margins.map(m => [m.name, m.price, Math.round(m.cost), Math.round(m.margin), Math.round(m.rate * 100) + ' %'])
    ]
    const blob = new Blob(['\ufeff' + toCsv(rows)], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `comptabilite-ridwane-${period}j.csv`
    a.click()
    URL.revokeObjectURL(a.href)
    toast('CSV exporté')
  }

  return (
    <div className="rw-dash rw-accounting">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="serif flex-1 text-xl font-bold">Comptabilité</h2>
        <SegTabs value={period} onChange={setPeriod} options={[
          { value: 1, label: "Aujourd'hui" }, { value: 7, label: '7 jours' }, { value: 30, label: '30 jours' }
        ]} />
        <button className="btn sm no-print" onClick={exportCsv} title="Fichier CSV, s’ouvre dans Excel">Export CSV (Excel)</button>
        <button className="btn sm no-print" onClick={printAccounting}>Imprimer / PDF</button>
      </div>

      <div className="rw-hero">
        <div className="rw-hero-main">
          <small>Bénéfice net réel · {period === 1 ? "aujourd'hui" : period + ' jours'}</small>
          <div className="rw-hero-total">{M(Math.round(stats.net))}</div>
          <div className="rw-hero-sub">Recettes {M(stats.rev)} · dépenses {M(Math.round(stats.totalExp))} · marge {Math.round(stats.marginRate * 100)} %</div>
          <div className="rw-hero-sub">Seuil de rentabilité : <b>{stats.breakEvenDaily ? M(Math.round(stats.breakEvenDaily)) + ' / jour' : '—'}</b></div>
        </div>
        <Donut data={[
          { label: 'Dépenses variables', value: Math.round(stats.expVar) },
          { label: 'Charges fixes', value: Math.round(stats.fixedPeriod) },
          { label: 'Bénéfice net', value: Math.max(0, Math.round(stats.net)) }
        ]} center={M(stats.rev)} sub="recettes" />
      </div>

      <div className="rw-kpis">
        {[
          ['Recettes', M(stats.rev), period === 1 ? "aujourd'hui" : period + ' jours'],
          ['Dépenses', M(Math.round(stats.totalExp)), 'variables ' + M(stats.expVar) + ' · fixes ' + M(Math.round(stats.fixedPeriod))],
          ['Bénéfice net réel', M(Math.round(stats.net)), 'food cost ' + M(Math.round(stats.foodCost))],
          ['Seuil / jour', stats.breakEvenDaily ? M(Math.round(stats.breakEvenDaily)) : '—', 'fixes ' + M(Math.round(stats.dailyFixed)) + '/j'],
          ['Taux de marge', Math.round(stats.marginRate * 100) + ' %', 'après food cost'],
          ['Food cost', M(Math.round(stats.foodCost)), stats.soldQty + ' article(s) vendu(s)'],
          ['Pertes', M(Math.round(stats.lossCost)), 'stock perdu'],
          ['Charges fixes / mois', M(Math.round(stats.fixedMonthly)), charges.length + ' charge(s)']
        ].map(([l, v, sub]) => (
          <div key={l} className="card rw-kpi"><small>{l}</small><b>{v}</b><span className="rw-kpi-sub">{sub}</span></div>
        ))}
      </div>

      <div className="rw-grid2">
        <div className="card rw-panel">
          <h3>Où part l&apos;argent</h3>
          <div className="rw-donut-wrap">
            <Donut data={[
              { label: 'Dépenses variables', value: Math.round(stats.expVar) },
              { label: 'Charges fixes', value: Math.round(stats.fixedPeriod) },
              { label: 'Bénéfice net', value: Math.max(0, Math.round(stats.net)) }
            ]} center={M(stats.rev)} sub="recettes" />
            <Legend fmt={M} data={[
              { label: 'Dépenses variables', value: Math.round(stats.expVar) },
              { label: 'Charges fixes', value: Math.round(stats.fixedPeriod) },
              { label: 'Bénéfice net', value: Math.max(0, Math.round(stats.net)) }
            ]} />
          </div>
        </div>
        <div className="card rw-panel">
          <h3>Marge par plat</h3>
          <HBars fmt={v => M(Math.round(v))} data={[...margins].sort((a, b) => b.margin - a.margin).slice(0, 8).map(m => ({ label: m.name, sub: Math.round(m.rate * 100) + ' %', value: m.margin }))} />
        </div>
        <div className="card rw-panel">
          <h3>Recettes &amp; dépenses par jour <span className="mut text-xs font-normal">({stats.seriesLabel})</span></h3>
          <Bars data={stats.series} fmt={M} />
          <div className="rw-legend-keys"><span>■ Recettes</span><span>■ Dépenses</span></div>
        </div>
        <div className="card rw-panel">
          <h3>Bénéfice cumulé <span className="mut text-xs font-normal">({stats.seriesLabel})</span></h3>
          <Curve data={stats.curve} fmt={M} />
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <div className="card p-4">
          <h3 className="serif mb-3 font-bold">Marge / food cost par plat</h3>
          <div className="max-h-80 space-y-1 overflow-auto text-sm">
            {margins.map(m => (
              <div key={m.name} className="row">
                <span className="flex-1">
                  {m.name} {!m.hasRecipe && <span className="mut text-xs">(sans recette)</span>}
                </span>
                <span className="mut text-xs">prix {M(m.price)} · coût {M(Math.round(m.cost))}</span>
                <b className={m.margin >= 0 ? 'text-emerald-400' : 'text-red-300'}>
                  {M(Math.round(m.margin))} · {Math.round(m.rate * 100)} %
                </b>
              </div>
            ))}
            {!margins.length && <p className="mut text-sm">Aucun plat au menu.</p>}
          </div>
        </div>

        <div className="card p-4">
          <h3 className="serif mb-3 font-bold">Charges fixes (loyer, salaires, abonnements…)</h3>
          <div className="no-print mb-3 grid gap-2 sm:grid-cols-4">
            <input className="inp sm:col-span-2" placeholder="Libellé (ex. Loyer)" value={label} onChange={e => setLabel(e.target.value)} />
            <input type="number" inputMode="decimal" className="inp" placeholder="Montant MRU" min="1" value={amount} onChange={e => setAmount(e.target.value)} />
            <select className="inp" value={freq} onChange={e => setFreq(e.target.value)}>
              <option value="mensuel">/ mois</option>
              <option value="annuel">/ an</option>
              <option value="journalier">/ jour</option>
            </select>
            <button className="btn gold sm:col-span-4" onClick={addCharge} disabled={chargeBusy}>{chargeBusy ? 'Ajout…' : '+ Ajouter la charge'}</button>
          </div>
          <div className="space-y-1 text-sm">
            {charges.map(c => (
              <div key={c.id} className="row">
                <span className="flex-1">{c.label}</span>
                <span className="mut text-xs">{c.frequency}</span>
                <b>{M(c.amount)}</b>
                <button className="btn sm red no-print" disabled={deletingCharge === c.id} onClick={async () => {
                  if (deletingCharge !== null) return
                  setDeletingCharge(c.id)
                  try {
                    const ok = await safeQuery(() => deleteFixedCharge(c.id))
                    if (ok === null) return // erreur déjà signalée par safeQuery
                    if (ok.length) {
                      setCharges(cs => cs.filter(x => x.id !== c.id))
                      toast('Charge fixe supprimée')
                    } else {
                      // 0 ligne supprimée (déjà partie sur un autre appareil,
                      // ou refus RLS) : on resynchronise l'écran sur la base
                      // au lieu de retirer une charge peut-être encore là.
                      toast('Charge introuvable en base : liste rechargée', 'error')
                      const fresh = await safeQuery(listFixedCharges)
                      if (fresh) setCharges(fresh)
                    }
                  } finally {
                    setDeletingCharge(null)
                  }
                }}>×</button>
              </div>
            ))}
            {!charges.length && <p className="mut text-sm">Aucune charge fixe. Ajoutez le loyer, les salaires… pour calculer le seuil de rentabilité.</p>}
          </div>
          <p className="mut mt-3 text-xs">
            Seuil de rentabilité journalier = charges fixes du mois ÷ 30 ÷ taux de marge moyen.
            Autrement dit : le chiffre d’affaires à faire chaque jour pour couvrir les charges fixes.
          </p>
        </div>
      </div>
    </div>
  )
}
