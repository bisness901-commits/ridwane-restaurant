'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { createClient } from '@supabase/supabase-js'
import { BRAND } from '@/lib/config'
import { validateLicense } from '@/lib/license'
import { getTenantClient, getTenantConfig, saveTenantConfig } from '@/lib/tenant-config'
import { toast } from '@/lib/toast'

const SQL_URL = '/sql/13_install_complet.sql'

const fmtDate = d => {
  if (!d) return '—'
  try {
    return new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' })
  } catch {
    return String(d)
  }
}

/**
 * Assistant d'installation BYOD (v2) — 3 étapes.
 *   1. Clé licence (vérifiée auprès du Supabase central).
 *   2. Projet Supabase du restaurant (URL + clé anon) + nom du restaurant.
 *   3. Test de connexion, création du bucket « menu », copie du SQL complet
 *      (13_install_complet.sql) à exécuter dans le SQL Editor, vérification
 *      des tables, puis accès au menu.
 *
 * La clé service_role est OPTIONNELLE, gardée uniquement en mémoire pendant
 * cette page (jamais sauvegardée) : elle sert juste à créer le bucket
 * « menu » via l'API Storage. Sans elle, le bucket est créé par le SQL.
 */
export default function SetupWizard() {
  const router = useRouter()
  const saved = typeof window !== 'undefined' ? getTenantConfig() : { url: '', anonKey: '', licenceKey: '', restaurantName: '' }

  const [step, setStep] = useState(1)
  const [licenceKey, setLicenceKey] = useState(saved.licenceKey || '')
  const [licence, setLicence] = useState(null)
  const [licenceBusy, setLicenceBusy] = useState(false)
  const [restaurantName, setRestaurantName] = useState(saved.restaurantName || BRAND.n)
  const [supabaseUrl, setSupabaseUrl] = useState(saved.url || '')
  const [anonKey, setAnonKey] = useState(saved.anonKey || '')
  const [serviceRole, setServiceRole] = useState('') // mémoire uniquement, JAMAIS sauvegardé
  const [busy, setBusy] = useState(false)
  const [checks, setChecks] = useState(null)
  const [bucketMsg, setBucketMsg] = useState('')
  const [sqlText, setSqlText] = useState('')
  const [sqlCopied, setSqlCopied] = useState(false)

  const checkLicence = async () => {
    const key = licenceKey.trim()
    if (!key) return toast('Saisissez votre clé licence', 'error')
    setLicenceBusy(true)
    const res = await validateLicense(key)
    setLicenceBusy(false)
    setLicence(res)
    if (res.valid) {
      saveTenantConfig({ licenceKey: key })
      toast('Licence valide' + (res.type ? ' — ' + res.type : ''))
    } else if (res.reason === 'offline') {
      toast('Central injoignable : vérifiez votre connexion, puis réessayez', 'error')
    } else {
      const msg = { not_found: 'Clé inconnue', suspended: 'Licence suspendue', expired: 'Essai expiré', quota: 'Quota d’appareils atteint', no_key: 'Clé manquante' }[res.reason] || 'Licence invalide'
      toast(msg, 'error')
    }
  }

  const saveStep2 = () => {
    if (!/^https?:\/\/\S+\.supabase\.co\/?$/i.test(supabaseUrl.trim()) && !/^https?:\/\/\S+$/i.test(supabaseUrl.trim())) {
      return toast('URL Supabase invalide (ex. https://xxxxx.supabase.co)', 'error')
    }
    if (anonKey.trim().length < 20) return toast('Clé anon invalide (trop courte)', 'error')
    saveTenantConfig({ url: supabaseUrl, anonKey, licenceKey: licenceKey.trim(), restaurantName: restaurantName.trim() || BRAND.n })
    toast('Configuration du restaurant enregistrée')
    setStep(3)
  }

  const testConnection = async () => {
    setBusy(true)
    setChecks(null)
    const sb = getTenantClient()
    if (!sb) {
      setBusy(false)
      return toast('Configuration tenant manquante : retournez à l’étape 2', 'error')
    }
    const results = {}
    const check = async (name, fn) => {
      const { data, error } = await fn()
      results[name] = error ? { ok: false, msg: error.message } : { ok: true, count: Array.isArray(data) ? data.length : '—' }
    }
    const [, , , bucketRes] = await Promise.all([
      check('categories', () => sb.from('categories').select('slug').limit(10)),
      check('menu_items', () => sb.from('menu_items').select('id').limit(1)),
      check('tables', () => sb.from('v_tables_public').select('code').limit(30)),
      sb.storage.getBucket('menu')
    ])
    const { error: bucketError } = bucketRes
    results.bucket = bucketError ? { ok: false, msg: bucketError.message } : { ok: true, count: '—' }
    setChecks(results)
    setBusy(false)
    const failed = Object.values(results).filter(r => !r.ok)
    if (!failed.length) toast('Connexion OK : votre base répond')
    else toast('Certaines vérifications ont échoué (voir ci-dessous)', 'error')
  }

  const initBucket = async () => {
    setBusy(true)
    setBucketMsg('')
    const cfg = getTenantConfig()
    try {
      let sb = getTenantClient()
      if (serviceRole.trim()) {
        // Client service_role en mémoire uniquement : jamais sauvegardé.
        sb = createClient(cfg.url, serviceRole.trim(), {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
        })
      }
      const { error } = await sb.storage.createBucket('menu', {
        public: true,
        fileSizeLimit: 2097152,
        allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp']
      })
      if (error) {
        if (/already exists|duplicate|exists/i.test(error.message)) {
          setBucketMsg('Bucket « menu » déjà existant : OK.')
        } else if (!serviceRole.trim()) {
          setBucketMsg('Création refusée avec la clé anon (normal) : le SQL de l’étape ci-dessous crée le bucket. Collez-le dans le SQL Editor, puis relancez la vérification.')
        } else {
          setBucketMsg('Erreur bucket : ' + error.message)
        }
      } else {
        setBucketMsg('Bucket « menu » créé.')
      }
    } catch (e) {
      setBucketMsg('Erreur bucket : ' + (e?.message || 'inconnue'))
    }
    setBusy(false)
  }

  const loadSql = async () => {
    if (sqlText) return sqlText
    const r = await fetch(SQL_URL)
    if (!r.ok) throw new Error('SQL introuvable (' + r.status + ')')
    const text = await r.text()
    setSqlText(text)
    return text
  }

  const copySql = async () => {
    try {
      const text = await loadSql()
      await navigator.clipboard.writeText(text)
      setSqlCopied(true)
      toast('SQL complet copié : collez-le dans Supabase > SQL Editor > Run')
    } catch (e) {
      toast('Copie impossible : ' + (e?.message || 'ouvrez le SQL ci-dessous'), 'error')
    }
  }

  const downloadSql = async () => {
    const text = await loadSql()
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    const a = document.createElement('a')
    a.href = url
    a.download = '13_install_complet.sql'
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-4 p-5">
      <div className="card p-6">
        <div className="serif gt text-2xl font-bold">{BRAND.n}</div>
        <h1 className="serif mt-1 text-xl font-bold">Installation de votre restaurant</h1>
        <p className="mut mt-1 text-sm">
          Votre base Supabase vous appartient (BYOD) : aucune donnée de votre restaurant n’est hébergée ailleurs.
        </p>

        <ol className="mt-4 flex gap-2 text-xs">
          {['1 · Licence', '2 · Votre Supabase', '3 · Initialiser'].map((label, i) => (
            <li
              key={label}
              className={'flex-1 rounded-lg px-2 py-2 text-center ' + (step === i + 1 ? 'gt font-bold' : 'mut')}
              style={step === i + 1 ? { background: 'rgba(255,228,51,.15)' } : { background: 'rgba(255,255,255,.05)' }}
            >
              {label}
            </li>
          ))}
        </ol>

        {step === 1 && (
          <div className="mt-5 space-y-3">
            <p className="text-sm">Saisissez la clé licence fournie pour votre restaurant (ex. DG-XXXX-XXXX-XXXX).</p>
            <input className="inp w-full" placeholder="DG-XXXX-XXXX-XXXX" value={licenceKey} maxLength={64} onChange={e => setLicenceKey(e.target.value.toUpperCase())} />
            <button className="btn gold w-full" onClick={checkLicence} disabled={licenceBusy}>
              {licenceBusy ? 'Vérification…' : 'Vérifier ma licence'}
            </button>
            {licence && (
              <div className="rounded-xl p-3 text-sm" style={{ background: licence.valid ? 'rgba(0,200,100,.12)' : 'rgba(255,60,60,.12)' }}>
                {licence.valid ? (
                  <>
                    <b>Licence valide</b> — {licence.type === 'A_VIE' ? 'À vie' : 'Essai 7 jours'}
                    {licence.expiresAt ? ' · expire le ' + fmtDate(licence.expiresAt) : ''}
                    <br />
                    Appareils : {licence.devices ?? 0} / {licence.maxDevices ?? 3} (cet appareil est enregistré)
                  </>
                ) : licence.reason === 'offline' ? (
                  <>
                    <b>Central injoignable.</b> Vérifiez votre connexion puis réessayez. Vous pourrez
                    continuer l’installation, la licence sera vérifiée à la première connexion.
                  </>
                ) : (
                  <b>Licence invalide : {{ not_found: 'clé inconnue', suspended: 'licence suspendue', expired: 'essai expiré', quota: 'quota d’appareils atteint' }[licence.reason] || licence.reason}.</b>
                )}
              </div>
            )}
            <button className="btn w-full" disabled={!licence?.valid && licence?.reason !== 'offline'} onClick={() => setStep(2)}>
              Continuer →
            </button>
            <p className="mut text-xs">Pas encore de clé ? Contactez Eod pour recevoir votre licence d’essai (7 jours) ou à vie.</p>
          </div>
        )}

        {step === 2 && (
          <div className="mt-5 space-y-3">
            <label className="block text-sm">
              Nom du restaurant
              <input className="inp mt-1 w-full" value={restaurantName} maxLength={60} onChange={e => setRestaurantName(e.target.value)} />
            </label>
            <p className="mut text-xs">
              Créez un projet gratuit sur <b className="gt">supabase.com</b> (Free), puis copiez ses
              identifiants : Project Settings → API.
            </p>
            <label className="block text-sm">
              URL du projet Supabase
              <input className="inp mt-1 w-full" placeholder="https://xxxxx.supabase.co" value={supabaseUrl} onChange={e => setSupabaseUrl(e.target.value.trim())} />
            </label>
            <label className="block text-sm">
              Clé anon (publique)
              <input className="inp mt-1 w-full" placeholder="sb_publishable_…" value={anonKey} onChange={e => setAnonKey(e.target.value.trim())} />
            </label>
            <label className="block text-sm">
              Clé service_role — OPTIONNELLE
              <input
                type="password"
                className="inp mt-1 w-full"
                placeholder="Laisser vide si vous ne l’avez pas"
                value={serviceRole}
                autoComplete="off"
                onChange={e => setServiceRole(e.target.value.trim())}
              />
            </label>
            <p className="rounded-xl p-3 text-xs" style={{ background: 'rgba(255,180,0,.12)' }}>
              La clé service_role contourne toute la sécurité : elle n’est <b>jamais enregistrée</b> (ni
              localStorage, ni fichier). Elle sert uniquement, sur cette page, à créer le bucket
              « menu ». Sans elle, le bucket sera créé par le SQL de l’étape 3. Ne la collez jamais
              dans un .env commité ni dans un champ NEXT_PUBLIC_.
            </p>
            <div className="flex gap-2">
              <button className="btn flex-1" onClick={() => setStep(1)}>
                ← Retour
              </button>
              <button className="btn gold flex-[2]" onClick={saveStep2}>
                Enregistrer et continuer →
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="mt-5 space-y-3">
            <p className="text-sm">
              Base : <b className="gt">{getTenantConfig().url || '—'}</b>
            </p>
            <button className="btn w-full" onClick={testConnection} disabled={busy}>
              {busy ? 'Test…' : '1 · Tester la connexion'}
            </button>
            {checks && (
              <ul className="space-y-1 text-sm">
                {[
                  ['Rubriques (categories)', checks.categories],
                  ['Produits (menu_items)', checks.menu_items],
                  ['Tables publiques (v_tables_public)', checks.tables],
                  ['Bucket « menu »', checks.bucket]
                ].map(([label, r]) => (
                  <li key={label} className="flex justify-between gap-2">
                    <span>{label}</span>
                    <span className={r.ok ? 'gt' : ''}>{r.ok ? '✓ OK' + (typeof r.count === 'number' ? ` (${r.count})` : '') : '✗ ' + (r.msg || 'erreur')}</span>
                  </li>
                ))}
                <li className="mut text-xs">Si « Rubriques » échoue : le SQL n’a pas encore été exécuté (voir étape 2 ci-dessous).</li>
              </ul>
            )}

            <button className="btn w-full" onClick={initBucket} disabled={busy}>
              2 · Initialiser ma base (créer le bucket « menu »)
            </button>
            {bucketMsg && <p className="text-sm">{bucketMsg}</p>}

            <div className="rounded-xl p-3 text-sm" style={{ background: 'rgba(255,255,255,.05)' }}>
              <b>3 · Exécuter le SQL complet dans Supabase</b>
              <p className="mut mt-1 text-xs">
                Copiez le fichier <code className="gt">13_install_complet.sql</code> puis collez-le dans
                Supabase → SQL Editor → New query → Run. Il crée les tables, la sécurité (RLS), les
                fonctions, le bucket et les 21 tables (catalogue vierge : aucun plat).
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button className="btn gold" onClick={copySql}>
                  {sqlCopied ? '✓ SQL copié' : 'Copier le SQL complet'}
                </button>
                <button className="btn" onClick={downloadSql}>
                  Télécharger le .sql
                </button>
              </div>
              {sqlText && (
                <details className="mt-2">
                  <summary className="mut cursor-pointer text-xs">Voir le SQL (premières lignes)</summary>
                  <pre className="mt-2 max-h-48 overflow-auto rounded-lg p-2 text-[10px] leading-tight" style={{ background: 'rgba(20,5,9,.6)' }}>
                    {sqlText.slice(0, 3000)}
                  </pre>
                </details>
              )}
            </div>

            <div className="flex gap-2">
              <button className="btn flex-1" onClick={() => setStep(2)}>
                ← Retour
              </button>
              <button
                className="btn gold flex-[2]"
                onClick={async () => {
                  await testConnection()
                  router.replace('/')
                }}
              >
                Terminer → voir le menu
              </button>
            </div>
            <p className="mut text-center text-xs">
              Démo : pour retrouver les 17 plats Dugout, exécutez ensuite{' '}
              <code className="gt">supabase/seed_demo_optionnel.sql</code> dans le SQL Editor.
            </p>
          </div>
        )}
      </div>
      <Link className="mut text-center text-xs underline" href="/">
        ← Retour au menu sans installer
      </Link>
    </main>
  )
}
