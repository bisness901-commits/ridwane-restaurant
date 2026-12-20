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
 *
 * Piège corrigé (20/12 c) : le marqueur sessionStorage « rechargé pour
 * ce build » était posé AVANT le reload et bloquait ensuite pour
 * toujours — si le reload resservait l'ancienne page (vieux cache SW),
 * la page restait piégée sur l'ancien build, sans jamais réessayer.
 * Le marqueur ne bloque que si le build COURANT est celui pour lequel
 * on a rechargé (reload réussi, rien à refaire) ; si le build courant
 * est toujours l'ancien, on réessaie — borné (délai entre essais,
 * nombre d'essais, puis longue pause) pour ne pas boucler en reloads.
 */

export const RELOAD_MARKER_KEY = 'rw-reloaded-for'
export const RELOAD_RETRY_MS = 60_000 // délai mini entre deux reloads pour le même build
export const RELOAD_MAX_TRIES = 5 // essais par build avant longue pause
export const RELOAD_COOLDOWN_MS = 10 * 60_000 // pause après épuisement des essais

/** Marqueur stocké : JSON { build, at, tries }. L'ancien format (build
 *  seul, posé avant le reload) est relu comme un essai ancien. */
export function parseReloadMarker(raw) {
  if (!raw) return null
  try {
    const m = JSON.parse(raw)
    if (m && typeof m.build === 'string' && m.build) {
      return { build: m.build, at: Number(m.at) || 0, tries: Number(m.tries) || 1 }
    }
  } catch { /* ancien format ci-dessous */ }
  return { build: String(raw), at: 0, tries: 1 }
}

/**
 * Décide du reload pour un contrôle de version. Fonction pure (tests).
 * @param {object} a - { currentBuild (build de cette page), serverBuild,
 *   marker (parseReloadMarker), now }
 * @returns {{ reload:boolean, marker:object|null, clearMarker?:boolean }}
 *   marker = nouveau marqueur à stocker si reload ; clearMarker = la
 *   page est à jour, le marqueur ne sert plus.
 */
export function decideVersionReload({ currentBuild, serverBuild, marker, now = Date.now() }) {
  if (!serverBuild || !currentBuild || serverBuild === currentBuild) {
    return { reload: false, marker: null, clearMarker: true }
  }
  // Reload déjà réussi pour le build courant et le serveur est passé à
  // un build encore plus récent : le marqueur ne bloque pas, on recharge
  // pour le nouveau build (nouvelle série d'essais).
  // Reload tenté pour CE build serveur mais page toujours sur l'ancien
  // build (cache) : réessayer, borné — jamais bloqué pour toujours,
  // jamais en boucle serrée.
  if (marker && marker.build === serverBuild && currentBuild !== marker.build) {
    const since = now - (marker.at || 0)
    if (marker.tries >= RELOAD_MAX_TRIES) {
      if (since < RELOAD_COOLDOWN_MS) return { reload: false, marker }
      return { reload: true, marker: { build: serverBuild, at: now, tries: 1 } }
    }
    if (since < RELOAD_RETRY_MS) return { reload: false, marker }
    return { reload: true, marker: { build: serverBuild, at: now, tries: marker.tries + 1 } }
  }
  return { reload: true, marker: { build: serverBuild, at: now, tries: 1 } }
}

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
        if (draft) return // panier en cours : on attend, marqueur intact
        let marker = null
        try {
          marker = parseReloadMarker(sessionStorage.getItem(RELOAD_MARKER_KEY))
        } catch {}
        const decision = decideVersionReload({
          currentBuild: current.current,
          serverBuild: buildId,
          marker
        })
        try {
          if (decision.clearMarker) sessionStorage.removeItem(RELOAD_MARKER_KEY)
          else if (decision.reload && decision.marker) {
            sessionStorage.setItem(RELOAD_MARKER_KEY, JSON.stringify(decision.marker))
          }
        } catch {}
        if (decision.reload) window.location.reload()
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
