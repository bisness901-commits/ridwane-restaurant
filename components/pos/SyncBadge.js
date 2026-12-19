/**
 * Badge de synchro — Pilier 6.
 *
 * Petit composant à placer dans le header du POS (PosApp) :
 *   - "● Synchronisé" (vert) quand on est en ligne et qu'il n'y a rien en attente
 *   - "● Hors-ligne — Sauvegardé sur le PC" (orange) quand on est hors-ligne
 *     ou qu'il reste des opérations en file d'attente
 *
 * Les boutons « Choisir le dossier » et « Sauvegarder maintenant » ont été
 * RETIRÉS du header (Eod, 05/12) : la sauvegarde automatique (toutes les
 * 5 min, côté serveur) continue sans eux — ils ne servaient qu'à déclencher
 * une sauvegarde manuelle dans un dossier du PC.
 *
 * Props :
 *   - online?: boolean        (par défaut : navigator.onLine suivi en direct)
 *   - pendingCount?: number   (par défaut : 0 ; le parent peut passer
 *                              getSyncStatus().pending, mis à jour toutes les 30 s)
 *   - offlineSince?: number|null  (heure de la dernière synchro réussie ;
 *                              null = en ligne — les lectures viennent du serveur)
 */
'use client'

import { useEffect, useState } from 'react'
import { snapshotAge } from '@/lib/offline/cache'

export default function SyncBadge({ online, pendingCount = 0, offlineSince = null }) {
  const [liveOnline, setLiveOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const on = () => setLiveOnline(true)
    const off = () => setLiveOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])

  const effectiveOnline = online !== undefined ? online : liveOnline
  const pending = Number(pendingCount) || 0
  // Hors-ligne = lectures serveur en échec (offlineSince non null), même si
  // navigator.onLine dit vrai (Wi-Fi allumé, base injoignable).
  const synced = effectiveOnline && pending === 0 && offlineSince === null

  return (
    <span className="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
      <span
        className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold"
        style={{
          color: synced ? '#4ade80' : '#fdba74',
          border: '1px solid ' + (synced ? 'rgba(74,222,128,.5)' : 'rgba(253,186,116,.5)'),
          background: synced ? 'rgba(34,197,94,.12)' : 'rgba(249,115,22,.12)'
        }}
        title={synced ? 'En ligne, rien en attente' : pending + ' opération(s) en attente d’envoi'}
      >
        <span aria-hidden="true">●</span>
        {synced ? 'Synchronisé' : offlineSince !== null ? 'Hors-ligne — données de ' + snapshotAge(offlineSince).hhmm : 'Hors-ligne — Sauvegardé sur le PC'}
        {!synced && pending > 0 ? ` (${pending} en attente)` : ''}
      </span>
    </span>
  )
}
