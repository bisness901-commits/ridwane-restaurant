'use client'

/**
 * QR / lien public du menu (à emporter).
 *
 * Le lien pointe vers la page d'accueil publique (menu), SANS table ni
 * jeton : le client y consulte le menu et, si la commande client est
 * activée, commande à emporter. Aucune livraison n'est promise ici :
 * pas de frais ni de délai de livraison affichés.
 * Aucune nouvelle dépendance : on réutilise `qrcode` (déjà utilisé par QrTab).
 */

import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import Icon from '@/components/Icon'
import { toast } from '@/lib/toast'

export default function OnlineQr() {
  const [origin, setOrigin] = useState('')
  const [img, setImg] = useState('')

  const link = origin ? `${origin}/` : ''

  useEffect(() => {
    setOrigin(window.location.origin)
  }, [])

  useEffect(() => {
    if (!link) return
    let alive = true
    QRCode.toDataURL(link, {
      margin: 1,
      width: 420,
      errorCorrectionLevel: 'H',
      color: { dark: '#00241d', light: '#ffffff' }
    })
      .then(d => {
        if (alive) setImg(d)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [link])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link)
      toast('Lien du menu copié')
    } catch {
      toast('Copie impossible sur cet appareil', 'error')
    }
  }

  return (
    <div className="card p-4">
      <h2 className="serif text-xl font-bold">Menu en ligne (à emporter)</h2>
      <p className="mut mb-3 text-sm">
        Un seul lien public, sans table ni jeton : le client consulte le menu et commande à
        emporter. Les commandes arrivent dans l’onglet Commandes avec le canal « En ligne ».
      </p>
      <div className="flex flex-wrap items-center gap-4">
        {img ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={img} alt="QR menu en ligne" className="w-full max-w-[160px] rounded-lg bg-white p-1" />
        ) : (
          <div className="mut py-8 text-xs">Génération du QR…</div>
        )}
        <div className="min-w-0 flex-1 space-y-2">
          <code className="block truncate text-sm" title={link}>
            {link || '…'}
          </code>
          <div className="flex flex-wrap gap-2">
            <button className="btn" onClick={copy} disabled={!link}>
              Copier le lien
            </button>
            <a className="btn" href={link || undefined} target="_blank" rel="noreferrer" title="Tester">
              ↗ Tester
            </a>
          </div>
          <p className="mut text-xs">
            À imprimer sur les flyers, la carte de visite ou la vitrine. Pour les tables, gardez les QR
            individuels ci-dessous (ils identifient la table).
          </p>
        </div>
      </div>
      <p className="mut mt-3 flex items-center gap-1 text-xs">
        <Icon name="lock" size={12} /> Commande à emporter active uniquement si la commande client est
        activée (NEXT_PUBLIC_CLIENT_ORDERING=1) ; sinon le lien affiche le menu seul.
      </p>
    </div>
  )
}
