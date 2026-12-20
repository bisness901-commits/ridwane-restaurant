'use client'

import { useEffect, useState } from 'react'
import Icon from '@/components/Icon'
import { isStandalone, promptInstall, setInstallPrompt, subscribeInstall } from '@/lib/pwa'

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
            window.addEventListener('online', () => reg.update().catch(() => {}))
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
        const draft = window.__dugoutDraft || (window.__dugoutDrafts && window.__dugoutDrafts.size > 0)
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

    window.addEventListener('beforeinstallprompt', onPrompt)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    setOffline(!navigator.onLine)

    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  if (!offline) return null
  return (
    <div
      className="fixed bottom-0 left-0 right-0 z-[55] px-3 py-2 text-center text-xs font-semibold"
      style={{ background: 'rgba(190,40,50,.95)', color: '#fff', paddingBottom: 'calc(.5rem + env(safe-area-inset-bottom))' }}
      role="status"
    >
      Hors ligne — continuez, les commandes sont gardées et partiront au retour du réseau.
    </div>
  )
}

/** Bouton « Installer l'app » : visible seulement si le navigateur le propose. */
export function InstallButton({ className = 'btn' }) {
  const [available, setAvailable] = useState(false)
  const [installed, setInstalled] = useState(false)

  useEffect(() => {
    setInstalled(isStandalone())
    return subscribeInstall(p => setAvailable(Boolean(p)))
  }, [])

  if (installed || !available) return null

  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        await promptInstall()
      }}
      title="Installer l’application sur cet appareil"
    >
      <Icon name="download" size={14} /> Installer
    </button>
  )
}
