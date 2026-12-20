'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Icon from '@/components/Icon'
import { M, MERCHANT_CODES, OP_LABEL, WHATSAPP_NUMBER, effUnitPrice, isTakeawayNote } from '@/lib/config'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'

const KEY = 'dugout:autoprint'
const ROLE = { admin: 'Admin', gerant: 'Gérant', serveur: 'Serveur', cuisine: 'Cuisine' }
const no = n => 'CD-' + String(n ?? '').padStart(4, '0')
const when = t =>
  new Date(t).toLocaleString('fr-FR', { timeZone: 'Africa/Nouakchott', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
/** Date + heure courtes pour le bon cuisine (Eod, 27/11) : « 27/11 17:31 ». */
const shortWhen = t =>
  new Date(t).toLocaleString('fr-FR', { timeZone: 'Africa/Nouakchott', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

/** Logo rond du café, coins transparents (public/brand/logo-print.png) :
 *  sur une thermique 80 mm, le carré vert foncé sortirait en gros bloc
 *  noir — la découpe ronde ne garde que le badge. */
const logoImg = w => (
  <img src="/brand/logo-print.png" alt="Ridwane Restaurant" style={{ width: w, height: w, display: 'block', margin: '8px auto' }} />
)
/** Ligne « étiquette … valeur » (détails du reçu, style OPay). */
const row = (label, value, bold) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '3mm', fontSize: '11pt', marginBottom: '1mm' }}>
    <span>{label}</span>
    <span style={{ fontWeight: bold ? 800 : 700, textAlign: 'right' }}>{value}</span>
  </div>
)
/** Ligne « 2 × NSNS .......... 100 MRU » (ticket client, style West Tenth). */
const dotsRow = (left, right) => (
  <div style={{ display: 'flex', alignItems: 'flex-end', fontSize: '12pt', fontWeight: 700, marginBottom: '2mm' }}>
    <span>{left}</span>
    <span style={{ flex: 1, borderBottom: '1px dotted #000', margin: '0 2mm 1mm' }} />
    <span>{right}</span>
  </div>
)

/** Ligne WhatsApp du ticket client (Eod, 25/11) : remplace le numéro de bon
 *  — logo WhatsApp + numéro du café. Sur thermique noir et blanc, la bulle
 *  verte sort en noir, le téléphone blanc reste visible. */
const whatsappLine = WHATSAPP_NUMBER ? (
  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '2mm', fontSize: '13pt', fontWeight: 800 }}>
    <img src="/brand/whatsapp-logo.svg" alt="WhatsApp" style={{ width: '22px', height: '22px', display: 'block' }} />
    <span>{WHATSAPP_NUMBER}</span>
  </div>
) : null

/** Pied « Paiement mobile » en bas du ticket client et du reçu (pas sur le
 *  bon cuisine) : logo Masrvi + code commerçant, code Sedad. Les codes
 *  vivent dans lib/config.js (MERCHANT_CODES). Sur thermique noir et blanc,
 *  le rond bleu du logo sort en noir — le nom reste lisible. */
const payFooter =
  MERCHANT_CODES.masrvi || MERCHANT_CODES.sedad ? (
    <>
      <hr />
      <div style={{ textAlign: 'center', fontSize: '10pt', fontWeight: 800 }}>Paiement mobile</div>
      {MERCHANT_CODES.masrvi && (
        <>
          <img src="/brand/masrvi-logo.png" alt="Masrvi" style={{ width: '120px', display: 'block', margin: '2mm auto' }} />
          <div style={{ textAlign: 'center', fontSize: '11pt' }}>
            Masrvi : <b>{MERCHANT_CODES.masrvi}</b>
          </div>
        </>
      )}
      {MERCHANT_CODES.sedad && (
        <div style={{ textAlign: 'center', fontSize: '11pt' }}>
          Sedad : <b>{MERCHANT_CODES.sedad}</b>
        </div>
      )}
    </>
  ) : null

/** Réimprime les bons d'une commande (bouton « Bon » de la liste des commandes). */
export async function reprintOrder(orderId) {
  const sb = supabaseBrowser()
  const { data, error } = await sb.from('order_tickets').select('*').eq('order_id', orderId).order('created_at')
  if (error) return toast('Bon introuvable : ' + error.message, 'error')
  if (!data?.length) return toast('Aucun bon enregistré pour cette commande', 'error')
  window.dispatchEvent(new CustomEvent('dugout:print', { detail: data }))
}

/**
 * Imprime le ticket de caisse d'une commande venant d'être payée, sur
 * l'appareil où le paiement a été encaissé (gérant → ticket à remettre au
 * client). `lines` = lignes de paiement validées [{ method, amount, phone }].
 * Le ticket sort via la même file d'impression que les bons cuisine.
 */
export function printReceipt(order, lines) {
  window.dispatchEvent(new CustomEvent('dugout:print-receipt', { detail: { order, lines: lines || [] } }))
}

/** Impression auto active sur CET appareil ? (Primax = oui ; les
 *  téléphones des serveuses = non — leurs tickets sortent sur le Primax
 *  après la synchro.) */
export const isAutoPrintOn = () => {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Imprime le bon cuisine + le ticket client d'une commande hors-ligne,
 * directement depuis les données gardées en local (même mise en page que
 * les tickets normaux — bon sans prix, puis ticket client avec prix et
 * total). `ticket` et `order` viennent de buildLocalTicket()
 * (lib/offline/pos-send.js). La file d'impression est la même que pour
 * les bons normaux (un ticket après l'autre, window.print()).
 */
export function printLocalTicket(ticket, order) {
  window.dispatchEvent(new CustomEvent('dugout:print-local', { detail: { ticket, order } }))
}

/** Récupère les lignes avec prix d'une commande (vue v_orders_full), pour le ticket client. */
async function fetchOrderForClientTicket(ticket) {
  if (!ticket?.order_no) return null
  try {
    const sb = supabaseBrowser()
    const { data, error } = await sb
      .from('v_orders_full')
      .select('order_no,subtotal,items,table_code,created_by_name')
      .eq('order_no', ticket.order_no)
      .maybeSingle()
    if (error || !data) return null
    return data
  } catch {
    return null
  }
}

/**
 * Poste d'impression : sur le PC relié à l'imprimante, activer « Impression auto ».
 * Chaque nouvelle commande sort alors sur papier, en deux tickets l'un après
 * l'autre : le bon cuisine (plats, sans prix) puis le ticket client (plats,
 * prix et total à payer, pour que le client sache combien il doit).
 * Le ticket de caisse, lui, sort sur l'appareil qui encaisse le paiement.
 */
export default function PrintStation() {
  const [on, setOn] = useState(false)
  const [current, setCurrent] = useState(null) // { type: 'bon', ticket } | { type: 'client', order, ticket } | { type: 'receipt', order, lines }
  const queue = useRef([])
  const running = useRef(false)

  useEffect(() => {
    try {
      setOn(localStorage.getItem(KEY) === '1')
    } catch {}
  }, [])

  const pump = useCallback(async () => {
    if (running.current) return
    running.current = true
    while (queue.current.length) {
      setCurrent(queue.current.shift())
      await new Promise(r => setTimeout(r, 300)) // laisse React dessiner le ticket
      // BUG 24/11 au soir : on effaçait le ticket 1,2 s après window.print(),
      // alors que la fenêtre d'impression était encore ouverte — l'aperçu
      // Chrome (en direct) devenait vide et le ticket sortait blanc.
      // On attend désormais la fermeture de la fenêtre (afterprint) avant
      // d'effacer le ticket et de passer au suivant. Sécurité : si
      // afterprint ne se déclenche jamais (navigateur sans dialogue), on
      // avance quand même après 30 s.
      const printed = new Promise(resolve => {
        const done = () => {
          window.removeEventListener('afterprint', done)
          resolve()
        }
        window.addEventListener('afterprint', done)
        setTimeout(done, 30000)
      })
      try {
        window.print()
      } catch {}
      await printed
    }
    setCurrent(null)
    running.current = false
  }, [])

  useEffect(() => {
    const onBon = async e => {
      for (const t of e.detail || []) {
        queue.current.push({ type: 'bon', ticket: t })
        const ord = await fetchOrderForClientTicket(t)
        if (ord) queue.current.push({ type: 'client', order: ord, ticket: t })
      }
      pump()
    }
    const onReceipt = e => {
      queue.current.push({ type: 'receipt', order: e.detail.order, lines: e.detail.lines || [] })
      pump()
    }
    // Ticket local (commande hors-ligne) : le bon + le ticket client
    // sont déjà construits (buildLocalTicket) — pas de lecture en base,
    // qui échouerait sans réseau.
    const onPrintLocal = e => {
      const { ticket: t, order: o } = e.detail || {}
      if (!t) return
      queue.current.push({ type: 'bon', ticket: t })
      if (o) queue.current.push({ type: 'client', order: o, ticket: t })
      pump()
    }
    window.addEventListener('dugout:print', onBon)
    window.addEventListener('dugout:print-receipt', onReceipt)
    window.addEventListener('dugout:print-local', onPrintLocal)
    return () => {
      window.removeEventListener('dugout:print', onBon)
      window.removeEventListener('dugout:print-receipt', onReceipt)
      window.removeEventListener('dugout:print-local', onPrintLocal)
    }
  }, [pump])

  useEffect(() => {
    if (!on) return
    const sb = supabaseBrowser()
    let stop = false
    const tick = async () => {
      if (stop || running.current) return
      const { data, error } = await sb.rpc('staff_claim_tickets', { p_limit: 10 })
      if (!error && data?.length) {
        const bons = [...data].sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        for (const t of bons) {
          queue.current.push({ type: 'bon', ticket: t })
          const ord = await fetchOrderForClientTicket(t)
          if (ord) queue.current.push({ type: 'client', order: ord, ticket: t })
        }
        pump()
      }
    }
    tick()
    const id = setInterval(tick, 2000)
    return () => {
      stop = true
      clearInterval(id)
    }
  }, [on, pump])

  const toggle = () => {
    const v = !on
    setOn(v)
    try {
      localStorage.setItem(KEY, v ? '1' : '0')
    } catch {}
    toast(v ? 'Impression automatique activée sur cet appareil' : 'Impression automatique désactivée')
  }

  const test = () =>
    window.dispatchEvent(
      new CustomEvent('dugout:print', {
        detail: [{ id: 'test', order_no: 0, table_label: 'TEST', by_name: 'Test imprimante', by_role: 'admin', created_at: new Date().toISOString(), lines: [{ name: 'Café noir', qty: 1, note: null }], note: null }]
      })
    )

  const receipt = current?.type === 'receipt' ? current : null
  const ticket = current?.type === 'bon' ? current.ticket : null
  const client = current?.type === 'client' ? current : null
  // Ticket client (Eod, 26/11) : seulement les articles de CE bon de
  // commande (ticket.lines) — pas toute la commande, même sur la même
  // table : les commandes précédentes ne s'affichent pas. Le total de
  // la soirée se sort la nuit, après la clôture. Prix repris de la
  // commande (par nom, prix unitaire du menu).
  const pool = (client?.order?.items || []).map(i => ({ ...i, left: Number(i.qty || 0) }))
  const clientItems = (client?.ticket?.lines || [])
    .map(l => {
      // Apparier nom + note, en consommant les quantités de la commande :
      // deux lignes du même plat ne prennent pas deux fois la même ligne.
      const qty = Number(l.qty || 0)
      const match =
        pool.find(i => i.left > 0 && i.name === l.name && (i.note || '') === (l.note || '')) ||
        pool.find(i => i.left > 0 && i.name === l.name)
      if (match) match.left -= qty
      const price = match ? effUnitPrice(match) : null
      return { name: l.name, qty, price, takeaway: isTakeawayNote(match?.note || l.note) }
    })
    .filter(l => l.qty > 0)
  const clientTotalIncomplete = clientItems.some(l => l.price == null)
  const clientTotal = clientItems.reduce((a, l) => a + (l.price || 0) * l.qty, 0)
  // Reçu : le sous-total serveur fait foi s'il existe, sinon somme des lignes.
  const receiptTotal =
    Number(receipt?.order?.subtotal || 0) > 0
      ? Number(receipt.order.subtotal)
      : (receipt?.order?.items || []).reduce((a, i) => a + effUnitPrice(i) * Number(i.qty || 0), 0)
  const receiptPaid = (receipt?.lines || []).reduce((a, l) => a + (Number(l.amount) || 0), 0)
  const receiptReste = Math.max(0, receiptTotal - receiptPaid)
  // L'ordre passé à printReceipt() est une commande mappée (lib/orders.js) :
  // son numéro est `no`, pas `order_no` (l'ancien code affichait CD-0000).
  const receiptNo = receipt?.order?.no ?? receipt?.order?.order_no

  return (
    <>
      <div className="no-print flex flex-wrap items-center justify-end gap-2">
        {/* Précharge le logo d'impression pour que le 1er ticket ne sorte pas sans lui. */}
        <img src="/brand/logo-print.png" alt="" aria-hidden="true" style={{ display: 'none' }} />
        <img src="/brand/masrvi-logo.png" alt="" aria-hidden="true" style={{ display: 'none' }} />
        <img src="/brand/whatsapp-logo.svg" alt="" aria-hidden="true" style={{ display: 'none' }} />
        <button type="button" className={'btn sm ' + (on ? 'on' : '')} onClick={toggle} title="À activer sur le PC relié à l'imprimante">
          <Icon name="printer" size={14} /> Impression auto : {on ? 'ON' : 'OFF'}
        </button>
        <button type="button" className="btn sm" onClick={test}>
          Test
        </button>
      </div>

      {current && (
        <div id="ticket-print">
          {ticket && (
            <>
              {/* Bon cuisine (Eod, 27/11) : une seule ligne — « BN » +
                  numéro de commande à 4 chiffres + date et heure. */}
              <div style={{ textAlign: 'center', fontSize: '11pt', fontWeight: 800 }}>BN {String(ticket.order_no ?? '').padStart(4, '0')} · {shortWhen(ticket.created_at)}</div>
              <hr />
              <div style={{ fontSize: '14pt', fontWeight: 800 }}>Table : {ticket.table_label || '—'}</div>
              <div style={{ fontSize: '12pt' }}>
                Serveur : <b>{ticket.by_name || '—'}</b>
              </div>
              {ticket.note && <div style={{ fontSize: '12pt', fontWeight: 700 }}>Note : {ticket.note}</div>}
              <hr />
              {(ticket.lines || []).map((l, i) => (
                <div key={i} style={{ marginBottom: '2mm' }}>
                  <div style={{ fontSize: '14pt', fontWeight: 800 }}>
                    {l.qty} × {l.name}
                  </div>
                  {l.note && <div style={{ fontSize: '11pt' }}>» {l.note}</div>}
                </div>
              ))}
            </>
          )}

          {client && (
            <>
              {logoImg('84px')}
              {whatsappLine}
              <div style={{ textAlign: 'center', fontSize: '13pt', fontWeight: 800 }}>Table : {client.ticket?.table_label || client.order?.table_code || '—'}</div>
              {client.ticket?.note && <div style={{ textAlign: 'center', fontSize: '11pt' }}>{client.ticket.note}</div>}
              <hr />
              {clientItems.map((l, i) => (
                <div key={i}>{dotsRow(`${l.qty} × ${l.name}${l.takeaway ? ' (Emporté)' : ''}`, l.price == null ? 'prix ?' : M(l.price * l.qty))}</div>
              ))}
              <hr />
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14pt', fontWeight: 800 }}>
                <span>TOTAL À PAYER{clientTotalIncomplete ? ' (incomplet)' : ''}</span>
                <span>{M(clientTotal)}</span>
              </div>
              {clientTotalIncomplete && <div style={{ textAlign: 'center', fontSize: '10pt', fontWeight: 700 }}>Prix manquant sur une ligne : vérifier en caisse.</div>}
              <div style={{ textAlign: 'center', fontSize: '11pt', marginTop: '1mm' }}>{when(client.ticket?.created_at || new Date().toISOString())}</div>
              <hr />
              <div style={{ fontSize: '11pt' }}>
                Serveur : <b>{client.ticket?.by_name || client.order?.created_by_name || '—'}</b>
              </div>
              {payFooter}
            </>
          )}

          {receipt && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '3mm' }}>
                <img src="/brand/logo-print.png" alt="Ridwane Restaurant" style={{ width: '68px', height: '68px', display: 'block' }} />
                <span style={{ fontSize: '11pt', fontWeight: 800, textAlign: 'right' }}>Reçu de paiement</span>
              </div>
              <div style={{ textAlign: 'center', fontSize: '20pt', fontWeight: 800, marginTop: '3mm' }}>{M(receiptPaid)}</div>
              <div style={{ textAlign: 'center', fontSize: '12pt', fontWeight: 800 }}>Payé</div>
              <div style={{ textAlign: 'center', fontSize: '11pt' }}>{when(new Date().toISOString())}</div>
              <hr />
              {row('Serveuse', receipt.order?.by || '—', true)}
              {row('Table', receipt.order?.table || receipt.order?.table_label || '—')}
              {row('N° commande', no(receiptNo))}
              {(receipt.lines || []).map((l, i) => (
                <div key={i}>{row(i === 0 ? 'Moyen' : '', (OP_LABEL[l.method] || l.method) + (l.phone ? ' · ' + l.phone : ''))}</div>
              ))}
              {row('Total commande', M(receiptTotal))}
              {receiptReste > 0 && row('Reste à payer', M(receiptReste), true)}
              <hr />
              <div style={{ textAlign: 'center', fontSize: '11pt' }}>Merci et à bientôt !</div>
              <div style={{ textAlign: 'center', fontSize: '9pt' }}>Ridwane Restaurant</div>
              {payFooter}
            </>
          )}
        </div>
      )}
    </>
  )
}
