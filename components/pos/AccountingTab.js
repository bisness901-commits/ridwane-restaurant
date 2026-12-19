'use client'

import { useEffect, useMemo, useState } from 'react'
import { M } from '@/lib/config'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { addFixedCharge, deleteFixedCharge, listFixedCharges, listLosses, safeQuery } from '@/lib/api/pilier78'
import { listIngredients, listRecipes, listRecipeOptions } from '@/lib/api/pilier78'

const KPI = ({ label, value, sub, tone = '' }) => (
  <div className="card p-4">
    <div className="mut text-sm">{label}</div>
    <div className={'serif mt-1 text-2xl font-bold ' + tone}>{value}</div>
    {sub && <div className="mut mt-1 text-xs">{sub}</div>}
  </div>
)

const toCsv = rows => rows.map(r => r.map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\n')

/**
 * Comptabilité (Pilier 8).
 * - Recettes (paiements encaissés) vs Dépenses (dépenses + charges fixes)
 *   vs Bénéfice net réel, sur la période choisie (7 / 30 jours).
 * - Marge / food cost par plat = prix − coût ingrédients (fiches RecipesTab).
 * - Seuil de rentabilité journalier = charges fixes du mois / 30 / taux de
 *   marge moyen (recettes à atteindre chaque jour pour couvrir les fixes).
 * - Export CSV (Blob, téléchargement) + Imprimer / PDF (window.print).
 *   .xlsx uniquement si SheetJS (window.XLSX) est présent — il ne l'est pas
 *   dans ce projet (pas de dépendance sheetjs) : le bouton propose le CSV.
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
    const since = Date.now() - period * 864e5
    const pays = orders.flatMap(o => o.pays).filter(p => p.t >= since)
    const rev = pays.reduce((a, p) => a + p.amt, 0)
    const expVar = expenses.filter(e => e.t >= since).reduce((a, e) => a + e.p, 0)
    const fixedMonthly = charges.reduce((a, c) => a + (c.frequency === 'mensuel' ? Number(c.amount) : c.frequency === 'annuel' ? Number(c.amount) / 12 : Number(c.amount) * 30), 0)
    const fixedPeriod = fixedMonthly * (period / 30)
    const totalExp = expVar + fixedPeriod
    const net = rev - totalExp
    // Food cost des ventes de la période (lignes vendues × coût fiche).
    let foodCost = 0
    let soldQty = 0
    orders.filter(o => o.t >= since).forEach(o => o.items.forEach(i => {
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
    return { rev, expVar, fixedMonthly, fixedPeriod, totalExp, net, foodCost, soldQty, marginRate, dailyFixed, breakEvenDaily, lossCost }
  }, [orders, expenses, charges, losses, period, dishCost, ingById])

  const margins = useMemo(() => menu.map(m => {
    const cost = dishCost[m.id] || 0
    return { name: m.name, price: m.price, cost, margin: m.price - cost, rate: m.price > 0 ? (m.price - cost) / m.price : 0, hasRecipe: recipes.some(r => r.menu_item_id === m.id) }
  }).sort((a, b) => a.rate - b.rate), [menu, dishCost, recipes])

  const addCharge = async () => {
    if (!label.trim() || !(Number(amount) > 0)) return toast('Libellé et montant requis', 'error')
    const row = await safeQuery(() => addFixedCharge({ label, amount, frequency: freq }))
    if (row) {
      toast('Charge fixe ajoutée')
      setLabel('')
      setAmount('')
      setCharges(c => [...c, row])
    }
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

  const exportXlsx = () => {
    if (typeof window !== 'undefined' && window.XLSX) {
      toast('SheetJS détecté : export .xlsx à brancher (window.XLSX présent)', 'error')
    } else {
      toast('Pas de SheetJS dans ce projet : utilisez l’export CSV (compatible Excel)', 'error')
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="serif flex-1 text-xl font-bold">Comptabilité</h2>
        {[7, 30].map(p => (
          <button key={p} className={'btn sm ' + (period === p ? 'on' : '')} onClick={() => setPeriod(p)}>
            {p} jours
          </button>
        ))}
        <button className="btn sm" onClick={exportCsv}>Export CSV</button>
        <button className="btn sm" onClick={exportXlsx} title="Nécessite SheetJS (non installé)">Export .xlsx</button>
        <button className="btn sm" onClick={() => window.print()}>Imprimer / PDF</button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KPI label={`Recettes (${period} j)`} value={M(stats.rev)} tone="gt" />
        <KPI label={`Dépenses (${period} j)`} value={M(stats.totalExp)} sub={`variables ${M(stats.expVar)} · fixes ${M(Math.round(stats.fixedPeriod))}`} tone="text-red-300" />
        <KPI label="Bénéfice net réel" value={M(stats.net)} tone={stats.net >= 0 ? 'text-emerald-400' : 'text-red-300'} sub={`food cost ${M(Math.round(stats.foodCost))} · pertes ${M(Math.round(stats.lossCost))}`} />
        <KPI label="Seuil de rentabilité / jour" value={stats.breakEvenDaily ? M(Math.round(stats.breakEvenDaily)) : '—'} sub={`charges fixes ${M(Math.round(stats.dailyFixed))}/j · marge ${Math.round(stats.marginRate * 100)} %`} />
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
          <div className="mb-3 grid gap-2 sm:grid-cols-4">
            <input className="inp sm:col-span-2" placeholder="Libellé (ex. Loyer)" value={label} onChange={e => setLabel(e.target.value)} />
            <input type="number" className="inp" placeholder="Montant MRU" min="1" value={amount} onChange={e => setAmount(e.target.value)} />
            <select className="inp" value={freq} onChange={e => setFreq(e.target.value)}>
              <option value="mensuel">/ mois</option>
              <option value="annuel">/ an</option>
              <option value="journalier">/ jour</option>
            </select>
            <button className="btn gold sm:col-span-4" onClick={addCharge}>+ Ajouter la charge</button>
          </div>
          <div className="space-y-1 text-sm">
            {charges.map(c => (
              <div key={c.id} className="row">
                <span className="flex-1">{c.label}</span>
                <span className="mut text-xs">{c.frequency}</span>
                <b>{M(c.amount)}</b>
                <button className="btn sm red" onClick={async () => {
                  const ok = await safeQuery(() => deleteFixedCharge(c.id))
                  if (ok !== null) setCharges(cs => cs.filter(x => x.id !== c.id))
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
