'use client'
import { useEffect, useState } from 'react'
import { APP_ENTRY_CODE, APP_ENTRY_STORAGE_KEY, BRAND } from '@/lib/config'

// Code d'entrée de l'application (Eod, 06/12, 14h) : sans ce code, on ne
// voit même pas l'écran des profils. Déverrouillé pour la session de
// l'onglet (sessionStorage) : un rechargement de page garde l'accès, une
// fermeture / réouverture de l'onglet ou du navigateur redemande le code.
// Le verrouillage par le logo (logout) efface aussi ce drapeau.
export default function AppGate({ children }) {
  const [ready, setReady] = useState(false)
  const [unlocked, setUnlocked] = useState(false)
  const [code, setCode] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    try {
      setUnlocked(sessionStorage.getItem(APP_ENTRY_STORAGE_KEY) === '1')
    } catch {
      setUnlocked(false)
    }
    setReady(true)
  }, [])

  // Avant de connaître l'état : ne rien afficher (ni l'appli, ni la grille).
  if (!ready) return null
  if (unlocked) return <>{children}</>

  const submit = e => {
    e?.preventDefault()
    if (code.trim() === APP_ENTRY_CODE) {
      try {
        sessionStorage.setItem(APP_ENTRY_STORAGE_KEY, '1')
      } catch {}
      setUnlocked(true)
    } else {
      setError('Code incorrect')
      setCode('')
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center p-5">
      <div className="card p-6">
        <section className="brand-banner" aria-label="Ridwane Restaurant — Saveurs • Qualité • Accueil">
          <div className="mb-4 flex items-center gap-3">
            <div
              className="gt flex h-11 w-11 items-center justify-center rounded-xl"
              style={{ border: '1px solid var(--gold)', background: 'rgba(217,180,63,.08)' }}
            >
              <img src="/brand/logo.jpg" alt="Logo Ridwane Restaurant" width={44} height={44} className="h-11 w-11 rounded-xl object-contain" />
            </div>
            <div>
              <div className="serif text-xl font-bold leading-tight">{BRAND.n}</div>
              <div className="mut text-xs">Code d&apos;entrée de l&apos;application</div>
            </div>
          </div>
        </section>
        <form onSubmit={submit} className="space-y-2">
          <label className="mut text-xs" htmlFor="entry-code">
            Entrez le code pour ouvrir l&apos;application
          </label>
          <input
            id="entry-code"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            autoFocus
            className="inp text-center text-xl tracking-widest"
            placeholder="••••••••"
            value={code}
            onChange={e => {
              setCode(e.target.value.replace(/\D/g, '').slice(0, 8))
              setError('')
            }}
            required
          />
          {error && (
            <p className="text-sm" style={{ color: '#ff9a9a' }} role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn mt-4 w-full">
            Entrer
          </button>
        </form>
      </div>
    </main>
  )
}
