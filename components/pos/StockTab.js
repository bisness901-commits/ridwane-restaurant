'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { dt } from '@/lib/config'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import {
  UNITS,
  addStockItem,
  archiveStockItem,
  clearStock,
  listMovements,
  listStock,
  stockCount,
  stockIn,
  stockOut,
  updateStockItem
} from '@/lib/api/stock'
import { usePos } from './PosProvider'

// Nombre saisi à la française : espaces (milliers) et virgule décimale
// acceptés (« 1 234,5 »), point décimal aussi. Vide/invalide = NaN.
const num = v => {
  let t = String(v ?? '').trim().replace(/[\s\u00a0\u202f]/g, '')
  if (!t) return NaN
  if (t.includes(',') && t.includes('.')) t = t.replace(/\./g, '').replace(',', '.')
  else t = t.replace(',', '.')
  return Number(t)
}
// Recherche sans accents ni casse (« cafe » trouve « Café »).
const fold = v => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
// Même normalisation que l'index unique en base : lower(btrim(name)).
// Un article archivé garde son nom réservé : recréer le même nom doit le
// réactiver, pas échouer sur l'index unique.
const normName = v => String(v || '').trim().toLowerCase()
const fq = n => Number(n || 0).toLocaleString('fr-FR', { maximumFractionDigits: 3 })
// Jour UTC = jour de Nouakchott (GMT), pas le jour local de l'appareil.
const sameDay = (a, b) => new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10)
const VIEWS = [
  ['stock', 'Stock'],
  ['entree', '↓ Entrée'],
  ['sortie', '→ Vers la cuisine'],
  ['hist', 'Historique']
]
const KIND = {
  entree: { label: 'Entrée', color: '#4cc38a' },
  sortie: { label: 'Sortie', color: '#ffb347' },
  ajustement: { label: 'Ajustement', color: '#b2c9be' }
}

export default function StockTab() {
  const { isAdmin } = usePos()
  const [view, setView] = useState('stock')
  const [items, setItems] = useState([])
  const [archived, setArchived] = useState([])
  const [moves, setMoves] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false) // verrou synchrone anti double-clic
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState('')
  const [form, setForm] = useState({ item: '', qty: '', cost: '', party: '', note: '' })
  const [adding, setAdding] = useState(false)
  const [nw, setNw] = useState({ name: '', unit: UNITS[0], category: '', minQty: '', minCuisine: '' })

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))

  // Articles archivés (is_active = false) : listStock ne renvoie que les
  // actifs, donc sans cette lecture un article archivé était invisible et
  // impossible à restaurer (et son nom restait bloqué par l'index unique).
  // Lecture séparée : si elle échoue, le stock actif s'affiche quand même.
  const loadArchived = useCallback(async () => {
    const sb = supabaseBrowser()
    if (!sb) return null
    const { data, error } = await sb
      .from('stock_items')
      .select('id,name,unit,category,min_qty,min_cuisine')
      .eq('is_active', false)
      .order('name')
    return error ? null : data || []
  }, [])

  const load = useCallback(async quiet => {
    try {
      const [s, m, arch] = await Promise.all([
        listStock(),
        listMovements({ location: 'magasin', limit: 300 }),
        loadArchived().catch(() => null)
      ])
      setItems(s || [])
      setMoves(m || [])
      if (arch) setArchived(arch)
    } catch (e) {
      if (!quiet) toast('Inventaire : ' + e.message, 'error')
    }
    setLoading(false)
  }, [loadArchived])

  useEffect(() => {
    load()
    const id = setInterval(() => load(true), 5000)
    return () => clearInterval(id)
  }, [load])

  const byId = useMemo(() => Object.fromEntries(items.map(i => [i.id, i])), [items])
  const current = byId[form.item]
  const lowCount = items.filter(i => i.is_low).length
  const outToday = moves.filter(m => m.kind === 'sortie' && sameDay(m.moved_at, Date.now())).length
  const shown = items.filter(i => fold(i.name + ' ' + (i.category || '')).includes(fold(q.trim())))
  const history = moves.filter(m => !filter || m.kind === filter)

  const go = (v, itemId = '') => {
    setForm({ item: itemId, qty: '', cost: '', party: '', note: '' })
    setView(v)
  }

  const run = async (fn, okMsg) => {
    if (busyRef.current) return false
    busyRef.current = true
    setBusy(true)
    try {
      await fn()
      toast(okMsg)
      await load()
      return true
    } catch (e) {
      toast(e.message || 'Opération refusée', 'error')
      return false
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const submitIn = async () => {
    const qty = num(form.qty)
    if (!form.item || !(qty > 0)) return toast('Choisissez un article et une quantité', 'error')
    const cost = form.cost === '' ? null : num(form.cost)
    if (cost !== null && !(cost >= 0)) return toast('Prix unitaire invalide : un coût négatif est refusé', 'error')
    const ok = await run(
      () => stockIn({ item: form.item, qty, unitCost: cost, supplier: form.party, note: form.note }),
      'Entrée enregistrée au magasin'
    )
    if (ok) setForm({ item: '', qty: '', cost: '', party: '', note: '' })
  }

  const submitOut = async () => {
    const qty = num(form.qty)
    if (!form.item || !(qty > 0)) return toast('Choisissez un article et une quantité', 'error')
    if (current && qty > Number(current.qty_on_hand)) return toast('Stock insuffisant : ' + fq(current.qty_on_hand) + ' ' + current.unit + ' disponible', 'error')
    const ok = await run(
      () => stockOut({ item: form.item, qty, note: form.note }),
      'Envoyé à la cuisine : le stock cuisine est mis à jour'
    )
    if (ok) setForm({ item: '', qty: '', cost: '', party: '', note: '' })
  }

  const count = it => {
    const v = window.prompt(`Quantité réellement comptée pour « ${it.name} » (${it.unit}) ?`, fq(it.qty_on_hand).replace(/\s/g, ''))
    if (v === null) return
    const n = num(v)
    if (!(n >= 0)) return toast('Quantité invalide', 'error')
    run(() => stockCount({ item: it.id, counted: n, location: 'magasin' }), 'Stock magasin corrigé')
  }

  const archive = it => {
    if (!window.confirm(`Archiver « ${it.name} » ? L'historique est conservé.`)) return
    run(() => archiveStockItem(it.id), 'Article archivé')
  }

  /** Vider tout le stock MAGASIN (Eod, 25/11) : remet les quantités à zéro
   *  pour tous les articles (SQL 29, admin seulement). Le stock cuisine
   *  n'est pas touché. */
  const clearMagasin = () => {
    if (!window.confirm('Vider TOUT le stock magasin ? Les quantités du magasin passent à zéro (action définitive). Le stock cuisine n\u2019est pas touché.')) return
    run(() => clearStock('magasin'), 'Stock magasin vidé')
  }

  const restore = it => run(() => updateStockItem(it.id, { is_active: true }), 'Article restauré : ' + it.name)

  // Nom saisi = article archivé ? (pour l'annoncer dans le formulaire)
  const archivedMatch = nw.name.trim() ? archived.find(i => normName(i.name) === normName(nw.name)) : null

  const createItem = async () => {
    if (!nw.name.trim()) return toast("Nom de l'article requis", 'error')
    const minQty = nw.minQty === '' ? 0 : num(nw.minQty)
    const minCuisine = nw.minCuisine === '' ? 0 : num(nw.minCuisine)
    if (!(minQty >= 0) || !(minCuisine >= 0)) return toast('Seuil d’alerte invalide (nombre ≥ 0)', 'error')
    if (items.some(i => normName(i.name) === normName(nw.name))) {
      return toast('« ' + nw.name.trim() + ' » existe déjà dans le stock', 'error')
    }
    // Recréer un article archivé du même nom le réactive (son historique
    // et ses quantités reviennent) au lieu d'échouer sur l'index unique.
    // Relecture fraîche des archivés : l'état local peut dater de 5 s.
    // Unité conservée : les mouvements passés sont comptés dans cette
    // unité, la changer fausserait les quantités.
    const freshArchived = (await loadArchived().catch(() => null)) || archived
    const match = freshArchived.find(i => normName(i.name) === normName(nw.name))
    const ok = match
      ? await run(
          () => updateStockItem(match.id, { is_active: true }),
          '« ' + match.name + ' » existait archivé : article réactivé (unité ' + match.unit + ' conservée)'
        )
      : await run(() => addStockItem({ ...nw, minQty, minCuisine }), 'Article ajouté')
    if (ok) {
      setNw({ name: '', unit: UNITS[0], category: '', minQty: '', minCuisine: '' })
      setAdding(false)
    }
  }

  const picker = (
    <select className="inp sm:col-span-2" value={form.item} onChange={e => set('item', e.target.value)}>
      <option value="">— Article —</option>
      {items.map(i => (
        <option key={i.id} value={i.id}>
          {i.name} ({fq(i.qty_on_hand)} {i.unit})
        </option>
      ))}
    </select>
  )

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="card p-3">
          <div className="gt text-2xl font-bold">{items.length}</div>
          <div className="mut text-xs">Articles</div>
        </div>
        <div className="card p-3" style={lowCount ? { borderColor: 'rgba(255,90,90,.6)' } : undefined}>
          <div className="text-2xl font-bold" style={{ color: lowCount ? '#e5484d' : undefined }}>{lowCount}</div>
          <div className="mut text-xs">Stock bas</div>
        </div>
        <div className="card p-3">
          <div className="gt text-2xl font-bold">{outToday}</div>
          <div className="mut text-xs">Envois cuisine aujourd’hui</div>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {VIEWS.map(([k, l]) => (
          <button key={k} className={'btn ' + (view === k ? 'on' : '')} onClick={() => go(k)}>
            {l}
          </button>
        ))}
      </div>

      {loading && <p className="mut">Chargement du magasin…</p>}

      {view === 'stock' && (
        <div className="card p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 className="serif flex-1 text-xl font-bold">Stock Magasin <span className="mut text-sm font-normal">(grand stock)</span></h2>
            <input type="search" className="inp" style={{ maxWidth: 200 }} placeholder="Rechercher…" value={q} onChange={e => setQ(e.target.value)} />
            <button className="btn gold" onClick={() => setAdding(a => !a)}>
              + Nouvel article
            </button>
            {isAdmin && (
              <button className="btn red" onClick={clearMagasin} disabled={busy}>
                Vider le magasin
              </button>
            )}
          </div>

          {adding && (
            <div className="mb-4 grid gap-2 sm:grid-cols-4">
              <input className="inp sm:col-span-2" placeholder="Nom de l'article" maxLength={80} value={nw.name} onChange={e => setNw({ ...nw, name: e.target.value })} />
              <select className="inp" value={nw.unit} onChange={e => setNw({ ...nw, unit: e.target.value })}>
                {UNITS.map(u => (
                  <option key={u}>{u}</option>
                ))}
              </select>
              <input className="inp" inputMode="decimal" placeholder="Seuil d'alerte" value={nw.minQty} onChange={e => setNw({ ...nw, minQty: e.target.value })} />
              <input className="inp sm:col-span-2" placeholder="Catégorie (facultatif) : viandes, boissons…" maxLength={40} value={nw.category} onChange={e => setNw({ ...nw, category: e.target.value })} />
              <input className="inp" inputMode="decimal" placeholder="Seuil d'alerte cuisine" value={nw.minCuisine} onChange={e => setNw({ ...nw, minCuisine: e.target.value })} />
              <button className="btn gold" onClick={createItem} disabled={busy}>
                {archivedMatch ? 'Réactiver' : 'Ajouter'}
              </button>
              {archivedMatch && (
                <p className="mut text-xs sm:col-span-4">
                  « {archivedMatch.name} » existe déjà, archivé : il sera réactivé avec son historique (unité {archivedMatch.unit} conservée), pas créé en double.
                </p>
              )}
            </div>
          )}

          <div className="space-y-2">
            {shown.map(it => (
              <div key={it.id} className="row flex-wrap">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold">
                    {it.name}
                    {it.is_low && (
                      <span className="ml-2 rounded-full px-2 py-0.5 text-xs" style={{ background: 'rgba(255,90,90,.2)', color: '#ff8c8c' }}>
                        Stock bas
                      </span>
                    )}
                  </div>
                  <div className="mut text-xs">
                    {it.category ? it.category + ' · ' : ''}alerte à {fq(it.min_qty)} {it.unit}
                    {it.last_in_at ? ' · entrée ' + dt(it.last_in_at) : ''}
                    {it.last_out_at ? ' · sortie ' + dt(it.last_out_at) : ''}
                  </div>
                </div>
                <div className="text-right">
                  <div className="gt text-lg font-bold" style={it.is_low ? { color: '#e5484d' } : undefined}>
                    {fq(it.qty_on_hand)} <span className="text-xs">{it.unit}</span>
                  </div>
                  <div className="mut text-xs">
                    Cuisine : {fq(it.qty_cuisine)} {it.unit}
                  </div>
                </div>
                <div className="flex gap-1">
                  <button className="btn sm" disabled={busy} onClick={() => go('entree', it.id)}>↓ Entrée</button>
                  <button className="btn sm" disabled={busy} onClick={() => go('sortie', it.id)}>→ Cuisine</button>
                  <button className="btn sm" disabled={busy} onClick={() => count(it)}>Compter</button>
                  <button className="btn sm red" disabled={busy} onClick={() => archive(it)} aria-label={'Archiver ' + it.name}>×</button>
                </div>
              </div>
            ))}
            {!loading && !shown.length && <p className="mut text-sm">Aucun article.</p>}
          </div>

          {!!archived.length && (
            <div className="bd mt-4 border-t pt-3">
              <h3 className="serif mb-2 font-bold">Articles archivés ({archived.length})</h3>
              <div className="max-h-64 space-y-2 overflow-auto">
                {archived.map(it => (
                  <div key={it.id} className="row flex-wrap">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold">{it.name}</div>
                      <div className="mut text-xs">
                        {it.category ? it.category + ' · ' : ''}unité {it.unit} · historique conservé
                      </div>
                    </div>
                    <button className="btn sm" disabled={busy} onClick={() => restore(it)}>
                      Restaurer
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {view === 'entree' && (
        <div className="card p-4">
          <h2 className="serif mb-1 text-xl font-bold">Entrée au magasin</h2>
          <p className="mut mb-3 text-sm">Marchandise reçue d’un fournisseur : elle s’ajoute au stock du magasin.</p>
          <div className="grid gap-2 sm:grid-cols-4">
            {picker}
            <input className="inp" inputMode="decimal" placeholder={'Quantité' + (current ? ' (' + current.unit + ')' : '')} value={form.qty} onChange={e => set('qty', e.target.value)} />
            <input className="inp" inputMode="decimal" placeholder="Prix unitaire MRU (facultatif)" value={form.cost} onChange={e => set('cost', e.target.value)} />
            <input className="inp sm:col-span-2" placeholder="Fournisseur" maxLength={80} value={form.party} onChange={e => set('party', e.target.value)} />
            <input className="inp sm:col-span-2" placeholder="Note (n° de bon, remarque…)" maxLength={200} value={form.note} onChange={e => set('note', e.target.value)} />
            <button className="btn gold sm:col-span-4" onClick={submitIn} disabled={busy}>
              {busy ? 'Enregistrement…' : 'Enregistrer l’entrée'}
            </button>
          </div>
        </div>
      )}

      {view === 'sortie' && (
        <div className="card p-4">
          <h2 className="serif mb-1 text-xl font-bold">Envoi du magasin vers la cuisine</h2>
          <p className="mut mb-3 text-sm">Retiré du stock du magasin et ajouté tout de suite au stock de la cuisine.</p>
          <div className="grid gap-2 sm:grid-cols-4">
            {picker}
            <input className="inp" inputMode="decimal" placeholder={'Quantité' + (current ? ' (' + current.unit + ')' : '')} value={form.qty} onChange={e => set('qty', e.target.value)} />
            <div className="mut flex items-center text-sm">{current ? 'Disponible : ' + fq(current.qty_on_hand) + ' ' + current.unit : ''}</div>
            <input className="inp sm:col-span-4" placeholder="Note (facultatif)" maxLength={200} value={form.note} onChange={e => set('note', e.target.value)} />
            <button className="btn gold sm:col-span-4" onClick={submitOut} disabled={busy}>
              {busy ? 'Enregistrement…' : 'Envoyer à la cuisine'}
            </button>
          </div>
        </div>
      )}

      {view === 'hist' && (
        <div className="card p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 className="serif flex-1 text-xl font-bold">Mouvements du magasin</h2>
            {[['', 'Tout'], ['entree', 'Entrées'], ['sortie', 'Sorties'], ['ajustement', 'Ajustements']].map(([k, l]) => (
              <button key={k} className={'btn sm ' + (filter === k ? 'on' : '')} onClick={() => setFilter(k)}>
                {l}
              </button>
            ))}
          </div>
          <div className="space-y-2">
            {history.map(m => (
              <div key={m.id} className="row">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold">{m.stock_items?.name || 'Article'}</div>
                  <div className="mut text-xs">
                    {dt(m.moved_at)} · {KIND[m.kind].label}
                    {m.party ? ' · ' + m.party : ''}
                    {m.unit_cost != null ? ' · ' + fq(m.unit_cost) + ' MRU/u' : ''}
                    {m.by_name ? ' · ' + m.by_name : ''}
                    {m.note ? ' · ' + m.note : ''}
                  </div>
                </div>
                <div className="text-lg font-bold" style={{ color: KIND[m.kind].color }}>
                  {Number(m.qty) > 0 ? '+' : ''}
                  {fq(m.qty)} <span className="text-xs">{m.stock_items?.unit}</span>
                </div>
              </div>
            ))}
            {!history.length && <p className="mut text-sm">Aucun mouvement.</p>}
          </div>
        </div>
      )}
    </div>
  )
}
