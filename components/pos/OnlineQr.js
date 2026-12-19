'use client'

/**
 * Pilier 4 — QR / lien public de commande en ligne (livraison & à emporter).
 *
 * À intégrer dans QrTab (voir snippet d'intégration dans le rapport) :
 * le lien pointe vers la page d'accueil publique (menu), SANS table ni jeton :
 * le client y choisit « Livraison » ou « À emporter ».
 * Aucune nouvelle dépendance : on réutilise `qrcode` (déjà utilisé par QrTab).
 *
 * Les frais de livraison affichés sont lus dans `settings.delivery_fee_mru`
 * (voir supabase/13_pilier34.sql) ; en cas d'échec de lecture on affiche
 * simplement « voir réglages » sans bloquer l'affichage du QR.
 */

import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import Icon from '@/components/Icon'
import { M } from '@/lib/config'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'

export default function OnlineQr() {
  const [origin, setOrigin] = useState('')
  const [img, setImg] = useState('')
  const [fee, setFee] = useState(null)

  const link = origin ? `${origin}/` : ''

  useEffect(() => {
    setOrigin(window.location.origin)
    const sb = supabaseBrowser()
    if (!sb) return
    let alive = true
    ;(async () => {
      const { data } = await sb.from('settings').select('delivery_fee_mru').eq('id', 1).maybeSingle()
      if (alive && data && Number(data.delivery_fee_mru) >= 0) setFee(Number(data.delivery_fee_mru))
    })()
    return () => {
      alive = false
    }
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
      toast('Lien de commande en ligne copié')
    } catch {
      toast('Copie impossible sur cet appareil', 'error')
    }
  }

  return (
    <div className="card p-4">
      <h2 className="serif text-xl font-bold">Commande en ligne (livraison &amp; à emporter)</h2>
      <p className="mut mb-3 text-sm">
        Un seul lien public, sans table ni jeton : le client choisit « Livraison » ou « À emporter » sur le
        menu. Les commandes arrivent dans l’onglet Commandes avec le canal « En ligne ».
      </p>
      <div className="flex flex-wrap items-center gap-4">
        {img ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={img} alt="QR commande en ligne" className="w-full max-w-[160px] rounded-lg bg-white p-1" />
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
            Frais de livraison :{' '}
            {fee === null ? (
              'définis dans les réglages (settings.delivery_fee_mru)'
            ) : fee > 0 ? (
              <b className="gt">{M(fee)}</b>
            ) : (
              'gratuite (0 MRU)'
            )}
          </p>
          <p className="mut text-xs">
            À imprimer sur les flyers, la carte de visite ou la vitrine. Pour les tables, gardez les QR
            individuels ci-dessous (ils identifient la table).
          </p>
        </div>
      </div>
      <p className="mut mt-3 flex items-center gap-1 text-xs">
        <Icon name="lock" size={12} /> Actif uniquement si la commande en ligne est activée
        (NEXT_PUBLIC_CLIENT_ORDERING=1).
      </p>
    </div>
  )
}
