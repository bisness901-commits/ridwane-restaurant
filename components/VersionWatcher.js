'use client'

import { useEffect, useRef } from 'react'

/**
 * Actualisation automatique de l'app (demande d'Eod) : toutes les 60 s,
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
    let inFlight = false
    const check = async () => {
      if (inFlight || document.visibilityState === 'hidden' || !navigator.onLine) return
      inFlight = true
      try {
        // Timeout : un réseau qui pend ne doit pas empiler les contrôles.
        const res = await fetch('/api/version', { cache: 'no-store', signal: AbortSignal.timeout ? AbortSignal.timeout(10_000) : undefined })
        if (!res.ok) return
        const { buildId } = await res.json()
        if (!buildId) return
        // Build de CETTE page (injecté au déploiement) : si le serveur a
        // une autre version, la page vient d'un vieux cache -> recharge.
        // Avant, on mémorisait la version serveur au premier contrôle :
        // une vieille page en cache ne se rechargeait jamais (20/12).
        const pageBuild = process.env.NEXT_PUBLIC_BUILD_ID || ''
        if (current.current === null) current.current = pageBuild || buildId
        const draft = window.__dugoutDraft || window.__rwPrinting || (window.__dugoutDrafts && window.__dugoutDrafts.size > 0)
        if (buildId !== current.current && !draft) {
          try {
            if (sessionStorage.getItem('rw-reloaded-for') === buildId) return
            sessionStorage.setItem('rw-reloaded-for', buildId)
          } catch {}
          window.location.reload()
        }
      } catch {
        // Hors ligne ou serveur injoignable : on réessaie dans 60 s.
      } finally {
        inFlight = false
      }
    }
    check()
    const id = setInterval(check, 60000)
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
