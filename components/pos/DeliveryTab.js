'use client'

import { useEffect, useMemo, useState } from 'react'
import { M, dt, rest, ticketNo } from '@/lib/config'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import {
  addCourier, addZone, listCouriers, listOrderCouriers,
  listZones, safeQuery, setCourierActive, updateZone
} from '@/lib/api/pilier78'
import { supabaseBrowser } from '@/lib/supabase/browser'

/** Tarif saisi en français : « 12,5 » accepté, vide/négatif/absurde refusé. */
const parseFee = v => {
  const t = String(v ?? '').trim().replace(',', '.')
  if (!t) return null
  const n = Number(t)
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? n : null
}

/**
 * Livreurs & zones (Pilier 7).
 * - Quartiers + tarifs de livraison éditables (delivery_zones).
 * - Livreurs (nom, téléphone, actif/inactif).
 * - Attribution d'un livreur + zone à une commande ouverte (order_courier).
 * - Argent à ramener par livreur = somme des restes à payer des livraisons
 *   espèces qui lui sont attribuées, moins les frais de livraison.
 * Nécessite supabase/13_pilier78.sql.
 */
export default function DeliveryTab() {
  const { orders } = usePos()
  const [zones, setZones] = useState([])
  const [couriers, setCouriers] = useState([])
  const [assigns, setAssigns] = useState([])
  const [installed, setInstalled] = useState(true)
  const [zoneName, setZoneName] = useState('')
  const [zoneFee, setZoneFee] = useState('')
  const [courierName, setCourierName] = useState('')
  const [courierPhone, setCourierPhone] = useState('')
  const [selOrder, setSelOrder] = useState('')
  const [selCourier, setSelCourier] = useState('')
  const [selZone, setSelZone] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    const [z, c, a] = await Promise.all([
      safeQuery(listZones), safeQuery(listCouriers), safeQuery(listOrderCouriers)
    ])
    if (z === null || c === null || a === null) setInstalled(false)
    else {
      setInstalled(true)
      setZones(z)
      setCouriers(c)
      setAssigns(a)
    }
  }
  useEffect(() => { load() }, [])

  const openOrders = useMemo(
    () => orders.filter(o => !o.closed && o.status !== 'annule'),
    [orders]
  )
  const byId = useMemo(() => Object.fromEntries(orders.map(o => [o.id, o])), [orders])
  const zoneById = useMemo(() => Object.fromEntries(zones.map(z => [z.id, z])), [zones])
  const courierById = useMemo(() => Object.fromEntries(couriers.map(c => [c.id, c])), [couriers])

  /** Argent à ramener : commandes FERMÉES, non annulées, récentes (7 j). */
  const toBringBack = useMemo(() => {
    const map = {}
    const since = Date.now() - 7 * 24 * 3600_000
    assigns.forEach(a => {
      const o = byId[a.order_id]
      if (!o || !o.closed || o.status === 'annule') return
      const when = new Date(a.assigned_at || o.t).getTime()
      if (!(when >= since)) return
      const cashPart = o.pays.filter(p => p.op === 'Espèces').reduce((s, p) => s + p.amt, 0)
      const restCash = Math.max(0, rest(o)) + cashPart // total espèces attendu pour cette livraison
      const fee = Number(zoneById[a.zone_id]?.fee || 0)
      const entry = map[a.courier_id] || (map[a.courier_id] = { gross: 0, fees: 0, n: 0 })
      entry.gross += restCash
      entry.fees += fee
      entry.n += 1
    })
    return map
  }, [assigns, byId, zoneById])

  const createZone = async () => {
    const fee = parseFee(zoneFee)
    if (!zoneName.trim() || fee === null) return toast('Quartier et tarif valide requis (ex. 12,5)', 'error')
    if (zones.some(z => z.name.trim().toLowerCase() === zoneName.trim().toLowerCase()))
      return toast('Ce quartier existe déjà', 'error')
    setBusy(true)
    const row = await safeQuery(() => addZone({ name: zoneName.trim(), fee }))
    setBusy(false)
    if (row) {
      toast('Zone ajoutée')
      setZoneName('')
      setZoneFee('')
      load()
    }
  }

  const editFee = async z => {
    const v = window.prompt(`Tarif de livraison pour « ${z.name} » (MRU) ?`, String(z.fee))
    if (v === null) return
    const n = parseFee(v)
    if (n === null) return toast('Tarif invalide (ex. 12,5)', 'error')
    const ok = await safeQuery(() => updateZone(z.id, { fee: n }))
    if (ok !== null) {
      toast('Tarif mis à jour')
      load()
    }
  }

  const createCourier = async () => {
    if (!courierName.trim()) return toast('Nom du livreur requis', 'error')
    setBusy(true)
    const row = await safeQuery(() => addCourier({ name: courierName, phone: courierPhone }))
    setBusy(false)
    if (row) {
      toast('Livreur ajouté')
      setCourierName('')
      setCourierPhone('')
      load()
    }
  }

  const toggleCourier = async c => {
    await safeQuery(() => setCourierActive(c.id, !c.is_active))
    load()
  }

  const assign = async () => {
    if (!selOrder || !selCourier) return toast('Choisissez une commande et un livreur', 'error')
    setBusy(true)
    // Réattribution : assigned_at est remis à maintenant (sinon l'ancienne
    // date restait et faussait « à ramener » / l'ordre de la liste).
    const ok = await safeQuery(async () => {
      const { error } = await supabaseBrowser()
        .from('order_courier')
        .upsert(
          { order_id: selOrder, courier_id: selCourier, zone_id: selZone || null, assigned_at: new Date().toISOString() },
          { onConflict: 'order_id' }
        )
      if (error) throw error
      return true
    })
    setBusy(false)
    if (ok !== null) {
      toast('Livreur attribué')
      setSelOrder('')
      load()
    }
  }

  /** Retrait d'une attribution (erreur de livreur / commande annulée…). */
  const unassign = async a => {
    if (!window.confirm('Retirer cette attribution de livraison ?')) return
    const ok = await safeQuery(async () => {
      const { error } = await supabaseBrowser().from('order_courier').delete().eq('order_id', a.order_id)
      if (error) throw error
      return true
    })
    if (ok !== null) {
      toast('Attribution retirée')
      load()
    }
  }

  if (!installed) {
    return (
      <div className="card p-4">
        <h2 className="serif text-xl font-bold">Livreurs & zones</h2>
        <p className="mut mt-2 text-sm">Tables manquantes : installez <code>supabase/13_pilier78.sql</code> dans le SQL Editor Supabase, puis revenez ici.</p>
        <button className="btn mt-3" onClick={load}>Réessayer</button>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="card p-4">
          <h2 className="serif mb-3 text-xl font-bold">Quartiers & tarifs</h2>
          <div className="mb-3 flex flex-wrap gap-2">
            <input className="inp flex-1 basis-full sm:basis-40" placeholder="Quartier (ex. Tevragh-Zeina)" value={zoneName} onChange={e => setZoneName(e.target.value)} />
            <input type="text" inputMode="decimal" className="inp" style={{ maxWidth: 120 }} placeholder="Tarif MRU" value={zoneFee} onChange={e => setZoneFee(e.target.value)} />
            <button className="btn gold" onClick={createZone} disabled={busy}>+ Zone</button>
          </div>
          <div className="space-y-1">
            {zones.map(z => (
              <div key={z.id} className="row">
                <span className="flex-1 text-sm font-bold">{z.name}</span>
                <b>{M(z.fee)}</b>
                <button className="btn sm" onClick={() => editFee(z)}>Modifier</button>
              </div>
            ))}
            {!zones.length && <p className="mut text-sm">Aucune zone. Ajoutez les quartiers livrés avec leur tarif.</p>}
          </div>
        </div>

        <div className="card p-4">
          <h2 className="serif mb-3 text-xl font-bold">Livreurs</h2>
          <div className="mb-3 flex flex-wrap gap-2">
            <input className="inp flex-1 basis-full sm:basis-40" placeholder="Nom du livreur" value={courierName} onChange={e => setCourierName(e.target.value)} />
            <input className="inp min-w-0 flex-1 basis-32" inputMode="tel" placeholder="Téléphone" value={courierPhone} onChange={e => setCourierPhone(e.target.value)} />
            <button className="btn gold" onClick={createCourier} disabled={busy}>+ Livreur</button>
          </div>
          <div className="space-y-1">
            {couriers.map(c => (
              <div key={c.id} className="row">
                <span className="flex-1 text-sm font-bold">
                  {c.name} <span className="mut font-normal">{c.phone || ''}</span>
                  {!c.is_active && <span className="mut"> · inactif</span>}
                </span>
                <span className="text-sm">
                  À ramener : <b className="gt">{M((toBringBack[c.id]?.gross || 0) - (toBringBack[c.id]?.fees || 0))}</b>
                  <span className="mut text-xs"> ({toBringBack[c.id]?.n || 0} livraison(s))</span>
                </span>
                <button className="btn sm" onClick={() => toggleCourier(c)}>{c.is_active ? 'Désactiver' : 'Activer'}</button>
              </div>
            ))}
            {!couriers.length && <p className="mut text-sm">Aucun livreur.</p>}
          </div>
        </div>
      </div>

      <div className="card p-4">
        <h2 className="serif mb-3 text-xl font-bold">Attribuer une livraison</h2>
        <div className="grid gap-2 sm:grid-cols-4">
          <select className="inp" value={selOrder} onChange={e => setSelOrder(e.target.value)}>
            <option value="">— Commande —</option>
            {openOrders.map(o => (
              <option key={o.id} value={o.id}>{o.table} · {ticketNo(o)} · {M(o.subtotal)}</option>
            ))}
          </select>
          <select className="inp" value={selCourier} onChange={e => setSelCourier(e.target.value)}>
            <option value="">— Livreur —</option>
            {couriers.filter(c => c.is_active).map(c => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          <select className="inp" value={selZone} onChange={e => setSelZone(e.target.value)}>
            <option value="">— Zone (facultatif) —</option>
            {zones.map(z => (
              <option key={z.id} value={z.id}>{z.name} · {M(z.fee)}</option>
            ))}
          </select>
          <button className="btn gold" onClick={assign} disabled={busy}>Attribuer</button>
        </div>
        <p className="mut mt-2 text-xs">« À ramener » = espèces des livraisons fermées (non annulées, 7 derniers jours) − frais de zone (les frais restent au livreur). Les paiements mobiles (Bankily…) arrivent directement : ils ne comptent pas dans l’argent à ramener.</p>
      </div>

      <div className="card p-4">
        <h2 className="serif mb-3 text-xl font-bold">Livraisons attribuées</h2>
        <div className="space-y-1 text-sm">
          {assigns.map(a => {
            const o = byId[a.order_id]
            return (
              <div key={a.order_id} className="row">
                <span className="flex-1">
                  {o ? `${o.table} · ${ticketNo(o)} · ${M(o.subtotal)}` : a.order_id}
                  {a.zone_id ? ` · ${zoneById[a.zone_id]?.name || ''}` : ''}
                </span>
                <span className="mut text-xs">{dt(a.assigned_at)}</span>
                <b>{courierById[a.courier_id]?.name || '—'}</b>
                <button className="btn sm red" onClick={() => unassign(a)}>Retirer</button>
              </div>
            )
          })}
          {!assigns.length && <p className="mut text-sm">Aucune livraison attribuée.</p>}
        </div>
      </div>
    </div>
  )
}
