'use client'

import { useEffect, useRef, useState } from 'react'
import Icon from '@/components/Icon'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { addStockItem, listStock, stockCount, stockIn, stockOut, stockUse } from '@/lib/api/stock'
import { addIngredient, listIngredients, saveRecipeLines, updateIngredient } from '@/lib/api/pilier78'
import { executeCommand, parseCommand } from '@/lib/assistant'
import { executeAiAction } from '@/lib/lia-ai'
import { TABS, can } from '@/lib/config'
import { usePos } from './PosProvider'
import { Dialog } from './OrdersTab'

/**
 * Lia, l'assistante du café — comme une IA normale : on lui parle par
 * message ou à la voix, elle fait tout (commandes, paiements, plats,
 * stock…). Eod, 26/11 soir : « Enlève tout ça, je veux que ça soit comme
 * une IA normale » — donc PLUS de liste d'exemples ni de pastilles de
 * suggestions : juste un bonjour court et la conversation.
 */
const WELCOME =
  'Salut ! Je suis Lia. Dis-moi ce que tu veux faire — une commande, un paiement, un nouveau plat, le stock… Je m’en occupe, et tu peux vérifier juste après dans l’appli.'

/**
 * Assistant de la caisse — petit bouton flottant (bas à droite) qui ouvre
 * la discussion. D'abord les règles françaises (lib/assistant.js, sans clé,
 * sans internet) ; quand elles ne comprennent pas, Gemini prend le relais
 * (/api/lia, clé serveur) pour le français libre et les actions de toute
 * l'appli (commandes, paiements, statuts, stats — lib/lia-ai.js). Après
 * chaque action réussie, un bouton « Voir » emmène directement là où ça a
 * été ajouté, pour vérifier en temps réel. Il ne devine jamais : s’il ne
 * comprend pas, il le dit et montre ce qu’il sait faire.
 */
export default function AssistantChat({ onNavigate }) {
  const { staff, orders, menu, categories, tables, isAdmin, saveDish, toggleDish, deleteDish, refresh,
    placeOrder, addItems, setStatus, payItems, pay, closeOrder, removeOrder, moveOrder } = usePos()
  const [open, setOpen] = useState(false)
  const [msgs, setMsgs] = useState([{ role: 'assistant', text: WELCOME }])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState(null)
  const [listening, setListening] = useState(false)
  const recogRef = useRef(null)
  const [stock, setStock] = useState([])
  const [stockOk, setStockOk] = useState(true)
  const [photo, setPhoto] = useState(null)
  const fileRef = useRef(null)
  const listRef = useRef(null)

  // Le stock sert à retrouver les articles par leur nom. Les serveuses ne
  // le voient pas (RLS) : dans ce cas l'assistant le dit et se limite au menu.
  useEffect(() => {
    if (!open) return
    listStock()
      .then(rows => { setStock(rows || []); setStockOk(true) })
      .catch(() => { setStock([]); setStockOk(false) })
  }, [open ])

  // Brouillon Lia (message en cours, envoi, photo, question en attente) :
  // pas de rechargement PWA/version tant qu'il n'est pas terminé.
  useEffect(() => {
    window.__dugoutDrafts = window.__dugoutDrafts || new Set()
    if (input.trim() || busy || pending || photo) window.__dugoutDrafts.add('lia')
    else window.__dugoutDrafts.delete('lia')
    return () => window.__dugoutDrafts?.delete('lia')
  }, [input, busy, pending, photo])

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [msgs, open])

  // Arrêter la voix si on ferme la fenêtre ou si le composant disparaît.
  useEffect(() => {
    if (!open) recogRef.current?.stop()
    return () => { try { recogRef.current?.stop() } catch {} }
  }, [open])

  const api = {
    stockCount, stockIn, stockOut, stockUse, addStockItem,
    listStock: async () => {
      const rows = await listStock()
      setStock(rows || [])
      return rows || []
    },
    lowStock: async () => {
      const sb = supabaseBrowser()
      const { data, error } = await sb.rpc('stock_low_cuisine')
      if (error) throw error
      return data || []
    },
    listIngredients, addIngredient, saveRecipeLines, updateIngredient,
    saveDish, toggleDish, deleteDish, refresh,
    // Commandes / paiements (Lia via Gemini) : mêmes fonctions que les onglets.
    placeOrder, addItems, setStatus, payItems, pay, closeOrder, removeOrder, moveOrder,
    tables, menu, categories, staff, isAdmin,
    photo, orders, stock
  }

  /** Contexte envoyé à Gemini (/api/lia) quand les règles ne comprennent
   *  pas : menu dispo, tables, toutes les commandes ouvertes, stock si visible. */
  function buildLiaContext() {
    const openOrders = (orders || [])
      .filter(o => o.status !== 'annule' && !o.closed)
      .map(o => ({
        id: o.id, tableCode: o.tableCode, label: o.table, by: o.by, status: o.status,
        items: (o.items || []).map(i => ({ name: i.name, qty: i.qty, unitPrice: i.price, paidQty: i.paidQty })),
        total: o.subtotal, paid: o.paid, left: Math.max(0, Number(o.subtotal || 0) - Number(o.paid || 0))
      }))
    return {
      menu: (menu || []).filter(m => m.on).map(m => ({ id: m.id, name: m.name, cat: m.cat, price: m.price })),
      categories: (categories || []).map(c => ({ slug: c.slug, label: c.label })),
      tables: (tables || []).filter(t => t.is_active !== false).map(t => ({ code: t.code, label: t.label })),
      openOrders,
      stock: stockOk ? (stock || []).map(s => ({ name: s.name, qtyCuisine: s.qty_cuisine, qtyMagasin: s.qty_on_hand, unit: s.unit })) : []
    }
  }

  /** Repli IA : quand les règles ne comprennent pas, Gemini comprend le
   *  français libre (/api/lia) et renvoie une action JSON, exécutée ici.
   *  Renvoie { text, goto? } ou null si l'IA est indisponible (pas de clé,
   *  hors-ligne, erreur) — l'appelant retombe alors sur le message
   *  « Je n'ai pas compris » des règles. */
  async function tryAi(value) {
    try {
      const res = await fetch('/api/lia', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: value,
          role: staff?.role || 'serveur',
          context: buildLiaContext()
        })
      })
      if (!res.ok) return null
      const data = await res.json()
      if (!data?.ok || !data?.action) return null
      const ctx = { menu, tables, orders, role: staff?.role || '', staff }
      return await executeAiAction(data.action, api, ctx)
    } catch {
      return null
    }
  }

  /** Photo envoyée depuis le téléphone : elle attend d'être mise sur un plat. */
  function onPhoto(e) {
    const f = e.target.files && e.target.files[0]
    e.target.value = ''
    if (!f) return
    const reader = new FileReader()
    reader.onload = () => {
      setPhoto(reader.result)
      setMsgs(m => [...m, { role: 'assistant', text: 'Photo reçue. Pour quel plat ? Écris par exemple « Nouveau plat Jus mangue à 100 dans Jus » ou « Mets-la sur le NSNS ».' }])
    }
    reader.readAsDataURL(f)
  }

  /** Voix (Eod, 26/11 soir : « on parle avec lui par msg ou vocal ») :
   *  dictée en français via la reconnaissance vocale du navigateur
   *  (Chrome : webkitSpeechRecognition). Un tap sur le micro = on parle,
   *  la phrase part toute seule quand on a fini. Il faut un micro sur
   *  l'appareil (téléphone OK ; le Primax n'en a pas forcément un) et
   *  autoriser le micro dans le navigateur. Si le navigateur ne sait pas
   *  faire, on le dit et on reste sur le message écrit. */
  function toggleVoice() {
    if (listening) { try { recogRef.current?.stop() } catch {} ; return }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!SR) {
      setMsgs(m => [...m, { role: 'assistant', text: 'La voix n’est pas disponible sur ce navigateur. Écris-moi plutôt.' }])
      return
    }
    if (busy) return
    const rec = new SR()
    rec.lang = 'fr-FR'
    rec.interimResults = false
    rec.maxAlternatives = 1
    recogRef.current = rec
    rec.onresult = e => {
      const transcript = e.results?.[0]?.[0]?.transcript || ''
      if (transcript.trim()) send(transcript.trim())
    }
    rec.onerror = e => {
      setListening(false)
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setMsgs(m => [...m, { role: 'assistant', text: 'Le micro est bloqué : autorise-le dans le navigateur, puis réessaie.' }])
      } else if (e.error === 'no-speech') {
        setMsgs(m => [...m, { role: 'assistant', text: 'Je n’ai rien entendu. Réessaie.' }])
      }
    }
    rec.onend = () => setListening(false)
    try { rec.start(); setListening(true) } catch { setListening(false) }
  }

  async function send(text) {
    const value = (text ?? input).trim()
    if (!value || busy) return
    setInput('')
    setBusy(true)
    setMsgs(m => [...m, { role: 'user', text: value }])
    try {
      const ctx = { stock, menu, categories, role: staff?.role || '', orders }
      const cmd = parseCommand(value, ctx, pending)
      if (cmd.intent === 'clarify') {
        setPending(cmd.pending)
        setMsgs(m => [...m, { role: 'assistant', text: cmd.question }])
      } else if (cmd.intent === 'unknown' && !pending) {
        // Les règles ne comprennent pas : on demande à Gemini (français
        // libre). Si l'IA est indisponible, on retombe sur le message des
        // règles. On ne touche pas à `pending` ici (il n'y en a pas).
        setPending(null)
        const aiRes = await tryAi(value)
        if (aiRes) {
          setMsgs(m => [...m, { role: 'assistant', text: aiRes.text, goto: aiRes.goto || null }])
        } else {
          const res = await executeCommand(cmd, api)
          setMsgs(m => [...m, { role: 'assistant', text: res.text, goto: res.goto || null }])
        }
      } else {
        setPending(null)
        const res = await executeCommand(cmd, api)
        if (res.usedPhoto) setPhoto(null)
        setMsgs(m => [...m, { role: 'assistant', text: res.text, goto: res.goto || null }])
      }
    } catch (e) {
      setPending(null)
      setMsgs(m => [...m, { role: 'assistant', text: 'Ça n’a pas marché : ' + (e?.message || 'erreur inconnue') }])
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {/* Petit bouton flottant : visible sur tous les profils, en bas à droite,
          au-dessus du contenu (la barre d'onglets est dans le flux, pas fixe). */}
      <button
        className="btn gold rw-lia-btn"
        aria-label="Parler à l'assistant"
        title="Assistant : écris-lui ce qu'il doit remplir"
        onClick={() => setOpen(true)}
        style={{
          position: 'fixed', right: 14, bottom: 14, zIndex: 40,
          width: 52, height: 52, borderRadius: '50%',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          boxShadow: '0 4px 16px rgba(0,0,0,.45)'
        }}
      >
        <Icon name="chat" size={24} />
      </button>

      {open && (
        <Dialog title="Assistant" onClose={() => setOpen(false)}>
          {!stockOk && (
            <div className="mb-2 rounded-lg p-2 text-xs" style={{ background: '#3f2a00', color: '#fde68a' }}>
              Avec ton profil, je ne vois pas le stock : je peux m’occuper du menu, mais pour l’inventaire, demande à l’admin ou au gérant.
            </div>
          )}
          <div ref={listRef} className="mb-3 flex max-h-[52dvh] flex-col gap-2 overflow-y-auto pr-1">
            {msgs.map((m, i) => (
              <div
                key={i}
                className="rounded-xl p-2 text-sm"
                style={{
                  background: m.role === 'user' ? 'rgba(232,197,82,.16)' : 'rgba(255,255,255,.06)',
                  alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
                  maxWidth: '92%', whiteSpace: 'pre-wrap'
                }}
              >
                {m.text}
                {m.goto && TABS.some(t => t.key === m.goto && can(staff?.role, t.level) && (staff?.role !== 'cuisine' || m.goto === 'kds' || m.goto === 'kstock')) && (
                  <div className="mt-2">
                    <button
                      className="btn sm"
                      onClick={() => { setOpen(false); onNavigate && onNavigate(m.goto) }}
                    >
                      Voir {({ kstock: 'le stock cuisine', stock: 'le stock', menu: 'le menu', orders: 'les commandes', paylist: 'la liste de paiement', stats: 'les statistiques', inventory: 'l’inventaire', hist: 'l’historique', new: 'la nouvelle commande', kds: 'l’écran cuisine', closing: 'la clôture', recipes: 'les fiches techniques', accounting: 'la comptabilité', qr: 'les QR des tables', delivery: 'les livreurs' })[m.goto] || 'le menu'} →
                    </button>
                  </div>
                )}
              </div>
            ))}
            {busy && <div className="text-sm opacity-70">…</div>}
          </div>

          <div className="flex gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={onPhoto}
            />
            <button className="btn" title="Envoyer une photo pour un plat" aria-label="Envoyer une photo" onClick={() => fileRef.current && fileRef.current.click()}>
              <Icon name="camera" size={18} />
            </button>
            <button
              className="btn"
              title={listening ? 'Arrêter la voix' : 'Parler à la voix'}
              aria-label={listening ? 'Arrêter la voix' : 'Parler à la voix'}
              disabled={busy && !listening}
              onClick={toggleVoice}
              style={listening ? { background: '#b91c1c', color: '#fff', borderColor: '#ef4444' } : null}
            >
              <Icon name="mic" size={18} />
            </button>
            <input
              className="inp min-w-0 flex-1"
              value={input}
              disabled={busy}
              placeholder={listening ? 'J’écoute… parle maintenant' : 'Écris-lui ce qu’il doit faire…'}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') send() }}
            />
            <button className="btn gold" disabled={busy || !input.trim()} onClick={() => send()}>
              Envoyer
            </button>
          </div>
        </Dialog>
      )}
    </>
  )
}
