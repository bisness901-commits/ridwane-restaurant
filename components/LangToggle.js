'use client'

import { useEffect, useState } from 'react'
import { getLang, setLang } from '@/lib/i18n'

/**
 * Petit bouton FR / AR. Persiste le choix en localStorage ('dugout-lang'),
 * met à jour <html lang dir> et émet l'évènement 'dugout:lang' pour que les
 * composants qui utilisent t(key, lang) se rafraîchissent.
 * À placer dans le header de PosApp et dans celui de ClientMenu.
 */
export default function LangToggle({ className = '' }) {
  const [lang, setLangState] = useState('fr')

  useEffect(() => {
    const l = getLang()
    setLangState(l)
    // Applique lang/dir au premier rendu (utile après rechargement en AR).
    if (document.documentElement.lang !== l) {
      document.documentElement.lang = l
      document.documentElement.dir = l === 'ar' ? 'rtl' : 'ltr'
    }
    const onLang = e => setLangState(e.detail || getLang())
    window.addEventListener('dugout:lang', onLang)
    return () => window.removeEventListener('dugout:lang', onLang)
  }, [])

  const toggle = () => setLangState(setLang(lang === 'fr' ? 'ar' : 'fr'))

  return (
    <button type="button" className={'btn ' + className} onClick={toggle} aria-label="Changer de langue / تغيير اللغة" title="Français / العربية">
      {lang === 'fr' ? 'عربي 🇲🇷' : 'Français 🇫🇷'}
    </button>
  )
}

/** Hook : langue courante, réactive à l'évènement 'dugout:lang'. */
export function useLang() {
  const [lang, setLangState] = useState('fr')
  useEffect(() => {
    setLangState(getLang())
    const onLang = e => setLangState(e.detail || getLang())
    window.addEventListener('dugout:lang', onLang)
    return () => window.removeEventListener('dugout:lang', onLang)
  }, [])
  return lang
}
