'use client'

import { useState } from 'react'
import { usePos } from './PosProvider'

const WORD = 'SUPPRIMER'
const DELETED = [
  'Commandes, paiements, bons et historique',
  'Dépenses, charges fixes, pertes et clôtures',
  'Stock magasin et stock cuisine, avec leurs articles',
  'Livreurs, quartiers et clients à crédit'
]
const KEPT = [
  'Le menu : rubriques, plats, prix et photos',
  'Les fiches techniques (stock d’ingrédients remis à 0)',
  'Les tables et leurs QR codes',
  'Les comptes de l’équipe et les réglages'
]

/** Remise à neuf (admin). Protections : réseau obligatoire, rien en attente sur
 *  ce téléphone, mot à taper, copie complète faite par la base avant d'effacer. */
export default function ResetTab() {
  const { orders, pendingCount, offline, resetAll } = usePos()
  const [word, setWord] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(null)
  const open = orders.filter(o => !o.closed && o.status !== 'annule').length
  const blocked = offline
    ? 'Pas de réseau : la remise à neuf se fait seulement avec une connexion.'
    : pendingCount > 0
      ? pendingCount + ' opération(s) pas encore envoyée(s) sur ce téléphone : attendez qu’elles partent.'
      : null
  const ready = !blocked && !busy && word.trim().toUpperCase() === WORD

  const run = async () => {
    if (!ready) return
    if (!window.confirm('Dernière vérification : tout effacer sauf le menu ?')) return
    setBusy(true)
    const res = await resetAll(WORD)
    setBusy(false)
    if (res) { setDone(res); setWord('') }
  }

  if (done) {
    return (
      <div className="card space-y-2 p-4" role="status">
        <h2 className="serif text-xl font-bold">Remise à neuf terminée</h2>
        <p className="text-sm">
          {done.counts?.orders || 0} commande(s) et {done.counts?.payments || 0} paiement(s) effacés. Le menu est intact et la prochaine commande aura le numéro 1.
        </p>
        <p className="mut text-sm">Une copie de sécurité est gardée dans la base : sauvegarde n° {done.backup_id}. Notez ce numéro.</p>
      </div>
    )
  }

  return (
    <div className="card space-y-4 p-4" style={{ maxWidth: 640 }}>
      <div>
        <h2 className="serif text-xl font-bold">Tout supprimer sauf le menu</h2>
        <p className="mut text-sm">Pour repartir de zéro, par exemple avant l’ouverture.</p>
      </div>
      <div>
        <h3 className="mb-1 font-bold">Sera effacé</h3>
        <ul className="list-disc space-y-1 pl-5 text-sm">{DELETED.map(t => <li key={t}>{t}</li>)}</ul>
      </div>
      <div>
        <h3 className="mb-1 font-bold">Sera gardé</h3>
        <ul className="list-disc space-y-1 pl-5 text-sm">{KEPT.map(t => <li key={t}>{t}</li>)}</ul>
      </div>
      {open > 0 && <p className="rw-err text-sm font-bold">Attention : {open} commande(s) encore ouverte(s) seront effacées aussi.</p>}
      <p className="mut text-sm">Avant de commencer, vérifiez que les autres téléphones de l’équipe sont connectés et n’ont rien en attente.</p>
      <label className="block text-sm">
        <span className="mb-1 block font-bold">Tapez {WORD} pour confirmer</span>
        <input className="inp" value={word} onChange={e => setWord(e.target.value)} autoComplete="off" autoCapitalize="characters" placeholder={WORD} disabled={busy} />
      </label>
      {blocked && <p className="rw-err text-sm font-bold" role="alert">{blocked}</p>}
      <button className="btn rw-danger w-full" disabled={!ready} onClick={run}>
        {busy ? 'Effacement en cours…' : 'Tout supprimer sauf le menu'}
      </button>
    </div>
  )
}
