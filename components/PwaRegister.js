'use client'

import { useEffect, useState } from 'react'
import Icon from '@/components/Icon'
import { isStandalone, promptInstall, setInstallPrompt, subscribeInstall } from '@/lib/pwa'
import { toast } from '@/lib/toast'

/** Enregistre le service worker, gère l'invite d'installation et l'état hors-ligne. */
export default function PwaRegister() {
  const [offline, setOffline] = useState(false)

  useEffect(() => {
    // Service worker (inutile en dev : le HMR serait masqué par le cache)
    if (process.env.NODE_ENV === 'production' && 'serviceWorker' in navigator) {
      const register = () =>
        navigator.serviceWorker
          .register('/sw.js', { updateViaCache: 'none' })
          .then(reg => {
            reg.update().catch(() => {})
            const trim = () => { try { (navigator.serviceWorker.controller || reg.active)?.postMessage('trim-cache') } catch {} }
            window.addEventListener('online', () => { reg.update().catch(() => {}); trim() })
            setInterval(trim, 30 * 60 * 1000)
          })
          .catch(() => {})
      // Nouveau service worker actif -> recharge une fois pour prendre
      // la nouvelle version (sinon vieux cache piégé, 20/12).
      let reloaded = false
      // 1ère installation : pas d'ancien contrôleur -> pas de rechargement
      // (la page vient d'être chargée, elle est déjà à jour).
      let hadController = Boolean(navigator.serviceWorker.controller)
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController) { hadController = true; return }
        const draft = window.__dugoutDraft || window.__rwPrinting || (window.__dugoutDrafts && window.__dugoutDrafts.size > 0)
        if (reloaded || draft) return
        reloaded = true
        window.location.reload()
      })
      if (document.readyState === 'complete') register()
      else window.addEventListener('load', register, { once: true })
    }

    const onPrompt = e => {
      e.preventDefault()
      setInstallPrompt(e)
    }
    const onOnline = () => setOffline(false)
    const onOffline = () => setOffline(true)

    const onInstalled = () => setInstallPrompt(null)
    window.addEventListener('beforeinstallprompt', onPrompt)
    window.addEventListener('appinstalled', onInstalled)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    setOffline(!navigator.onLine)

    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt)
      window.removeEventListener('appinstalled', onInstalled)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  useEffect(() => {
    if (offline) document.body.dataset.rwOffline = '1'
    else delete document.body.dataset.rwOffline
    return () => { delete document.body.dataset.rwOffline }
  }, [offline])

  if (!offline) return null
  return (
    <div className="rw-offline-banner no-print" role="status">
      Hors ligne — continuez, les commandes sont gardées et partiront au retour du réseau.
    </div>
  )
}

/** Bouton « Installer l'app » : visible seulement si le navigateur le propose. */
export function InstallButton({ className = 'btn' }) {
  const [available, setAvailable] = useState(false)
  const [installed, setInstalled] = useState(false)
  const [ios, setIos] = useState(false)

  useEffect(() => {
    setInstalled(isStandalone())
    // Safari iOS ne propose jamais beforeinstallprompt : on montre quand
    // même le bouton, avec le geste manuel (Partager -> écran d'accueil).
    const ua = navigator.userAgent || ''
    setIos(/iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
    return subscribeInstall(p => setAvailable(Boolean(p)))
  }, [])

  if (installed || (!available && !ios)) return null

  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        if (available) await promptInstall()
        else toast('Pour installer : bouton Partager, puis « Sur l’écran d’accueil ».')
      }}
      title="Installer l’application sur cet appareil"
    >
      <Icon name="download" size={14} /> Installer
    </button>
  )
}
