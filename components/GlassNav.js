'use client'

import { useEffect, useRef, useState } from 'react'

/**
 * Barre de navigation « Liquid Glass » — menu n°1 du reel me20.studio
 * (6 glass menus) choisi par Eod : pilule en verre dépoli, bulle de
 * sélection qui glisse d'un élément à l'autre comme du liquide.
 * Utilisée pour les menus de l'app : onglets du POS et catégories du menu.
 */
export default function GlassNav({ items, value, onChange, ariaLabel, className = '' }) {
  const wrapRef = useRef(null)
  const btnRefs = useRef({})
  const [bubble, setBubble] = useState({ x: 0, w: 0, ready: false })
  // Flèches de défilement : la barre défile déjà (overflow-x auto) mais sa
  // barre de défilement est masquée — sur l'écran de caisse (souris, pas de
  // geste tactile évident) il n'y avait aucun moyen visible d'aller voir les
  // onglets de l'autre côté (ex. « Menu & Produits » pour ajouter un
  // produit). Les flèches ‹ › défilent la barre ; chacune n'apparaît que
  // quand il y a quelque chose dans sa direction.
  const [canLeft, setCanLeft] = useState(false)
  const [canRight, setCanRight] = useState(false)

  const updateArrows = () => {
    const el = wrapRef.current
    if (!el) return
    const left = el.scrollLeft > 4
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4
    setCanLeft(l => (l === left ? l : left))
    setCanRight(r => (r === right ? r : right))
  }

  const scrollBy = dir => {
    const el = wrapRef.current
    if (!el) return
    el.scrollBy({ left: dir * Math.max(220, el.clientWidth * 0.7), behavior: 'smooth' })
  }

  const position = () => {
    const btn = btnRefs.current[value]
    if (!btn) return
    setBubble(b => {
      const next = { x: btn.offsetLeft, w: btn.offsetWidth, ready: true }
      return b.x === next.x && b.w === next.w && b.ready ? b : next
    })
  }

  // Repositionne après chaque rendu (liste filtrée par rôle, chargement…).
  useEffect(() => {
    position()
    updateArrows()
  })
  // Révèle l'élément actif quand il change (clic de l'utilisateur).
  // Ne pas défiler au premier rendu : au chargement, scrollIntoView
  // descendait la page (~60 px) et le haut du hero passait sous le
  // header fixe — le sur-titre « CAFÉ ARTISANAL · NOUAKCHOTT » et le
  // haut de « Bon café, » étaient masqués (constaté 20/11).
  const firstRender = useRef(true)
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    btnRefs.current[value]?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])
  useEffect(() => {
    const el = wrapRef.current
    window.addEventListener('resize', position)
    if (el) {
      updateArrows()
      el.addEventListener('scroll', updateArrows, { passive: true })
    }
    return () => {
      window.removeEventListener('resize', position)
      if (el) el.removeEventListener('scroll', updateArrows)
    }
  }, [])

  return (
    <div className={'glass-nav-wrap ' + className}>
      <div className="glass-nav" ref={wrapRef} role="tablist" aria-label={ariaLabel}>
        <span
          className="glass-bubble"
          style={{ transform: `translateX(${bubble.x}px)`, width: bubble.w, opacity: bubble.ready ? 1 : 0 }}
          aria-hidden="true"
        />
        {items.map(it => (
          <button
            key={it.id}
            ref={el => {
              btnRefs.current[it.id] = el
            }}
            type="button"
            role="tab"
            aria-selected={value === it.id}
            className={'glass-item' + (value === it.id ? ' on' : '')}
            onClick={() => onChange(it.id)}
          >
            {it.icon}
            <span>{it.label}</span>
          </button>
        ))}
      </div>
      {canLeft && (
        <button type="button" className="glass-nav-arrow left" onClick={() => scrollBy(-1)} aria-label="Voir les onglets à gauche">
          ‹
        </button>
      )}
      {canRight && (
        <button type="button" className="glass-nav-arrow right" onClick={() => scrollBy(1)} aria-label="Voir les onglets à droite">
          ›
        </button>
      )}
    </div>
  )
}
