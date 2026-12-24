'use client'

import { useEffect, useState } from 'react'
import Icon from '@/components/Icon'

// Bouton clair / sombre (Eod, 20/12) : choix gardé sur l'appareil
// (localStorage « ridwane-theme »), appliqué via data-theme sur <html>.
// Le script inline de app/layout.js pose le thème avant l'affichage
// pour éviter un flash clair au rechargement.
export default function ThemeToggle({ className = '' }) {
  const [dark, setDark] = useState(false)
  useEffect(() => {
    setDark(document.documentElement.dataset.theme === 'dark')
  }, [])
  const toggle = () => {
    const next = dark ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    try { localStorage.setItem('ridwane-theme', next) } catch {}
    setDark(!dark)
  }
  return (
    <button
      type="button"
      className={'rw-themebtn ' + className}
      onClick={toggle}
      aria-label={dark ? 'Passer en mode clair' : 'Activer le mode sombre'}
      title={dark ? 'Mode clair' : 'Mode sombre'}
    >
      <Icon name={dark ? 'sun' : 'moon'} size={20} />
      <span className="rw-themelabel">{dark ? 'Clair' : 'Sombre'}</span>
    </button>
  )
}
