'use client'

/**
 * Pilier 3 — Scan IA du menu (photo -> plats importables).
 *
 * Usage (coordinateur) : rendre <MenuScan /> dans MenuTab, par exemple
 * au-dessus du formulaire d'ajout de plat. Voir le snippet d'intégration
 * dans le rapport de livraison.
 *
 * Props :
 *   - geminiKey   : clé collée dans les réglages (prioritaire sur la clé
 *                   mémorisée dans ce navigateur et sur GEMINI_API_KEY serveur).
 *   - onImport    : (items) => Promise|void — appelé par "Importer tout en 1 clic".
 *                   C'est LE branchement à fournir : le coordinateur y boucle
 *                   sur saveDish/saveCategory du PosProvider. Si absent, le
 *                   composant utilise `saveDish` directement quand il est passé.
 *   - saveDish    : fonction existante du PosProvider (dish, id) — repli si pas de onImport.
 *   - onImportCategory : (category) => Promise|void — création d'une rubrique
 *                   manquante (sinon les rubriques inconnues sont signalées).
 *   - existingCategories : [{slug,label}] connus (pour détecter les nouvelles rubriques).
 *
 * La clé Gemini n'est jamais envoyée ailleurs qu'à /api/scan-menu (même origine),
 * jamais affichée en clair après saisie, jamais stockée en base. Saisie ici =
 * mémorisée dans localStorage de CE navigateur (admin/gérant uniquement).
 *
 * PDF : sans librairie pdf.js dans le projet, le navigateur ne peut pas
 * rasteriser un PDF en image. Le composant le dit clairement et propose
 * d'exporter la 1re page en JPG/PNG (capture d'écran ou « Exporter en image »).
 * Si pdf.js est un jour chargé globalement (window.pdfjsLib), on l'utilise.
 */

import { useMemo, useRef, useState } from 'react'
import { toast } from '@/lib/toast'

const KEY_STORAGE = 'dugout_gemini_key'
const MAX_SIDE = 1600 // la photo est réduite avant envoi (rapide + moins cher)

/** Réduit une image (File) en data URL JPEG, côté client. */
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      try {
        const s = Math.min(1, MAX_SIDE / Math.max(img.width, img.height))
        const c = document.createElement('canvas')
        c.width = Math.max(1, Math.round(img.width * s))
        c.height = Math.max(1, Math.round(img.height * s))
        const ctx = c.getContext('2d')
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, c.width, c.height)
        ctx.drawImage(img, 0, 0, c.width, c.height)
        URL.revokeObjectURL(url)
        resolve(c.toDataURL('image/jpeg', 0.82))
      } catch (e) {
        URL.revokeObjectURL(url)
        reject(e)
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Image illisible (JPG, PNG ou WebP)'))
    }
    img.src = url
  })
}

/**
 * Importe des plats scannés avec les helpers existants du POS.
 * Exportée pour que le coordinateur puisse la brancher sans passer par le
 * bouton du composant (ex. import programmé, tests).
 *   helpers = { saveDish?, onImport?, onImportCategory?, existingCategories? }
 * Retourne { imported, skipped, newCategories }.
 */
const normName = v => String(v || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ')

export async function importScannedItems(items, helpers = {}) {
  // Prix strictement positif, nom et rubrique obligatoires : le reste est
  // ignoré (compté dans skipped), jamais importé à 0 MRU ou sans rubrique.
  const raw = items || []
  const seen = new Set((helpers.existingItems || []).map(i => normName(i.name) + '::' + (i.cat || i.category_slug || '')))
  const list = []
  let skipped = 0
  for (const i of raw) {
    const name = String(i?.name || '').trim()
    const slug = String(i?.category_slug || '').trim()
    if (!name || !slug || !(Number(i?.price) > 0)) { skipped++; continue }
    // Doublons ignorés : même plat déjà au menu (même rubrique) ou répété
    // dans le scan (accents/casse indifférents).
    const key = normName(name) + '::' + slug
    if (seen.has(key)) { skipped++; continue }
    seen.add(key)
    list.push({ ...i, name, category_slug: slug, price: Number(i.price) })
  }
  if (!list.length) return { imported: 0, skipped, newCategories: [] }

  if (typeof helpers.onImport === 'function') {
    const out = await helpers.onImport(list, helpers.categories || [])
    if (out && typeof out === 'object') {
      return { imported: out.imported || 0, skipped: skipped + (out.skipped || 0), newCategories: out.newCategories || [] }
    }
    return { imported: list.length, skipped, newCategories: [] }
  }

  const known = new Set((helpers.existingCategories || []).map(c => c.slug))
  const labelOf = Object.fromEntries((helpers.categories || []).map(c => [c.slug, c.label]))
  const newCategories = [...new Set(list.map(i => i.category_slug).filter(slug => slug && !known.has(slug)))]
  const createdCategories = []
  for (const slug of newCategories) {
    if (typeof helpers.onImportCategory === 'function') {
      await helpers.onImportCategory({ slug, label: labelOf[slug] || slug.replace(/-/g, ' ') })
      known.add(slug)
      createdCategories.push(slug)
    }
  }
  // Sans création de rubrique possible, un plat vers une rubrique inconnue
  // violerait la clé étrangère menu_items -> categories : on l'ignore
  // proprement au lieu de faire échouer l'import (signalé dans le compteur).
  const importable = list.filter(i => known.has(i.category_slug))
  skipped += list.length - importable.length

  let imported = 0
  for (const it of importable) {
    try {
      if (typeof helpers.saveDish === 'function') {
        const ok = await helpers.saveDish(
          { name: it.name, desc: it.description || '', cat: it.category_slug, price: Number(it.price), img: '' },
          null
        )
        if (ok) imported++
        else skipped++
      } else {
        skipped++
      }
    } catch {
      skipped++
    }
  }
  return { imported, skipped, newCategories: createdCategories }
}

export default function MenuScan({ geminiKey: geminiKeyProp = '', onImport, saveDish, onImportCategory, existingCategories = [], existingItems = [] }) {
  const fileRef = useRef(null)
  const [storedKey, setStoredKey] = useState(() => {
    try {
      return localStorage.getItem(KEY_STORAGE) || ''
    } catch {
      return ''
    }
  })
  const [keyInput, setKeyInput] = useState('')
  const [preview, setPreview] = useState('')
  const [dataUrl, setDataUrl] = useState('')
  const [scanning, setScanning] = useState(false)
  const [importing, setImporting] = useState(false)
  const [result, setResult] = useState(null) // { categories, items }
  const [error, setError] = useState('')
  const [pdfNote, setPdfNote] = useState(false)

  const effectiveKey = (geminiKeyProp || '').trim() || keyInput.trim() || storedKey
  const hasKey = Boolean(effectiveKey)

  const knownSlugs = useMemo(() => new Set(existingCategories.map(c => c.slug)), [existingCategories])
  const newCategories = useMemo(
    () =>
      result ? [...new Set(result.items.map(i => i.category_slug).filter(s => s && !knownSlugs.has(s)))] : [],
    [result, knownSlugs]
  )
  const zeroPrice = useMemo(() => (result ? result.items.filter(i => !(Number(i.price) > 0)).length : 0), [result])
  // Rubriques proposées par plat : celles du menu actuel + celles scannées,
  // pour pouvoir ranger un plat scanné dans une rubrique existante.
  const categoryOptions = useMemo(() => {
    const map = new Map()
    ;(existingCategories || []).forEach(c => { if (c.slug) map.set(c.slug, c.label || c.slug) })
    ;(result?.categories || []).forEach(c => { if (c.slug && !map.has(c.slug)) map.set(c.slug, c.label || c.slug) })
    return [...map.entries()].map(([slug, label]) => ({ slug, label }))
  }, [existingCategories, result])

  const saveKey = () => {
    const k = keyInput.trim()
    if (!k) return
    try {
      localStorage.setItem(KEY_STORAGE, k)
    } catch {}
    setStoredKey(k)
    setKeyInput('')
    toast('Clé Gemini mémorisée sur ce navigateur')
  }

  const onFile = async file => {
    if (!file) return
    setError('')
    setPdfNote(false)
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      // Pas de pdf.js dans le projet : impossible de rasteriser ici.
      // Si un jour window.pdfjsLib existe (chargé par ailleurs), on tente la 1re page.
      const pdfjs = typeof window !== 'undefined' ? window.pdfjsLib : null
      if (pdfjs?.getDocument) {
        try {
          const buf = await file.arrayBuffer()
          const pdf = await pdfjs.getDocument({ data: buf }).promise
          const page = await pdf.getPage(1)
          const viewport = page.getViewport({ scale: 2 })
          const canvas = document.createElement('canvas')
          canvas.width = viewport.width
          canvas.height = viewport.height
          await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
          const url = canvas.toDataURL('image/jpeg', 0.85)
          setPreview(url)
          setDataUrl(url)
          setResult(null)
          toast('1re page du PDF convertie en image')
          return
        } catch {
          /* on retombe sur le message explicatif ci-dessous */
        }
      }
      setPdfNote(true)
      setPreview('')
      setDataUrl('')
      return
    }
    if (!file.type.startsWith('image/')) {
      setError('Fichier non pris en charge : envoyez une photo JPG/PNG/WebP du menu (ou exportez la 1re page du PDF en image).')
      return
    }
    if (file.size > 15e6) {
      setError('Image trop lourde (15 Mo max).')
      return
    }
    try {
      const url = await fileToDataUrl(file)
      setPreview(url)
      setDataUrl(url)
      setResult(null)
    } catch {
      setError('Image illisible (JPG, PNG ou WebP).')
    }
  }

  const scan = async () => {
    if (!dataUrl) return
    if (!hasKey) {
      setError(
        'Clé Gemini manquante : collez-la dans le champ « Clé Gemini » ci-dessous (ou définissez GEMINI_API_KEY sur le serveur), puis relancez le scan.'
      )
      return
    }
    setScanning(true)
    setError('')
    try {
      const res = await fetch('/api/scan-menu', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageBase64: dataUrl, geminiKey: effectiveKey || undefined })
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message || 'Scan impossible')
      setResult({ categories: data.categories || [], items: data.items || [] })
      toast((data.items || []).length + ' plat(s) détecté(s) — vérifiez avant import')
    } catch (e) {
      setError(e.message || 'Scan impossible.')
    } finally {
      setScanning(false)
    }
  }

  const setItem = (idx, patch) =>
    setResult(r => ({ ...r, items: r.items.map((it, i) => (i === idx ? { ...it, ...patch } : it)) }))
  const removeItem = idx => setResult(r => ({ ...r, items: r.items.filter((_, i) => i !== idx) }))
  const setCategory = (idx, patch) =>
    setResult(r => ({ ...r, categories: r.categories.map((c, i) => (i === idx ? { ...c, ...patch } : c)) }))

  const importAll = async () => {
    if (!result?.items?.length) return
    setImporting(true)
    try {
      const out = await importScannedItems(result.items, {
        onImport,
        saveDish,
        onImportCategory,
        existingCategories,
        existingItems,
        categories: result.categories
      })
      if (out.imported > 0) {
        toast(
          out.imported + ' plat(s) importé(s)' +
            (out.skipped ? ' · ' + out.skipped + ' ignoré(s)' : '') +
            (out.newCategories.length ? ' · nouvelles rubriques : ' + out.newCategories.join(', ') : '')
        )
        setResult(null)
        setPreview('')
        setDataUrl('')
        if (fileRef.current) fileRef.current.value = ''
      } else {
        toast(
          out.skipped
            ? 'Aucun plat importé : ' + out.skipped + ' ignoré(s) (prix ≤ 0, rubrique manquante ou doublon déjà au menu). Corrigez puis réimportez.'
            : 'Import impossible : aucun branchement fourni (ni onImport ni saveDish). Voir le snippet d’intégration.',
          'error'
        )
      }
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="card mb-4 p-4">
      <h3 className="serif mb-1 text-lg font-bold">Scanner le menu depuis une photo / PDF</h3>
      <p className="mut mb-3 text-xs leading-snug">
        Photographiez le menu papier : l’IA en extrait les rubriques, plats et prix. Vous corrigez tout avant
        d’importer — rien n’est ajouté sans votre validation.
      </p>

      {/* Clé Gemini : champ réglages, vide par défaut */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="mut text-xs font-bold" htmlFor="gemini-key">
          Clé Gemini
        </label>
        <input
          id="gemini-key"
          type="password"
          className="inp min-w-0 flex-1"
          placeholder={storedKey ? 'Clé mémorisée sur ce navigateur ••••••••' : 'Collez la clé Gemini (vide = variable serveur GEMINI_API_KEY)'}
          value={keyInput}
          autoComplete="off"
          onChange={e => setKeyInput(e.target.value)}
        />
        <button type="button" className="btn sm" onClick={saveKey} disabled={!keyInput.trim()}>
          Mémoriser
        </button>
        {storedKey && (
          <button
            type="button"
            className="mut text-xs underline"
            onClick={() => {
              try {
                localStorage.removeItem(KEY_STORAGE)
              } catch {}
              setStoredKey('')
              toast('Clé Gemini oubliée sur ce navigateur')
            }}
          >
            Oublier
          </button>
        )}
      </div>
      {!hasKey && (
        <p className="mb-3 rounded-lg border border-amber-400/40 bg-amber-400/10 p-2 text-xs">
          Clé Gemini manquante : le scan ne peut pas démarrer. Demandez la clé au gérant (console Google AI
          Studio) ou définissez <code>GEMINI_API_KEY</code> sur le serveur.
        </p>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="btn cursor-pointer">
          Choisir une photo / un PDF
          <input
            ref={fileRef}
            type="file"
            accept="image/*,.pdf,application/pdf"
            className="sr-only"
            onChange={e => {
              onFile(e.target.files?.[0])
              e.target.value = ''
            }}
          />
        </label>
        {preview && (
          <button type="button" className="btn gold" onClick={scan} disabled={scanning || !dataUrl}>
            {scanning ? 'Analyse IA…' : 'Analyser la photo'}
          </button>
        )}
      </div>

      {pdfNote && (
        <p className="mb-3 rounded-lg border p-2 text-xs leading-snug" style={{ borderColor: 'var(--edge)' }}>
          <b>PDF non convertible directement ici</b> : le navigateur ne sait pas transformer un PDF en image
          sans librairie dédiée. Ouvrez le PDF, affichez la 1<sup>re</sup> page en plein écran et faites une
          capture d’écran (ou « Exporter en image / JPG »), puis importez cette image.
        </p>
      )}

      {preview && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={preview} alt="Menu à scanner" className="mb-3 max-h-64 w-auto rounded-lg border object-contain" style={{ borderColor: 'var(--edge)' }} />
      )}

      {error && <p className="mb-3 rounded-lg bg-red-500/10 p-2 text-xs text-red-300">{error}</p>}

      {result && (
        <div>
          <h4 className="serif mb-2 text-sm font-bold">Rubriques détectées ({result.categories.length})</h4>
          <div className="mb-3 grid gap-2 sm:grid-cols-2">
            {result.categories.map((c, i) => (
              <div key={i} className="flex gap-2">
                <input className="inp" value={c.slug} aria-label="Slug de la rubrique" onChange={e => setCategory(i, { slug: e.target.value })} />
                <input className="inp" value={c.label} aria-label="Nom de la rubrique" onChange={e => setCategory(i, { label: e.target.value })} />
              </div>
            ))}
          </div>

          <h4 className="serif mb-2 text-sm font-bold">Plats détectés ({result.items.length}) — modifiables</h4>
          {newCategories.length > 0 && (
            <p className="mb-2 text-xs text-amber-300">
              Nouvelles rubriques (absentes du menu actuel) : {newCategories.join(', ')} — elles seront créées à
              l’import si le branchement le prévoit, sinon corrigez la rubrique ci-dessous.
            </p>
          )}
          {zeroPrice > 0 && (
            <p className="mb-2 text-xs text-amber-300">
              {zeroPrice} plat(s) sans prix positif (prix illisible sur la photo) : corrigez le prix, sinon ils seront ignorés à l’import. Les doublons déjà au menu sont aussi ignorés.
            </p>
          )}
          <div className="mb-3 max-h-80 space-y-2 overflow-auto pr-1">
            {result.items.map((it, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[1fr_2fr_1fr_auto] sm:items-center">
                <select className="inp" value={it.category_slug || ''} onChange={e => setItem(i, { category_slug: e.target.value })} aria-label="Rubrique du plat">
                  <option value="">— Rubrique —</option>
                  {categoryOptions.map(c => (
                    <option key={c.slug} value={c.slug}>
                      {c.label}
                    </option>
                  ))}
                </select>
                <input className="inp" value={it.name} aria-label="Nom du plat" onChange={e => setItem(i, { name: e.target.value })} />
                <input
                  type="number" inputMode="decimal"
                  className="inp"
                  value={it.price}
                  min="0"
                  aria-label="Prix en MRU"
                  onChange={e => setItem(i, { price: e.target.value })}
                />
                <button type="button" className="btn sm" onClick={() => removeItem(i)} aria-label={'Retirer ' + it.name}>
                  ✕
                </button>
                <input
                  className="inp sm:col-span-4"
                  value={it.description}
                  placeholder="Description (facultatif)"
                  aria-label="Description"
                  onChange={e => setItem(i, { description: e.target.value })}
                />
              </div>
            ))}
            {!result.items.length && <p className="mut text-sm">Aucun plat — retirez ou corrigez ci-dessus.</p>}
          </div>

          <button type="button" className="btn gold w-full" onClick={importAll} disabled={importing || !result.items.length}>
            {importing ? 'Import…' : `Importer tout en 1 clic (${result.items.length} plat(s))`}
          </button>
          {!onImport && !saveDish && (
            <p className="mut mt-2 text-xs">
              Import non branché : fournissez la prop <code>onImport</code> (voir snippet d’intégration).
            </p>
          )}
        </div>
      )}
    </div>
  )
}
