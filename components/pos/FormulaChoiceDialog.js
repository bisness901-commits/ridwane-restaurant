'use client'

import { useEffect, useState } from 'react'
import { supabaseBrowser } from '@/lib/supabase/browser'
import Icon from '@/components/Icon'
import { Dialog } from './OrdersTab'

const safeImg = u => (typeof u === 'string' && /^(https?:\/\/|data:image\/|\/produits\/|\/brand\/)/i.test(u) ? u : '')

/**
 * Choix d'une formule (ex. Pause café) : une étape par groupe (café puis
 * jus), les plats du groupe en petits carrés photo alignés. Un tap sur un
 * carré = choix validé, on passe au groupe suivant ; au dernier groupe, la
 * note (« Café : NSNS · Jus : Jus orange ») part dans onPick et la
 * commande peut passer. Les plats en rupture sont grisés (rupture lue
 * dans menu_stock_status, comme la grille) — sauf si la dépendance du
 * stock est désactivée (stockOn = false), auquel cas tout est choisissable.
 */
export default function FormulaChoiceDialog({ dish, groups, menu, onPick, onClose, stockOn = true }) {
  const [step, setStep] = useState(0)
  const [picks, setPicks] = useState([]) // plat choisi par groupe
  const [rupture, setRupture] = useState({})
  useEffect(() => {
    let alive = true
    supabaseBrowser()
      ?.rpc('menu_stock_status')
      .then(({ data, error }) => {
        if (!alive || error) return
        const map = {}
        for (const r of data || []) map[r.menu_item_id] = r.missing
        setRupture(map)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [])

  const group = groups[step]
  if (!group) return null
  const choices = (menu || []).filter(d => d.on !== false && d.cat === group.cat)

  const pick = choice => {
    const next = [...picks]
    next[step] = choice
    if (step + 1 < groups.length) {
      setPicks(next)
      setStep(step + 1)
    } else {
      const note = groups.map((g, i) => `${g.label} : ${next[i]?.name || ''}`).join(' · ')
      onPick(note)
    }
  }

  return (
    <Dialog title={dish.name} onClose={onClose}>
      <p className="mut mb-2 text-sm font-bold">{group.question}</p>
      {picks.slice(0, step).map((p, i) => (
        <p key={groups[i].label} className="mb-2 text-sm">
          <b>{groups[i].label} :</b> {p.name} ✓
        </p>
      ))}
      <div className="grid grid-cols-3 gap-2">
        {choices.map(c => {
          const rupt = stockOn ? rupture[c.id] : null
          return (
            <button
              key={c.id}
              type="button"
              disabled={!!rupt}
              onClick={() => pick(c)}
              className="card overflow-hidden p-0 text-left"
              style={rupt ? { opacity: 0.5 } : null}
              aria-label={c.name + (rupt ? ' (rupture)' : '')}
            >
              <div className="relative flex h-16 items-center justify-center" style={{ background: 'rgba(20,5,9,.4)' }}>
                {safeImg(c.img) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={safeImg(c.img)} alt={c.name} loading="lazy" className="h-full w-full object-cover" />
                ) : (
                  <span className="gt opacity-70" aria-hidden="true">
                    <Icon name="plate" size={28} />
                  </span>
                )}
              </div>
              <div className="p-2 text-xs font-bold leading-tight">
                {c.name}
                {rupt && <span style={{ color: '#f87171' }}> — Rupture</span>}
              </div>
            </button>
          )
        })}
        {!choices.length && <p className="mut text-sm">Aucun plat dans ce groupe.</p>}
      </div>
      {step > 0 && (
        <button type="button" className="btn mt-3" onClick={() => setStep(step - 1)}>
          ← Retour
        </button>
      )}
    </Dialog>
  )
}
