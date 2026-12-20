'use client'

import { useEffect, useMemo, useState } from 'react'
import { M, PAY_METHODS, dt } from '@/lib/config'
import { testCashDrawer } from '@/lib/drawer'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { listClosures, safeQuery, saveClosure } from '@/lib/api/pilier78'

const OWNER_PHONE_KEY = 'dugout-owner-phone'
// Jour UTC = jour de Nouakchott (GMT), jamais le jour local de l'appareil.
const utcDayKey = t => new Date(t).toISOString().slice(0, 10)
const parseAmount = v => Number(String(v ?? '').replace(/[\s\u00a0\u202f]/g, '').replace(',', '.'))

/**
 * Clôture journalière (Pilier 7).
 * Attendu = somme des paiements du jour (toutes méthodes). Le gérant saisit le
 * compté (tiroir + mobile vérifié), l'écart se calcule seul, puis le bilan
 * peut être envoyé au propriétaire sur WhatsApp (lien wa.me, numéro
 * configurable : prop ownerPhone, sinon champ saisi ici, mémorisé en
 * localStorage). Nécessite supabase/13_pilier78.sql pour l'historique.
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

  const today = useMemo(() => {
    const key = utcDayKey(Date.now())
    const pays = orders.filter(o => o.status !== 'annule').flatMap(o => o.pays).filter(p => utcDayKey(p.t) === key)
    const byMethod = PAY_METHODS.map(m => ({
      label: m,
      total: pays.filter(p => p.op === m).reduce((a, p) => a + p.amt, 0)
    }))
    const cashGross = pays.filter(p => p.op === 'Espèces').reduce((a, p) => a + p.amt, 0)
    const total = pays.reduce((a, p) => a + p.amt, 0)
    // Dépenses du jour payées en espèces : elles sortent du tiroir.
    const cashExpenses = (expenses || []).filter(e => utcDayKey(e.t) === key).reduce((a, e) => a + e.p, 0)
    return { byMethod, cashGross, cash: cashGross - cashExpenses, cashExpenses, total, mobile: total - cashGross, count: pays.length }
  }, [orders, expenses])

  const countedNum = parseAmount(counted) || 0
  const floatNum = Math.max(0, parseAmount(floatAmt) || 0)
  // Attendu tiroir = fond de caisse + espèces encaissées − dépenses cash.
  // Attendu total (tiroir + mobile vérifié) = fond + recettes − dépenses cash.
  const expectedCash = floatNum + today.cash
  const expectedTotal = floatNum + today.total - today.cashExpenses
  const diff = counted === '' ? null : Math.round((countedNum - expectedTotal) * 100) / 100

  const bilanText = () => {
    const d = new Date().toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })
    const lines = [
      `🧾 Bilan Ridwane Restaurant — ${d}`,
      `Recettes du jour : ${M(today.total)} (${today.count} paiement(s))`,
      ...today.byMethod.filter(m => m.total > 0).map(m => `• ${m.label} : ${M(m.total)}`),
      today.cashExpenses > 0 ? `Dépenses espèces du jour : −${M(today.cashExpenses)}` : '',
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
    if (counted === '' || !(parseAmount(counted) >= 0)) return toast('Saisissez le montant compté', 'error')
    setBusy(true)
    const row = await safeQuery(() =>
      saveClosure({
        expected: expectedTotal,
        counted: countedNum,
        difference: diff,
        by_staff: staff?.full_name || staff?.role || null,
        note: [note.trim(), floatNum > 0 ? 'Fond de caisse ' + M(floatNum) : '', today.cashExpenses > 0 ? 'Dépenses espèces ' + M(today.cashExpenses) : ''].filter(Boolean).join(' · ') || null
      })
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
        <h2 className="serif mb-1 text-xl font-bold">Clôture du jour</h2>
        <p className="mut text-sm">
          Attendu = fond de caisse + paiements du jour − dépenses payées en espèces. Comptez le tiroir et vérifiez les mobiles, saisissez le compté : l’écart se calcule seul.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="card p-4">
          <div className="mut text-sm">Attendu total (jour)</div>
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
        <h3 className="serif mb-3 font-bold">Détail par moyen (jour)</h3>
        <div className="space-y-2">
          {today.byMethod.map(m => (
            <div key={m.label} className="row">
              <span className="flex-1 text-sm">{m.label}</span>
              <b>{M(m.total)}</b>
            </div>
          ))}
          {today.cashExpenses > 0 && (
            <div className="row">
              <span className="flex-1 text-sm">Dépenses espèces du jour</span>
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
        <div className="flex flex-wrap gap-2 pt-1">
          <button className="btn gold" onClick={save} disabled={busy}>Enregistrer la clôture</button>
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
