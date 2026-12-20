'use client'

import { SOLD_SPLIT_HOUR, soldToday } from '@/lib/assistant'
import { usePos } from './PosProvider'

function fmt(n) {
  return Number(n || 0).toLocaleString('fr-FR', { maximumFractionDigits: 3 })
}

/**
 * Inventaire du jour : tout ce qui est sorti aujourd'hui, produit par
 * produit, matin et soir séparés (matin = avant 16 h, soir = à partir
 * de 16 h, comme partout). Une commande compte dès qu'elle est lancée,
 * même si elle n'est pas encore payée — les produits ont quitté la cuisine.
 * Les commandes annulées et les commandes récap ne comptent pas.
 */
export default function InventoryTab() {
  const { orders } = usePos()
  const { rows, totals, orderCount } = soldToday(orders)
  const today = new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })

  return (
    <div className="card gb p-4">
      <h2 className="serif text-xl font-bold">Inventaire du jour</h2>
      <p className="mut text-sm">
        {today} — Matin : avant {SOLD_SPLIT_HOUR} h · Soir : à partir de {SOLD_SPLIT_HOUR} h
      </p>

      <div className="mt-3 flex flex-wrap gap-2 text-sm">
        <span className="rounded-lg px-3 py-2 font-bold" style={{ background: 'rgba(232,197,82,.14)' }}>
          Matin : {fmt(totals.matin)} produits
        </span>
        <span className="rounded-lg px-3 py-2 font-bold" style={{ background: 'rgba(232,197,82,.14)' }}>
          Soir : {fmt(totals.soir)} produits
        </span>
        <span className="rounded-lg px-3 py-2 font-bold" style={{ background: 'rgba(232,197,82,.14)' }}>
          Total : {fmt(totals.total)} produits · {fmt(orderCount)} commande(s)
        </span>
        <span className="rounded-lg px-3 py-2 font-bold" style={{ background: 'rgba(232,197,82,.14)' }}>
          Montant : {fmt(totals.amount)} MRU
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="mut mt-4 text-sm">Rien n’est sorti aujourd’hui pour l’instant.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="mut text-left">
                <th className="py-2 pr-2 font-normal">Produit</th>
                <th className="py-2 pr-2 text-right font-normal">Matin</th>
                <th className="py-2 pr-2 text-right font-normal">Soir</th>
                <th className="py-2 pr-2 text-right font-normal">Total</th>
                <th className="py-2 text-right font-normal">Montant</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.name} className="border-t" style={{ borderColor: 'rgba(255,255,255,.08)' }}>
                  <td className="py-2 pr-2 font-bold">{r.name}</td>
                  <td className="py-2 pr-2 text-right">{fmt(r.matin)}</td>
                  <td className="py-2 pr-2 text-right">{fmt(r.soir)}</td>
                  <td className="py-2 pr-2 text-right font-bold">{fmt(r.total)}</td>
                  <td className="py-2 text-right">{fmt(r.amount)} MRU</td>
                </tr>
              ))}
              <tr className="border-t font-bold" style={{ borderColor: 'rgba(255,255,255,.15)' }}>
                <td className="py-2 pr-2">Total</td>
                <td className="py-2 pr-2 text-right">{fmt(totals.matin)}</td>
                <td className="py-2 pr-2 text-right">{fmt(totals.soir)}</td>
                <td className="py-2 pr-2 text-right">{fmt(totals.total)}</td>
                <td className="py-2 text-right">{fmt(totals.amount)} MRU</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      <p className="mut mt-3 text-xs">
        Commandes annulées exclues. Montant au prix carte (un produit « Importé » compte à 60 MRU à la caisse, pas ici).
      </p>
    </div>
  )
}
