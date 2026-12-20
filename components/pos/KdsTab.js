'use client'

import { useEffect, useState } from 'react'
import { ST_LABEL, isRecapOrder, serviceDayKey, serviceDayWindow } from '@/lib/config'
import { usePos } from './PosProvider'

function minutesSince(t) {
  return Math.max(0, Math.floor((Date.now() - t) / 60000))
}

export default function KdsTab() {
  const { orders, setStatus } = usePos()
  const [, tick] = useState(0)

  useEffect(() => {
    const id = setInterval(() => tick(n => n + 1), 30000)
    return () => clearInterval(id)
  }, [])

  // Ni les commandes récap (impression de synthèse), ni les vieilles
  // commandes d'un service précédent (jour de service dès 7h UTC =
  // Nouakchott, avec 4 h de grâce — jamais l'heure locale de l'appareil).
  const serviceStart = Math.min(
    serviceDayWindow(serviceDayKey(Date.now())).start,
    Date.now() - 4 * 3600_000
  )
  const list = orders
    .filter(o => o.status !== 'annule' && !o.closed && o.st !== 'Servi' && o.items.length && !isRecapOrder(o) && o.t >= serviceStart)
    .sort((a, b) => a.t - b.t)

  // Commandes arrivées il y a moins de 2 minutes et toujours en attente :
  // bannière d'alerte (avec l'alarme sonore, côté cuisine).
  const fresh = list.filter(o => o.st === 'Attente' && Date.now() - o.t < 120000)

  const column = (label, title) => {
    const l = list.filter(o => o.st === label)
    return (
      <div>
        <h3 className="serif gt mb-2 font-bold lg:text-xl">
          {title} ({l.length})
        </h3>
        <div className="space-y-3 lg:space-y-4">
          {l.map(o => {
            const mins = minutesSince(o.t)
            const late = mins >= 10 && o.st === 'Attente'
            return (
              <article key={o.id} className={'card p-3 lg:p-5 ' + (late ? 'late' : '')}>
                <div className="mb-2 flex items-center justify-between">
                  <b className="serif text-lg lg:text-2xl">{o.table}</b>
                  <span className="chip lg:px-3 lg:py-1 lg:text-sm">{mins} min</span>
                </div>
                {o.items.map(i => (
                  <div key={i.id} className="py-0.5 text-base lg:py-1 lg:text-xl">
                    <b className="gt">{i.qty}×</b> {i.name}
                    {i.note && <i className="mut text-sm lg:text-base"> — {i.note}</i>}
                  </div>
                ))}
                {o.pendingLocal ? <div className="mt-2 text-sm font-bold" style={{ color: '#ffb347' }}>● Hors-ligne — en attente d’envoi</div> : null}
                <button
                  className="btn gold mt-2 w-full text-sm lg:mt-3 lg:py-3 lg:text-lg"
                  disabled={!!o.pendingCode || !!o.pendingLocal}
                  title={o.pendingCode || o.pendingLocal ? 'Disponible après la synchro' : undefined}
                  onClick={() => setStatus(o.id, o.st === 'Attente' ? 'Prêt' : 'Servi')}
                >
                  Marquer {o.st === 'Attente' ? 'prêt' : 'servi'}
                </button>
              </article>
            )
          })}
          {!l.length && <p className="mut text-sm lg:text-base">Rien ici.</p>}
        </div>
      </div>
    )
  }

  return (
    <div>
      {fresh.length > 0 && (
        <div className="alert-flash mb-4 rounded-xl p-4 text-center" role="alert" style={{ background: '#b91c1c', color: '#fff' }}>
          <div className="serif text-2xl font-bold lg:text-3xl">NOUVELLE COMMANDE</div>
          <div className="text-lg font-bold">{fresh.map(o => o.table).join(' · ')}</div>
        </div>
      )}
      <div className="grid gap-4 md:grid-cols-2 xl:gap-6">
        {column(ST_LABEL.attente, 'En préparation')}
        {column(ST_LABEL.pret, 'Prêtes à servir')}
      </div>
    </div>
  )
}
