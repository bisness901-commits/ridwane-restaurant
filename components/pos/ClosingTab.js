'use client'

import { useEffect, useMemo, useState } from 'react'
import { M, PAY_METHODS, countedOrders, dt, nouakchottDayKey, periodWindow, shiftDayKey } from '@/lib/config'
import { testCashDrawer } from '@/lib/drawer'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { listClosures, safeQuery, saveClosure } from '@/lib/api/pilier78'

const OWNER_PHONE_KEY = 'dugout-owner-phone'
const parseAmount = v => Number(String(v ?? '').replace(/[\s\u00a0\u202f]/g, '').replace(',', '.'))

/**
 * Clôture du service du soir (Pilier 7) : 16h-2h, PAS le jour calendaire.
 * Après minuit (et jusqu'au matin suivant), le service à clôturer reste
 * celui de la veille au soir — avant, à 1h du matin l'attendu retombait
 * à ~0 (nouveau jour calendaire) alors que le tiroir contenait la soirée.
 * Trou 2h-7h classé soir de la veille (lib/config.js) : les paiements /
 * dépenses de retard comptent dans ce service. Attendu = paiements du
 * service (toutes méthodes) ; le gérant saisit le compté (tiroir + mobile
 * vérifié), l'écart se calcule seul, bilan WhatsApp au propriétaire.
 * Anti-doublon : une seule clôture par jour de service (marqueur strict
 * dans la note + relecture de l'historique avant insertion ; l'unicité
 * en base resterait à poser côté SQL, hors de ce composant).
 */
export default function ClosingTab({ ownerPhone = '' }) {
  const { orders, expenses, staff } = usePos()
  const [counted, setCounted] = useState('')
  const [floatAmt, setFloatAmt] = useState('') // fond de caisse laissé dans le tiroir
  const [note, setNote] = useState('')
  const [phone, setPhone] = useState(ownerPhone)
  const [history, setHistory] = useState([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(OWNER_PHONE_KEY)
      if (saved && !ownerPhone) setPhone(saved)
    } catch { /* stockage indisponible */ }
    safeQuery(listClosures).then(rows => rows && setHistory(rows))
  }, [ownerPhone])

  // Service du soir à clôturer : celui commencé à 16h aujourd'hui si on
  // est après 16h, sinon celui de la veille (clôture après minuit / au
  // matin). Fenêtre periodWindow 'soir' : 16h -> 7h le lendemain
  // (16h-2h nominal + retards 2h-7h classés soir de la veille).
  const serviceDay = (() => {
    const now = new Date()
    const todayKey = nouakchottDayKey(now.getTime())
    return now.getUTCHours() >= 16 ? todayKey : shiftDayKey(todayKey, -1)
  })()
  const serviceLabel = new Date(serviceDay + 'T12:00:00Z').toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })
  const closureMarker = 'Service soir ' + serviceDay + ' (16h-2h)'
  const alreadyClosed = history.some(h => String(h.note || '').includes(closureMarker))
  // Fin nominale du service : 2h le lendemain (UTC = Nouakchott). Avant
  // cette heure, clôturer est anticipé : les paiements qui suivront ne
  // seront pas dans cette clôture et le doublon sera refusé ensuite —
  // confirmation explicite obligatoire.
  const serviceNominalEnd = (() => {
    const [y, mo, dd] = serviceDay.split('-').map(Number)
    return Date.UTC(y, mo - 1, dd + 1, 2)
  })()
  const closingEarly = Date.now() < serviceNominalEnd

  const today = useMemo(() => {
    const { start, end } = periodWindow(serviceDay, 'soir')
    const inService = t => t >= start && t < end
    const pays = countedOrders(orders).filter(o => o.status !== 'annule').flatMap(o => o.pays).filter(p => inService(p.t))
    const byMethod = PAY_METHODS.map(m => ({
      label: m,
      total: pays.filter(p => p.op === m).reduce((a, p) => a + p.amt, 0)
    }))
    const cashGross = pays.filter(p => p.op === 'Espèces').reduce((a, p) => a + p.amt, 0)
    const total = pays.reduce((a, p) => a + p.amt, 0)
    // Dépenses du service payées en espèces : elles sortent du tiroir.
    // (Chargées aussi pour le gérant — PosProvider, niveau 'm'.)
    const cashExpenses = (expenses || []).filter(e => inService(e.t)).reduce((a, e) => a + e.p, 0)
    return { byMethod, cashGross, cash: cashGross - cashExpenses, cashExpenses, total, mobile: total - cashGross, count: pays.length }
  }, [orders, expenses, serviceDay])

  const countedNum = parseAmount(counted) || 0
  const floatNum = Math.max(0, parseAmount(floatAmt) || 0)
  // Attendu tiroir = fond de caisse + espèces encaissées − dépenses cash.
  // Attendu total (tiroir + mobile vérifié) = fond + recettes − dépenses cash.
  const expectedCash = floatNum + today.cash
  const expectedTotal = floatNum + today.total - today.cashExpenses
  const diff = counted === '' ? null : Math.round((countedNum - expectedTotal) * 100) / 100

  const bilanText = () => {
    const lines = [
      `🧾 Bilan Ridwane Restaurant — service du soir du ${serviceLabel} (16h-2h)`,
      `Recettes du service : ${M(today.total)} (${today.count} paiement(s))`,
      ...today.byMethod.filter(m => m.total > 0).map(m => `• ${m.label} : ${M(m.total)}`),
      today.cashExpenses > 0 ? `Dépenses espèces du service : −${M(today.cashExpenses)}` : '',
      floatNum > 0 ? `Fond de caisse : ${M(floatNum)}` : '',
      `Espèces attendues (tiroir) : ${M(expectedCash)}`,
      `Attendu total (tiroir + mobile) : ${M(expectedTotal)}`,
      counted === '' ? 'Compté : non saisi' : `Compté : ${M(countedNum)}`,
      diff === null ? '' : `Écart : ${diff === 0 ? '0 (équilibré)' : (diff > 0 ? '+' : '') + M(diff)}`,
      note ? `Note : ${note}` : '',
      `Par : ${staff?.full_name || staff?.role || 'équipe'}`
    ].filter(Boolean)
    return lines.join('\n')
  }

  const save = async () => {
    if (busy) return
    if (alreadyClosed) return toast('Clôture déjà enregistrée pour le service du soir du ' + serviceLabel + ' — pas de doublon.', 'error')
    if (counted === '' || !(parseAmount(counted) >= 0)) return toast('Saisissez le montant compté', 'error')
    // Clôture anticipée (avant la fin du service à 2h) : confirmation
    // explicite, car elle est définitive pour ce service — les paiements
    // encaissés après ne pourront plus y entrer (doublon refusé).
    if (Date.now() < serviceNominalEnd && !window.confirm(
      'Le service du soir du ' + serviceLabel + ' n’est pas terminé (fin à 2h).\n\n' +
      'Clôturer maintenant ? Attendu ' + M(expectedTotal) + ', compté ' + M(countedNum) + '.\n' +
      'Les paiements encaissés après cette clôture ne seront pas dedans, et une deuxième clôture pour ce service sera refusée.'
    )) return
    setBusy(true)
    // Relecture du marqueur juste avant l'insertion : un autre appareil a
    // pu clôturer ce service entre l'ouverture de l'écran et maintenant.
    // Si la relecture échoue, on n'insère pas à l'aveugle (risque de
    // doublon) : on demande de réessayer.
    const fresh = await safeQuery(listClosures)
    if (!fresh) {
      setBusy(false)
      return toast('Impossible de vérifier qu’une clôture n’existe pas déjà pour ce service : rien n’a été enregistré, réessayez.', 'error')
    }
    setHistory(fresh)
    if (fresh.some(h => String(h.note || '').includes(closureMarker))) {
      setBusy(false)
      return toast('Clôture déjà enregistrée pour le service du soir du ' + serviceLabel + ' — pas de doublon.', 'error')
    }
    const row = await safeQuery(() =>
      saveClosure({
        expected: expectedTotal,
        counted: countedNum,
        difference: diff,
        by_staff: staff?.full_name || staff?.role || null,
        note: [closureMarker, note.trim(), floatNum > 0 ? 'Fond de caisse ' + M(floatNum) : '', today.cashExpenses > 0 ? 'Dépenses espèces ' + M(today.cashExpenses) : ''].filter(Boolean).join(' · ')
      }, closureMarker)
    )
    setBusy(false)
    if (row) {
      toast('Clôture enregistrée')
      setHistory(h => [row, ...h])
    }
  }

  const sendWhatsApp = () => {
    let digits = phone.replace(/[^0-9]/g, '')
    if (digits.startsWith('00222')) digits = digits.slice(2)
    // Numéro mauritanien local (8 chiffres) : préfixer l'indicatif 222.
    if (digits.length === 8) digits = '222' + digits
    if (digits.length < 11) return toast('Numéro WhatsApp du propriétaire manquant (8 chiffres, ou format international 222…)', 'error')
    try {
      window.localStorage.setItem(OWNER_PHONE_KEY, phone)
    } catch { /* stockage indisponible */ }
    window.open(`https://wa.me/${digits}?text=${encodeURIComponent(bilanText())}`, '_blank', 'noopener')
  }

  return (
    <div className="space-y-4">
      <div className="card p-4">
        <h2 className="serif mb-1 text-xl font-bold">Clôture du service du soir — {serviceLabel} (16h-2h)</h2>
        <p className="mut text-sm">
          Attendu = fond de caisse + paiements du service du soir (16h-2h, retards 2h-7h inclus) − dépenses espèces du service. Après minuit, c&apos;est toujours le service de la veille. Comptez le tiroir et vérifiez les mobiles, saisissez le compté : l’écart se calcule seul.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="card p-4">
          <div className="mut text-sm">Attendu total (service du soir)</div>
          <div className="serif gt mt-1 text-2xl font-bold">{M(expectedTotal)}</div>
          <div className="mut mt-1 text-xs">{today.count} paiement(s) · recettes {M(today.total)}{today.cashExpenses > 0 ? ' · dépenses espèces −' + M(today.cashExpenses) : ''}{floatNum > 0 ? ' · fond ' + M(floatNum) : ''}</div>
        </div>
        <div className="card p-4">
          <div className="mut text-sm">Espèces attendues (tiroir)</div>
          <div className="serif mt-1 text-2xl font-bold">{M(expectedCash)}</div>
          <div className="mut mt-1 text-xs">Mobile : {M(today.mobile)}{today.cashExpenses > 0 ? ' · espèces encaissées ' + M(today.cashGross) + ' − dépenses ' + M(today.cashExpenses) : ''}</div>
        </div>
        <div className="card p-4">
          <div className="mut text-sm">Écart</div>
          <div className="serif mt-1 text-2xl font-bold" style={{ color: diff === null ? undefined : diff === 0 ? '#4cc38a' : '#e5484d' }}>
            {diff === null ? '—' : (diff > 0 ? '+' : '') + M(diff)}
          </div>
          <div className="mut mt-1 text-xs">{diff === 0 ? 'Caisse équilibrée' : diff === null ? 'Saisissez le compté' : 'À justifier en note'}</div>
        </div>
      </div>

      <div className="card p-4">
        <h3 className="serif mb-3 font-bold">Détail par moyen (service du soir)</h3>
        <div className="space-y-2">
          {today.byMethod.map(m => (
            <div key={m.label} className="row">
              <span className="flex-1 text-sm">{m.label}</span>
              <b>{M(m.total)}</b>
            </div>
          ))}
          {today.cashExpenses > 0 && (
            <div className="row">
              <span className="flex-1 text-sm">Dépenses espèces du service</span>
              <b>−{M(today.cashExpenses)}</b>
            </div>
          )}
          {floatNum > 0 && (
            <div className="row">
              <span className="flex-1 text-sm">Fond de caisse</span>
              <b>{M(floatNum)}</b>
            </div>
          )}
        </div>
      </div>

      <div className="card space-y-2 p-4">
        <label className="mut text-xs">Fond de caisse (MRU) — espèces déjà dans le tiroir au départ</label>
        <input type="text" inputMode="decimal" className="inp" placeholder="Ex. 2000 (vide = 0)" value={floatAmt} onChange={e => setFloatAmt(e.target.value)} />
        <label className="mut text-xs">Montant compté (MRU) — tiroir + mobile vérifié</label>
        <input type="text" inputMode="decimal" className="inp" placeholder="Ex. 12500" value={counted} onChange={e => setCounted(e.target.value)} />
        <label className="mut text-xs">Note (justification d’écart, remarque…)</label>
        <input className="inp" placeholder="Facultatif" maxLength={300} value={note} onChange={e => setNote(e.target.value)} />
        <label className="mut text-xs">Numéro WhatsApp du propriétaire (8 chiffres mauritaniens, ou format international 222…)</label>
        <input className="inp" inputMode="tel" placeholder="Ex. 12345678 ou 22212345678" value={phone} onChange={e => setPhone(e.target.value)} />
        {closingEarly && !alreadyClosed && (
          <p className="text-sm" style={{ color: '#ffb347' }}>
            Service en cours jusqu’à 2h : clôturer maintenant est anticipé, une confirmation explicite sera demandée.
          </p>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <button className="btn gold" onClick={save} disabled={busy || alreadyClosed}>{alreadyClosed ? 'Clôture déjà enregistrée pour ce service' : 'Enregistrer la clôture'}</button>
          <button className="btn" onClick={sendWhatsApp}>Envoyer le bilan sur WhatsApp</button>
          <button
            className="btn"
            onClick={async () => {
              const ok = await testCashDrawer()
              toast(ok ? 'Pont tiroir joignable : le tiroir a dû s’ouvrir' : 'Pont tiroir injoignable sur ce poste — lancez cash-drawer-bridge.ps1 sur le Primax', ok ? 'default' : 'error')
            }}
          >
            Tester le tiroir
          </button>
        </div>
        <pre className="card mt-2 whitespace-pre-wrap p-3 text-xs" style={{ background: 'rgba(255,255,255,.04)' }}>{bilanText()}</pre>
      </div>

      <div className="card p-4">
        <h3 className="serif mb-2 font-bold">Clôtures précédentes</h3>
        <div className="space-y-1 text-sm">
          {history.map(h => (
            <div key={h.id} className="row">
              <span className="flex-1">{dt(h.created_at)}{h.by_staff ? ' · ' + h.by_staff : ''}{h.note ? ' · ' + h.note : ''}</span>
              <span className="mut text-xs">attendu {M(h.expected)} · compté {M(h.counted)} · </span>
              <b style={{ color: Number(h.difference) === 0 ? '#4cc38a' : '#e5484d' }}>{M(h.difference)}</b>
            </div>
          ))}
          {!history.length && <p className="mut text-sm">Aucune clôture enregistrée.</p>}
        </div>
      </div>
    </div>
  )
}
