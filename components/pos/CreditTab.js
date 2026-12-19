'use client'

import { useEffect, useMemo, useState } from 'react'
import { M, dt, rest, ticketNo } from '@/lib/config'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import {
  addCreditCustomer, listCreditCustomers, listCreditTransactions,
  putOrderOnCredit, recordCreditPayment, safeQuery
} from '@/lib/api/pilier78'

/**
 * Crédit — clients réguliers (Pilier 7).
 * - Créer / rechercher un client (nom, téléphone unique), voir son solde.
 * - Mettre une commande ouverte sur crédit (via la prop onCredit si le parent
 *   la fournit, sinon écriture directe credit_transactions + solde — voir
 *   lib/api/pilier78.js putOrderOnCredit).
 * - Enregistrer des remboursements partiels ou totaux.
 * Nécessite supabase/13_pilier78.sql.
 */
export default function CreditTab({ onCredit }) {
  const { orders } = usePos()
  const [customers, setCustomers] = useState(null) // null = pas encore chargé / tables absentes
  const [q, setQ] = useState('')
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [selected, setSelected] = useState(null)
  const [txs, setTxs] = useState([])
  const [payAmount, setPayAmount] = useState('')
  const [orderId, setOrderId] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    const rows = await safeQuery(listCreditCustomers)
    if (rows) setCustomers(rows)
  }
  useEffect(() => { load() }, [])

  const openOrders = useMemo(
    () => orders.filter(o => !o.closed && o.status !== 'annule' && rest(o) > 0),
    [orders]
  )
  const shown = (customers || []).filter(c =>
    (c.name + ' ' + (c.phone || '')).toLowerCase().includes(q.trim().toLowerCase())
  )
  const totalDue = (customers || []).reduce((a, c) => a + Number(c.balance || 0), 0)
  const chosenOrder = openOrders.find(o => o.id === orderId)

  const select = async c => {
    setSelected(c)
    setPayAmount('')
    const rows = await safeQuery(() => listCreditTransactions(c.id))
    setTxs(rows || [])
  }

  const create = async () => {
    if (!name.trim()) return toast('Nom du client requis', 'error')
    setBusy(true)
    const row = await safeQuery(() => addCreditCustomer({ name, phone }))
    setBusy(false)
    if (row) {
      toast('Client créé')
      setName('')
      setPhone('')
      await load()
      select(row)
    }
  }

  const creditOrder = async () => {
    if (!selected) return toast('Choisissez un client', 'error')
    if (!chosenOrder) return toast('Choisissez une commande ouverte', 'error')
    const amount = rest(chosenOrder)
    setBusy(true)
    try {
      if (onCredit) {
        await onCredit(chosenOrder, amount, selected)
      } else {
        await putOrderOnCredit({ customerId: selected.id, orderId: chosenOrder.id, amount })
      }
      toast('Commande mise sur crédit : ' + M(amount))
      await load()
      select({ ...selected, balance: Number(selected.balance || 0) + amount })
    } catch (e) {
      toast(e.message || 'Mise sur crédit refusée', 'error')
    } finally {
      setBusy(false)
    }
  }

  const repay = async (full = false) => {
    if (!selected) return
    const amount = full ? Number(selected.balance || 0) : Number(payAmount)
    if (!(amount > 0)) return toast('Montant invalide', 'error')
    if (amount > Number(selected.balance || 0) + 0.01) return toast('Maximum : ' + M(selected.balance), 'error')
    setBusy(true)
    try {
      await recordCreditPayment({ customerId: selected.id, amount })
      toast('Remboursement enregistré : ' + M(amount))
      setPayAmount('')
      await load()
      select({ ...selected, balance: Math.max(0, Number(selected.balance || 0) - amount) })
    } catch (e) {
      toast(e.message || 'Remboursement refusé', 'error')
    } finally {
      setBusy(false)
    }
  }

  if (customers === null) {
    return (
      <div className="card p-4">
        <h2 className="serif text-xl font-bold">Crédit clients</h2>
        <p className="mut mt-2 text-sm">Chargement… Si ce message persiste, installez <code>supabase/13_pilier78.sql</code> dans le SQL Editor Supabase.</p>
        <button className="btn mt-3" onClick={load}>Réessayer</button>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 text-center">
        <div className="card p-3">
          <div className="gt text-2xl font-bold">{customers.length}</div>
          <div className="mut text-xs">Clients à crédit</div>
        </div>
        <div className="card p-3">
          <div className="gt text-2xl font-bold">{M(totalDue)}</div>
          <div className="mut text-xs">Total à recouvrer</div>
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <div className="card p-4">
          <h2 className="serif mb-3 text-xl font-bold">Clients réguliers</h2>
          <input className="inp mb-2" placeholder="Rechercher (nom, téléphone)…" value={q} onChange={e => setQ(e.target.value)} />
          <div className="mb-3 grid gap-2 sm:grid-cols-3">
            <input className="inp" placeholder="Nom du client" maxLength={80} value={name} onChange={e => setName(e.target.value)} />
            <input className="inp" inputMode="tel" placeholder="Téléphone" value={phone} onChange={e => setPhone(e.target.value)} />
            <button className="btn gold" onClick={create} disabled={busy}>+ Nouveau client</button>
          </div>
          <div className="max-h-80 space-y-2 overflow-auto">
            {shown.map(c => (
              <button key={c.id} onClick={() => select(c)} className={'row w-full text-left ' + (selected?.id === c.id ? 'on' : '')}>
                <span className="flex-1">
                  <span className="block text-sm font-bold">{c.name}</span>
                  <span className="mut text-xs">{c.phone || '—'}</span>
                </span>
                <b className={Number(c.balance) > 0 ? 'text-amber-300' : 'text-emerald-400'}>{M(c.balance)}</b>
              </button>
            ))}
            {!shown.length && <p className="mut text-sm">Aucun client.</p>}
          </div>
        </div>

        <div className="card p-4">
          {selected ? (
            <>
              <h2 className="serif mb-1 text-xl font-bold">{selected.name}</h2>
              <p className="mut mb-3 text-sm">
                {selected.phone || '—'} · Solde dû : <b className="text-amber-300">{M(selected.balance)}</b>
              </p>

              <h3 className="mb-2 text-sm font-bold">Mettre une commande sur crédit</h3>
              <div className="mb-3 flex gap-2">
                <select className="inp flex-1" value={orderId} onChange={e => setOrderId(e.target.value)}>
                  <option value="">— Commande ouverte —</option>
                  {openOrders.map(o => (
                    <option key={o.id} value={o.id}>
                      {o.table} · {ticketNo(o)} · reste {M(rest(o))}
                    </option>
                  ))}
                </select>
                <button className="btn gold" onClick={creditOrder} disabled={busy || !chosenOrder}>
                  Mettre sur crédit
                </button>
              </div>
              <p className="mut mb-3 text-xs">Le reste à payer de la commande est ajouté au solde du client. La commande reste ouverte côté caisse : pensez à la solder / l’annuler une fois le crédit enregistré, ou à laisser le suivi ici.</p>

              <h3 className="mb-2 text-sm font-bold">Remboursement</h3>
              <div className="mb-3 flex gap-2">
                <input type="number" className="inp flex-1" placeholder="Montant (MRU)" min="1" max={selected.balance} value={payAmount} onChange={e => setPayAmount(e.target.value)} />
                <button className="btn gold" onClick={() => repay(false)} disabled={busy}>Encaisser</button>
                <button className="btn" onClick={() => repay(true)} disabled={busy || !(Number(selected.balance) > 0)}>Tout solder</button>
              </div>

              <h3 className="mb-2 text-sm font-bold">Historique</h3>
              <div className="max-h-56 space-y-1 overflow-auto text-sm">
                {txs.map(tx => (
                  <div key={tx.id} className="row">
                    <span className="flex-1">
                      {tx.type === 'credit' ? 'Crédit' : 'Remboursement'}
                      {tx.note ? <span className="mut"> · {tx.note}</span> : ''}
                    </span>
                    <span className="mut text-xs">{dt(tx.created_at)}</span>
                    <b className={tx.type === 'credit' ? 'text-amber-300' : 'text-emerald-400'}>
                      {tx.type === 'credit' ? '+' : '−'}{M(tx.amount)}
                    </b>
                  </div>
                ))}
                {!txs.length && <p className="mut text-sm">Aucun mouvement.</p>}
              </div>
            </>
          ) : (
            <p className="mut text-sm">Sélectionnez un client pour voir son solde, mettre une commande sur crédit ou encaisser un remboursement.</p>
          )}
        </div>
      </div>
    </div>
  )
}
