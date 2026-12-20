'use client'

import { useEffect, useMemo, useState } from 'react'
import { M } from '@/lib/config'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { listStock } from '@/lib/api/stock'
import {
  RECIPE_UNITS, addIngredient, listIngredients, listRecipeOptions,
  listRecipes, safeQuery, saveRecipe, updateIngredient
} from '@/lib/api/pilier78'

const fq = n => Number(n || 0).toLocaleString('fr-FR', { maximumFractionDigits: 3 })
const normalizeName = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ')

/**
 * Recettes & fiches techniques (Pilier 8).
 * - Éditeur visuel : un plat → ses ingrédients (depuis le catalogue
 *   « ingredients ») avec quantités exactes en g / ml / pcs.
 * - Variantes obligatoires : ex. choix de la boisson incluse dans une
 *   formule (recipe_options, required = true).
 * - Catalogue vierge au départ : création libre d'ingrédients, de plats et
 *   de formules (plats via la fonction existante saveDish du PosProvider,
 *   catégories via MenuTab ; ici on ne touche pas à StockTab).
 * - Coût de revient affiché par plat (prix − coût ingrédients = marge).
 * - Un PRODUIT du menu peut être un ingrédient (Eod, 27/11) : on l'importe
 *   dans le catalogue (unité pcs) et il devient sélectionnable dans les
 *   lignes et les options — ex. les cafés et les jus de la Pause café.
 *   Le lien produit ↔ ingrédient se fait par le NOM (même nom, insensible
 *   à la casse) : pas de colonne en plus, donc pas de SQL à appliquer.
 * Nécessite supabase/13_pilier78.sql.
 */
export default function RecipesTab() {
  const { menu, categories, saveDish } = usePos()
  const [ingredients, setIngredients] = useState([])
  const [recipes, setRecipes] = useState([])
  const [options, setOptions] = useState([])
  const [stock, setStock] = useState([])
  const [installed, setInstalled] = useState(true)
  const [dishId, setDishId] = useState('')
  const [lines, setLines] = useState([]) // [{ ingredient_id, qty, unit }]
  const [opts, setOpts] = useState([]) // [{ label, ingredient_id, qty, required }]
  const [busy, setBusy] = useState(false)
  const [newIng, setNewIng] = useState({ name: '', unit: 'g', stock_qty: '', min_threshold: '', purchase_price: '', purchase_unit_qty: '1', purchase_unit: 'g' })
  const [newDish, setNewDish] = useState({ name: '', price: '', cat: '' })

  const load = async () => {
    const [ing, rec, opt] = await Promise.all([
      safeQuery(listIngredients), safeQuery(listRecipes), safeQuery(listRecipeOptions)
    ])
    if (ing === null || rec === null || opt === null) setInstalled(false)
    else {
      setInstalled(true)
      setIngredients(ing)
      setRecipes(rec)
      setOptions(opt)
    }
    const s = await listStock().catch(() => [])
    setStock(s || [])
  }
  useEffect(() => { load() }, [])

  const ingById = useMemo(() => Object.fromEntries(ingredients.map(i => [i.id, i])), [ingredients])
  const dish = menu.find(m => m.id === dishId)

  // Produits du menu, par nom normalisé — pour reconnaître un ingrédient
  // qui EST un produit (ex. « Jus orange ») et lui donner son coût.
  const productByName = useMemo(() => {
    const m = {}
    ;(menu || []).forEach(d => { m[normalizeName(d.name)] = d })
    return m
  }, [menu])
  const isProductIng = ing => !!ing && !!productByName[normalizeName(ing.name)]

  /** Coût unitaire « brut » d'un ingrédient : prix d'achat / quantité achetée. */
  const rawUnitCost = ing => {
    let q = Number(ing.purchase_unit_qty || 0)
    if (!(q > 0)) return 0
    // Prix acheté au kg / au litre, ingrédient compté en g / ml.
    if ((ing.purchase_unit === 'kg' && ing.unit === 'g') || (ing.purchase_unit === 'L' && ing.unit === 'ml')) q *= 1000
    if ((ing.purchase_unit === 'g' && ing.unit === 'kg') || (ing.purchase_unit === 'ml' && ing.unit === 'L')) q /= 1000
    return Number(ing.purchase_price || 0) / q
  }
  const costIncomplete = dishId =>
    [...recipes.filter(r => r.menu_item_id === dishId), ...options.filter(o => o.menu_item_id === dishId && o.required)]
      .some(r => {
        const ing = ingById[r.ingredient_id]
        return !ing || (!isProductIng(ing) && !(Number(ing.purchase_price) > 0))
      })
  /** Coût d'un plat à partir de ses ingrédients NON-produits seulement
   *  (les produits sont ajoutés dans dishCost, pour éviter les cycles). */
  const rawCost = useMemo(() => {
    const map = {}
    ;(menu || []).forEach(m => {
      let c = 0
      recipes.filter(r => r.menu_item_id === m.id).forEach(r => {
        const ing = ingById[r.ingredient_id]
        if (ing && !isProductIng(ing)) c += Number(r.qty) * rawUnitCost(ing)
      })
      options.filter(o => o.menu_item_id === m.id && o.required).forEach(o => {
        const ing = ingById[o.ingredient_id]
        if (ing && !isProductIng(ing)) c += Number(o.qty) * rawUnitCost(ing)
      })
      map[m.id] = c
    })
    return map
  }, [menu, recipes, options, ingById, productByName])
  /** Coût unitaire d'un ingrédient : prix d'achat, ou coût de revient du
   *  produit quand l'ingrédient est un produit du menu. */
  const unitCost = ing => {
    if (!ing) return 0
    if (isProductIng(ing)) {
      const prod = productByName[normalizeName(ing.name)]
      return prod ? (rawCost[prod.id] || 0) : 0
    }
    return rawUnitCost(ing)
  }
  /** Coût de revient d'un plat = Σ qty × coût unitaire (+ options obligatoires). */
  const dishCost = useMemo(() => {
    const map = {}
    menu.forEach(m => {
      let c = 0
      recipes.filter(r => r.menu_item_id === m.id).forEach(r => {
        c += Number(r.qty) * unitCost(ingById[r.ingredient_id] || {})
      })
      options.filter(o => o.menu_item_id === m.id && o.required).forEach(o => {
        c += Number(o.qty) * unitCost(ingById[o.ingredient_id] || {})
      })
      map[m.id] = c
    })
    return map
  }, [menu, recipes, options, ingById, rawCost, productByName])

  const pickDish = id => {
    setDishId(id)
    const merged = new Map()
    recipes.filter(r => r.menu_item_id === id).forEach(r => {
      const cur = merged.get(r.ingredient_id)
      if (cur) cur.qty = String(Number(cur.qty) + Number(r.qty || 0))
      else merged.set(r.ingredient_id, { ingredient_id: r.ingredient_id, qty: String(r.qty), unit: ingById[r.ingredient_id]?.unit || r.unit })
    })
    setLines([...merged.values()])
    setOpts(options.filter(o => o.menu_item_id === id).map(o => ({ label: o.label, ingredient_id: o.ingredient_id, qty: String(o.qty), required: !!o.required })))
  }

  const save = async () => {
    if (!dish) return toast('Choisissez un plat', 'error')
    const parseQty = v => Number(String(v ?? '').trim().replace(',', '.'))
    const badLines = lines.filter(l => (l.ingredient_id || String(l.qty).trim()) && !(l.ingredient_id && parseQty(l.qty) > 0))
    const badOpts = opts.filter(o => (o.label.trim() || o.ingredient_id || String(o.qty).trim()) && !(o.label.trim() && o.ingredient_id && parseQty(o.qty) > 0))
    if (badLines.length || badOpts.length)
      return toast(`Fiche incomplète : ${badLines.length + badOpts.length} ligne(s) sans ingrédient ou sans quantité — complétez ou retirez-les, rien n’a été enregistré.`, 'error')
    const merged = new Map()
    lines.filter(l => l.ingredient_id && parseQty(l.qty) > 0).forEach(l => {
      const cur = merged.get(l.ingredient_id)
      if (cur) cur.qty += parseQty(l.qty)
      else merged.set(l.ingredient_id, { ingredient_id: l.ingredient_id, qty: parseQty(l.qty), unit: ingById[l.ingredient_id]?.unit || l.unit })
    })
    const cleanLines = [...merged.values()]
    const cleanOpts = opts.filter(o => o.label.trim() && o.ingredient_id && parseQty(o.qty) > 0).map(o => ({
      label: o.label.trim(), ingredient_id: o.ingredient_id, qty: parseQty(o.qty), required: !!o.required
    }))
    setBusy(true)
    const a = await safeQuery(() => saveRecipe(dish.id, cleanLines, cleanOpts))
    setBusy(false)
    if (a !== null) {
      toast('Recette enregistrée')
      load()
    }
  }

  const createIngredient = async () => {
    if (!newIng.name.trim()) return toast("Nom de l'ingrédient requis", 'error')
    setBusy(true)
    const row = await safeQuery(() => addIngredient({
      name: newIng.name.trim(),
      unit: newIng.unit,
      stock_qty: Number(String(newIng.stock_qty || 0).replace(',', '.')),
      min_threshold: Number(String(newIng.min_threshold || 0).replace(',', '.')),
      purchase_price: newIng.purchase_price === '' ? null : Number(String(newIng.purchase_price).replace(',', '.')),
      purchase_unit_qty: Number(String(newIng.purchase_unit_qty || 1).replace(',', '.')),
      purchase_unit: newIng.purchase_unit
    }))
    setBusy(false)
    if (row) {
      toast('Ingrédient créé')
      setNewIng({ name: '', unit: 'g', stock_qty: '', min_threshold: '', purchase_price: '', purchase_unit_qty: '1', purchase_unit: 'g' })
      load()
    }
  }

  /** Importe un article du stock magasin comme ingrédient (quantités approximatives). */
  const importFromStock = async stockItem => {
    const unit = ['g', 'kg'].includes(stockItem.unit) ? 'g' : ['ml', 'L'].includes(stockItem.unit) ? 'ml' : 'pcs'
    const qty = unit === 'g' && stockItem.unit === 'kg' ? Number(stockItem.qty_on_hand) * 1000
      : unit === 'ml' && stockItem.unit === 'L' ? Number(stockItem.qty_on_hand) * 1000
      : Number(stockItem.qty_on_hand)
    const row = await safeQuery(() => addIngredient({
      name: stockItem.name, unit,
      stock_qty: qty, min_threshold: Number(stockItem.min_qty || 0),
      purchase_price: stockItem.last_unit_cost != null ? Number(stockItem.last_unit_cost) : null,
      purchase_unit_qty: 1, purchase_unit: unit
    }))
    if (row) {
      toast('Ingrédient importé du stock : ' + stockItem.name)
      load()
    }
  }

  /** Importe un produit du menu comme ingrédient (Eod, 27/11) : un plat
   *  (jus, café, omelette…) devient sélectionnable comme ingrédient dans
   *  les fiches — ex. les cafés et les jus de la Pause café. Unité pcs,
   *  sans stock catalogue (son stock est celui du produit lui-même). */
  const importFromMenu = async product => {
    if (ingredients.some(g => normalizeName(g.name) === normalizeName(product.name))) {
      toast('Déjà dans les ingrédients : ' + product.name)
      return
    }
    setBusy(true)
    const row = await safeQuery(() => addIngredient({
      name: product.name, unit: 'pcs',
      stock_qty: 0, min_threshold: 0,
      purchase_price: null, purchase_unit_qty: 1, purchase_unit: 'pcs'
    }))
    setBusy(false)
    if (row) {
      toast('Produit ajouté aux ingrédients : ' + product.name)
      load()
    }
  }

  const createDish = async () => {
    if (!newDish.name.trim() || !(Number(newDish.price) > 0)) return toast('Nom et prix du plat requis', 'error')
    await saveDish({ name: newDish.name.trim(), price: newDish.price, cat: newDish.cat || categories[0]?.slug || '', desc: '' }, null)
    setNewDish({ name: '', price: '', cat: '' })
  }

  if (!installed) {
    return (
      <div className="card p-4">
        <h2 className="serif text-xl font-bold">Recettes & fiches techniques</h2>
        <p className="mut mt-2 text-sm">Tables manquantes : installez <code>supabase/13_pilier78.sql</code> dans le SQL Editor Supabase, puis revenez ici.</p>
        <button className="btn mt-3" onClick={load}>Réessayer</button>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="card p-4">
        <h2 className="serif mb-1 text-xl font-bold">Recettes & fiches techniques</h2>
        <p className="mut text-sm">Définissez ce que chaque plat consomme (en grammes, millilitres ou pièces). Le coût de revient et la marge se calculent seuls — et le déstockage automatique s’appuie sur ces fiches (fonction SQL <code>staff_deduct_recipe</code>).</p>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        {/* ---- Éditeur de recette ---- */}
        <div className="card p-4">
          <h3 className="serif mb-3 font-bold">Fiche technique du plat</h3>
          <select className="inp mb-3" value={dishId} onChange={e => pickDish(e.target.value)}>
            <option value="">— Choisir un plat —</option>
            {menu.map(m => (
              <option key={m.id} value={m.id}>{m.name} · {M(m.price)}</option>
            ))}
          </select>
          {dish && (
            <>
              <div className="mb-3 text-sm">
                Coût ingrédients : <b className="gt">{M(dishCost[dish.id] || 0)}</b>
                {' · '}Marge : <b>{M(dish.price - (dishCost[dish.id] || 0))}</b>
                {dish.price > 0 && <span className="mut"> ({Math.round(((dish.price - (dishCost[dish.id] || 0)) / dish.price) * 100)} %)</span>}
                {costIncomplete(dish.id) && <div className="mt-1 font-bold" style={{ color: '#ffb347' }}>⚠ Coût incomplet : un ingrédient n’a pas de prix d’achat — la marge affichée est surestimée.</div>}
              </div>
              <div className="space-y-2">
                {lines.map((l, i) => (
                  <div key={i} className="flex gap-2">
                    <select className="inp flex-1" value={l.ingredient_id} onChange={e => setLines(ls => ls.map((x, j) => j === i ? { ...x, ingredient_id: e.target.value, unit: ingById[e.target.value]?.unit || x.unit } : x))}>
                      <option value="">— Ingrédient —</option>
                      {ingredients.map(g => (
                        <option key={g.id} value={g.id}>{g.name} ({g.unit}){isProductIng(g) ? ' · produit' : ''}</option>
                      ))}
                    </select>
                    <input type="number" inputMode="decimal" className="inp" style={{ maxWidth: 100 }} placeholder="Qté" min="0" step="any" value={l.qty} onChange={e => setLines(ls => ls.map((x, j) => j === i ? { ...x, qty: e.target.value } : x))} />
                    <span className="inp flex items-center justify-center" style={{ maxWidth: 80 }} title="Unité de l’ingrédient">{ingById[l.ingredient_id]?.unit || l.unit}</span>
                    <button className="btn sm red" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}>×</button>
                  </div>
                ))}
              </div>
              <div className="mt-2 flex gap-2">
                <button className="btn sm" onClick={() => setLines(ls => [...ls, { ingredient_id: '', qty: '', unit: 'g' }])}>+ Ingrédient</button>
                <button className="btn gold sm" onClick={save} disabled={busy}>Enregistrer la recette</button>
              </div>

              <h4 className="mb-2 mt-4 text-sm font-bold">Variantes / options (ex. boisson incluse dans la formule)</h4>
              <div className="space-y-2">
                {opts.map((o, i) => (
                  <div key={i} className="flex flex-wrap gap-2">
                    <input className="inp flex-1" placeholder="Libellé (ex. Boisson incluse)" value={o.label} onChange={e => setOpts(os => os.map((x, j) => j === i ? { ...x, label: e.target.value } : x))} />
                    <select className="inp flex-1" value={o.ingredient_id} onChange={e => setOpts(os => os.map((x, j) => j === i ? { ...x, ingredient_id: e.target.value } : x))}>
                      <option value="">— Ingrédient —</option>
                      {ingredients.map(g => (
                        <option key={g.id} value={g.id}>{g.name} ({g.unit}){isProductIng(g) ? ' · produit' : ''}</option>
                      ))}
                    </select>
                    <input type="number" inputMode="decimal" className="inp" style={{ maxWidth: 90 }} placeholder="Qté" min="0" step="any" value={o.qty} onChange={e => setOpts(os => os.map((x, j) => j === i ? { ...x, qty: e.target.value } : x))} />
                    <label className="flex items-center gap-1 text-xs">
                      <input type="checkbox" checked={o.required} onChange={e => setOpts(os => os.map((x, j) => j === i ? { ...x, required: e.target.checked } : x))} />
                      Obligatoire
                    </label>
                    <button className="btn sm red" onClick={() => setOpts(os => os.filter((_, j) => j !== i))}>×</button>
                  </div>
                ))}
              </div>
              <button className="btn sm mt-2" onClick={() => setOpts(os => [...os, { label: '', ingredient_id: '', qty: '', required: true }])}>+ Variante / option</button>
              <p className="mut mt-2 text-xs">Une option « Obligatoire » est déduite du stock à chaque vente du plat (ex. 1 boisson par formule). Une option facultative sert de choix proposé au client : elle n’est déduite que si elle est choisie (à brancher côté prise de commande).</p>
            </>
          )}
        </div>

        {/* ---- Catalogue ingrédients + création plat ---- */}
        <div className="space-y-4">
          <div className="card p-4">
            <h3 className="serif mb-3 font-bold">Ingrédients ({ingredients.length})</h3>
            <div className="mb-3 grid gap-2 sm:grid-cols-3">
              <input className="inp" placeholder="Nom (ex. Riz, Poulet…)" value={newIng.name} onChange={e => setNewIng({ ...newIng, name: e.target.value })} />
              <select className="inp" value={newIng.unit} onChange={e => setNewIng({ ...newIng, unit: e.target.value, purchase_unit: e.target.value })}>
                {RECIPE_UNITS.map(u => <option key={u}>{u}</option>)}
              </select>
              <input type="number" inputMode="decimal" className="inp" placeholder="Stock actuel" min="0" step="any" value={newIng.stock_qty} onChange={e => setNewIng({ ...newIng, stock_qty: e.target.value })} />
              <input type="number" inputMode="decimal" className="inp" placeholder="Seuil d'alerte" min="0" step="any" value={newIng.min_threshold} onChange={e => setNewIng({ ...newIng, min_threshold: e.target.value })} />
              <input type="number" inputMode="decimal" className="inp" placeholder="Prix d'achat (MRU)" min="0" step="any" value={newIng.purchase_price} onChange={e => setNewIng({ ...newIng, purchase_price: e.target.value })} />
              <input type="number" inputMode="decimal" className="inp" placeholder="Qté achetée pour ce prix" min="0" step="any" value={newIng.purchase_unit_qty} onChange={e => setNewIng({ ...newIng, purchase_unit_qty: e.target.value })} />
              <select className="inp" value={newIng.purchase_unit} onChange={e => setNewIng({ ...newIng, purchase_unit: e.target.value })} aria-label="Unité d’achat">
                {['g', 'kg', 'ml', 'L', 'pcs'].map(u => <option key={u} value={u}>acheté en {u}</option>)}
              </select>
              <button className="btn gold sm:col-span-3" onClick={createIngredient} disabled={busy}>+ Créer l’ingrédient</button>
            </div>
            <div className="max-h-64 space-y-1 overflow-auto text-sm">
              {ingredients.map(g => (
                <div key={g.id} className="row">
                  <span className="flex-1 font-bold">
                    {g.name}
                    {isProductIng(g) && <span className="ml-2 rounded bg-amber-500/20 px-1.5 py-0.5 text-xs text-amber-300">produit</span>}
                    {!isProductIng(g) && Number(g.stock_qty) <= Number(g.min_threshold) && <span className="ml-2 text-xs text-red-300">sous le seuil</span>}
                  </span>
                  <span className="mut text-xs">
                    {fq(g.stock_qty)} {g.unit} · coût {M(unitCost(g))}/{g.unit}
                  </span>
                  <button className="btn sm" onClick={() => {
                    const v = window.prompt(`Nouveau stock pour « ${g.name} » (${g.unit}) ?`, String(g.stock_qty))
                    const nv = Number(String(v ?? '').trim().replace(',', '.'))
                    if (v === null || !(nv >= 0)) return
                    safeQuery(() => updateIngredient(g.id, { stock_qty: nv })).then(r => r !== null && load())
                  }}>Stock</button>
                </div>
              ))}
              {!ingredients.length && <p className="mut text-sm">Catalogue vierge : créez vos ingrédients ci-dessus, ou importez-les du stock magasin.</p>}
            </div>
            {stock.length > 0 && (
              <details className="mt-3">
                <summary className="cursor-pointer text-sm font-bold">Importer depuis le stock magasin ({stock.length} articles)</summary>
                <div className="mt-2 max-h-40 space-y-1 overflow-auto text-sm">
                  {stock.filter(s => !ingredients.some(g => g.name.toLowerCase() === s.name.toLowerCase())).map(s => (
                    <div key={s.id} className="row">
                      <span className="flex-1">{s.name} <span className="mut">({fq(s.qty_on_hand)} {s.unit})</span></span>
                      <button className="btn sm" onClick={() => importFromStock(s)}>Importer</button>
                    </div>
                  ))}
                </div>
              </details>
            )}
            {menu.length > 0 && (
              <details className="mt-3">
                <summary className="cursor-pointer text-sm font-bold">Importer un produit du menu comme ingrédient ({menu.filter(d => !ingredients.some(g => normalizeName(g.name) === normalizeName(d.name))).length} disponibles)</summary>
                <p className="mut mt-1 text-xs">Un produit du menu (jus, café, omelette…) peut être un ingrédient d’un autre plat — par exemple les cafés et les jus de la Pause café. Une fois importé, il apparaît dans la liste ci-dessus (badge « produit ») et dans les listes des fiches.</p>
                <div className="mt-2 max-h-40 space-y-1 overflow-auto text-sm">
                  {menu.filter(d => !ingredients.some(g => normalizeName(g.name) === normalizeName(d.name))).map(d => (
                    <div key={d.id} className="row">
                      <span className="flex-1">{d.name} <span className="mut">({M(d.price)})</span></span>
                      <button className="btn sm" onClick={() => importFromMenu(d)}>Importer</button>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>

          <div className="card p-4">
            <h3 className="serif mb-3 font-bold">Créer un plat / une formule</h3>
            <div className="grid gap-2 sm:grid-cols-3">
              <input className="inp" placeholder="Nom du plat" value={newDish.name} onChange={e => setNewDish({ ...newDish, name: e.target.value })} />
              <input type="number" inputMode="decimal" className="inp" placeholder="Prix (MRU)" min="1" value={newDish.price} onChange={e => setNewDish({ ...newDish, price: e.target.value })} />
              <select className="inp" value={newDish.cat} onChange={e => setNewDish({ ...newDish, cat: e.target.value })}>
                <option value="">— Catégorie —</option>
                {categories.map(c => <option key={c.slug} value={c.slug}>{c.label}</option>)}
              </select>
              <button className="btn gold sm:col-span-3" onClick={createDish}>+ Créer le plat (puis définir sa recette ci-dessus)</button>
            </div>
            <p className="mut mt-2 text-xs">La création utilise la fonction existante <code>saveDish</code> du PosProvider : le plat apparaît aussitôt dans le menu et dans l’éditeur de recette.</p>
          </div>

          <div className="card p-4">
            <h3 className="serif mb-3 font-bold">Marge par plat</h3>
            <div className="max-h-64 space-y-1 overflow-auto text-sm">
              {menu.map(m => {
                const cost = dishCost[m.id] || 0
                const hasRecipe = recipes.some(r => r.menu_item_id === m.id)
                return (
                  <div key={m.id} className="row">
                    <span className="flex-1">{m.name}</span>
                    <span className="mut text-xs">{hasRecipe ? `coût ${M(cost)}${costIncomplete(m.id) ? ' (incomplet)' : ''} · ` : 'sans recette · '}</span>
                    <b className={m.price - cost > 0 ? 'text-emerald-400' : 'text-red-300'}>{M(m.price - cost)}</b>
                  </div>
                )
              })}
              {!menu.length && <p className="mut text-sm">Aucun plat au menu.</p>}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
