'use client'

import { useCallback, useEffect, useState } from 'react'
import { getCentralClient, SUPER_ADMIN_EMAIL, DEFAULT_MAX_DEVICES } from '@/lib/license'

const fmtDate = d => {
  if (!d) return 'À vie'
  try {
    return new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' })
  } catch {
    return String(d)
  }
}

function genKey() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const pick = n => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join('')
  return `DG-${pick(4)}-${pick(4)}-${pick(4)}`
}

/**
 * Super-Admin des licences (v2) — page client.
 * Connexion UNIQUEMENT avec l'email Super-Admin via Auth Supabase central
 * (signInWithPassword ; le mot de passe est créé dans Supabase Auth, jamais
 * en dur ici). Liste les licences, en crée (ESSAI_7J / A_VIE), modifie
 * max_appareils, active/suspend en 1 clic, libère les appareils.
 */
export default function SuperAdminPage() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [user, setUser] = useState(null)
  const [denied, setDenied] = useState(false)
  const [licences, setLicences] = useState([])
  const [devices, setDevices] = useState({})
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [form, setForm] = useState({ nom: '', type: 'ESSAI_7J', max: DEFAULT_MAX_DEVICES })
  const [editMax, setEditMax] = useState({})

  const sb = getCentralClient()

  const loadAll = useCallback(async () => {
    const [{ data, error: err }, { data: devs }] = await Promise.all([
      sb.from('licences').select('*').order('created_at', { ascending: false }),
      sb.from('appareils_licence').select('*').order('last_seen', { ascending: false })
    ])
    if (err) {
      setError(err.message)
      return
    }
    setError(null)
    setLicences(data || [])
    const byKey = {}
    ;(devs || []).forEach(d => {
      ;(byKey[d.cle_licence] = byKey[d.cle_licence] || []).push(d)
    })
    setDevices(byKey)
  }, [sb])

  useEffect(() => {
    let stop = false
    ;(async () => {
      const {
        data: { user: u }
      } = await sb.auth.getUser()
      if (stop) return
      if (u) {
        if ((u.email || '').toLowerCase() === SUPER_ADMIN_EMAIL) {
          setUser(u)
          await loadAll()
        } else {
          setDenied(true)
        }
      }
      setLoading(false)
    })()
    return () => {
      stop = true
    }
  }, [sb, loadAll])

  const login = async e => {
    e.preventDefault()
    setError(null)
    setDenied(false)
    if (email.trim().toLowerCase() !== SUPER_ADMIN_EMAIL) {
      setDenied(true)
      return
    }
    setBusy(true)
    const { data, error: err } = await sb.auth.signInWithPassword({ email: email.trim(), password })
    setBusy(false)
    if (err) {
      setError(err.message)
      return
    }
    if ((data.user?.email || '').toLowerCase() !== SUPER_ADMIN_EMAIL) {
      await sb.auth.signOut()
      setDenied(true)
      return
    }
    setUser(data.user)
    await loadAll()
  }

  const logout = async () => {
    await sb.auth.signOut()
    setUser(null)
    setLicences([])
    setDevices({})
  }

  const createLicence = async e => {
    e.preventDefault()
    setBusy(true)
    const key = genKey()
    const { error: err } = await sb.from('licences').insert({
      cle_licence: key,
      nom_restaurant: form.nom.trim() || 'Restaurant',
      type_licence: form.type,
      date_expiration: form.type === 'ESSAI_7J' ? new Date(Date.now() + 7 * 864e5).toISOString() : null,
      max_appareils: Number(form.max) || DEFAULT_MAX_DEVICES
    })
    setBusy(false)
    if (err) return setError(err.message)
    setForm({ nom: '', type: 'ESSAI_7J', max: DEFAULT_MAX_DEVICES })
    await loadAll()
  }

  const toggleLicence = async lic => {
    setBusy(true)
    const { error: err } = await sb.from('licences').update({ statut_actif: !lic.statut_actif }).eq('cle_licence', lic.cle_licence)
    setBusy(false)
    if (err) return setError(err.message)
    await loadAll()
  }

  const saveMax = async lic => {
    const v = Number(editMax[lic.cle_licence])
    if (!v || v < 1 || v > 50) return setError('max_appareils doit être entre 1 et 50')
    setBusy(true)
    const { error: err } = await sb.from('licences').update({ max_appareils: v }).eq('cle_licence', lic.cle_licence)
    setBusy(false)
    if (err) return setError(err.message)
    setEditMax(m => ({ ...m, [lic.cle_licence]: undefined }))
    await loadAll()
  }

  const releaseDevice = async (cle, deviceId) => {
    if (!confirm('Libérer cet appareil du quota ?')) return
    const { error: err } = await sb.rpc('release_device', { p_key: cle, p_device_id: deviceId })
    if (err) return setError(err.message)
    await loadAll()
  }

  if (loading) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center p-5">
        <div className="card p-6">
          <p className="mut text-sm">Chargement…</p>
        </div>
      </main>
    )
  }

  if (!user) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 p-5">
        <div className="card p-6">
          <h1 className="serif text-xl font-bold">Super-Admin — Licences</h1>
          <p className="mut mt-1 text-sm">Connexion réservée à l’administrateur des licences.</p>
          <form className="mt-4 space-y-3" onSubmit={login}>
            <input className="inp w-full" type="email" placeholder="Email Super-Admin" value={email} onChange={e => setEmail(e.target.value)} required />
            <input className="inp w-full" type="password" placeholder="Mot de passe (créé dans Supabase Auth)" value={password} onChange={e => setPassword(e.target.value)} required />
            <button className="btn gold w-full" disabled={busy}>
              {busy ? 'Connexion…' : 'Se connecter'}
            </button>
          </form>
          {denied && <p className="mt-3 text-sm" style={{ color: '#ff8080' }}>Accès refusé : cet email n’est pas l’administrateur des licences.</p>}
          {error && <p className="mt-3 text-sm" style={{ color: '#ff8080' }}>{error}</p>}
        </div>
      </main>
    )
  }

  return (
    <main className="mx-auto max-w-3xl p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h1 className="serif text-2xl font-bold">Licences ({licences.length})</h1>
        <div className="flex items-center gap-2">
          <span className="mut text-sm">{user.email}</span>
          <button className="btn sm" onClick={logout}>
            Déconnexion
          </button>
        </div>
      </div>

      {error && (
        <p className="card mb-4 p-3 text-sm" style={{ color: '#ff8080' }}>
          {error}
        </p>
      )}

      <form className="card mb-4 grid gap-2 p-4 sm:grid-cols-4" onSubmit={createLicence}>
        <input className="inp sm:col-span-2" placeholder="Nom du restaurant" value={form.nom} maxLength={60} onChange={e => setForm(f => ({ ...f, nom: e.target.value }))} />
        <select className="inp" value={form.type} onChange={e => setForm(f => ({ ...f, type: e.target.value }))}>
          <option value="ESSAI_7J">Essai 7 jours</option>
          <option value="A_VIE">À vie</option>
        </select>
        <input
          className="inp"
          type="number" inputMode="decimal"
          min="1"
          max="50"
          title="Appareils max"
          placeholder="Appareils max"
          value={form.max}
          onChange={e => setForm(f => ({ ...f, max: e.target.value }))}
        />
        <button className="btn gold sm:col-span-4" disabled={busy}>
          {busy ? 'Création…' : 'Créer une licence'}
        </button>
      </form>

      <div className="space-y-3">
        {licences.map(lic => (
          <div key={lic.cle_licence} className="card p-4" style={!lic.statut_actif ? { opacity: 0.6 } : undefined}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-bold">{lic.nom_restaurant}</div>
                <code className="gt text-sm">{lic.cle_licence}</code>
                <div className="mut text-xs">
                  {lic.type_licence === 'A_VIE' ? 'À vie' : 'Essai 7 jours'} · expire : {fmtDate(lic.date_expiration)} · créée le{' '}
                  {fmtDate(lic.created_at)}
                </div>
              </div>
              <button className={'btn sm ' + (lic.statut_actif ? 'red' : 'gold')} onClick={() => toggleLicence(lic)} disabled={busy}>
                {lic.statut_actif ? 'Suspendre' : 'Réactiver'}
              </button>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              <span>
                Appareils : {lic.appareils_actifs} / {lic.max_appareils}
              </span>
              <input
                className="inp w-24"
                type="number" inputMode="decimal"
                min="1"
                max="50"
                title="Modifier max_appareils"
                value={editMax[lic.cle_licence] ?? lic.max_appareils}
                onChange={e => setEditMax(m => ({ ...m, [lic.cle_licence]: e.target.value }))}
              />
              <button
                className="btn sm"
                disabled={busy || Number(editMax[lic.cle_licence] ?? lic.max_appareils) === lic.max_appareils}
                onClick={() => saveMax(lic)}
              >
                Modifier le quota
              </button>
            </div>
            {(devices[lic.cle_licence] || []).length > 0 && (
              <ul className="mt-2 space-y-1 text-xs">
                {(devices[lic.cle_licence] || []).map(d => (
                  <li key={d.id} className="flex flex-wrap items-center justify-between gap-2">
                    <span className="mut">
                      {d.device_id.slice(0, 13)}… · vu le {fmtDate(d.last_seen)}
                      {d.device_label ? ' · ' + d.device_label.slice(0, 60) : ''}
                    </span>
                    <button className="btn sm" onClick={() => releaseDevice(lic.cle_licence, d.device_id)}>
                      Libérer
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
        {!licences.length && <p className="mut text-sm">Aucune licence pour l’instant : créez la première ci-dessus.</p>}
      </div>
    </main>
  )
}
