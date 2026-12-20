'use client'

import { useEffect, useRef } from 'react'

/**
 * Actualisation automatique de l'app (demande d'Eod) : toutes les 5 s,
 * demande au serveur sa version (identifiant de build). Si elle a changé —
 * nouveau déploiement — la page se recharge toute seule, même si elle
 * était ouverte depuis des heures sur une ancienne version.
 * Aucune action tant que la version est la même.
 * Sécurité : si une commande est en cours de composition (panier non vide,
 * signalé par `window.__dugoutDraft`), le rechargement attend que le
 * panier soit vide, pour ne pas perdre la commande.
 */
export default function VersionWatcher() {
  const current = useRef(null)

  useEffect(() => {
    const check = async () => {
      if (document.visibilityState === 'hidden' || !navigator.onLine) return
      try {
        const res = await fetch('/api/version', { cache: 'no-store' })
        if (!res.ok) return
        const { buildId } = await res.json()
        if (!buildId) return
        if (current.current === null) {
          current.current = buildId
          return
        }
        if (buildId !== current.current && !window.__dugoutDraft) {
          window.location.reload()
        }
      } catch {
        // Hors ligne ou serveur injoignable : on réessaie dans 5 s.
      }
    }
    check()
    const id = setInterval(check, 5000)
    const onVisible = () => { if (document.visibilityState === 'visible') check() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', check)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', check)
    }
  }, [])

  return null
}
