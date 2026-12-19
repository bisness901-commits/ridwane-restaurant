'use client'

import { useEffect, useMemo, useState } from 'react'
import Icon from '@/components/Icon'
import { M, PAY_METHODS, TAKEAWAY_PRICE, isTakeawayNote, paid, rest } from '@/lib/config'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import { Dialog } from './OrdersTab'

const safeImg = u => (typeof u === 'string' && /^(https?:\/\/|data:image\/)/i.test(u) ? u : '')

// Moyens acceptés sur une ligne de paiement. « Crédit » n'est pas un moyen
// d'encaissement : il met le montant sur le compte du client (onglet Crédit)
// via la prop onCredit ; sans elle, la ligne Crédit est refusée avec un
// message qui renvoie vers l'onglet Crédit.
const LINE_METHODS = [...PAY_METHODS, 'Crédit']

const newLine = (method, amount) => ({ method, amount: String(amount ?? ''), phone: '' })

const unpaidOf = i => Math.max(0, i.qty - (i.paidQty || 0))

/**
 * Paiement MIXTE multi-lignes (Pilier 7) ET paiement par produit.
 * On choisit d'abord QUELS produits sont payés : les produits de la
 * commande s'affichent en grille de cartes photo, comme la sélection
 * des plats en Nouvelle commande (Eod, 25/11) — on tape une carte pour
 * la sélectionner (quantité réglable si plusieurs exemplaires) : le
 * montant à payer est la somme des produits sélectionnés. Rien n'est
 * présélectionné à l'ouverture (Eod, 25/11) : c'est la serveuse qui
 * tape les produits à payer et règle la quantité de chacun. Le bouton
 * « Tout » sélectionne tout d'un coup si on veut payer toute la
 * commande. Le reste (produits non sélectionnés) reste ouvert sur la
 * commande : chacun paie ses produits séparément.
 * Validation : la somme des lignes doit être exactement égale au montant
 * des produits sélectionnés (tolérance 0,01 MRU). Les lignes non-crédit
 * sont encaissées par payItems (fonction staff_pay_items, qui marque les
 * quantités payées et refuse tout dépassement) ; les lignes Crédit
 * passent par onCredit(order, amount) si le parent la fournit (sinon
 * toast + renvoi vers l'onglet Crédit).
 */
export default function PayDialog({ order, onClose, onCredit }) {
  const { payItems, menu } = usePos()
  const remaining = rest(order)

  // Tous les impayés (bouton « Tout »). La sélection de départ est
  // VIDE (Eod, 25/11) : c'est la serveuse qui tape les produits à payer.
  const allUnpaid = () => {
    const s = {}
    for (const i of order.items || []) {
      const u = unpaidOf(i)
      if (u > 0) s[i.id] = u
    }
    return s
  }
  const [sel, setSel] = useState({})
  // « Importé » (à emporter) par produit : le prix du produit devient
  // 60 MRU (TAKEAWAY_PRICE). Le choix se fait à la commande pour NSNS,
  // expresso, café au lait et zrig (Eod, 04/12) : les lignes dont la note
  // est « Emporté » démarrent avec Importé activé — on peut toujours le
  // décocher ici pour corriger. Pour les autres lignes, le choix se fait
  // ici, au moment du paiement (SQL 19).
  const [tw, setTw] = useState(() => Object.fromEntries((order.items || []).filter(i => isTakeawayNote(i.note)).map(i => [i.id, true])))
  useEffect(() => {
    setTw(Object.fromEntries((order.items || []).filter(i => isTakeawayNote(i.note)).map(i => [i.id, true])))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id])
  const effPrice = i => (tw[i.id] ? TAKEAWAY_PRICE : i.price)
  const [lines, setLines] = useState(() => [newLine('Espèces', '')])
  const [busy, setBusy] = useState(false)

  const toPay = useMemo(
    () =>
      (order.items || []).reduce((a, i) => a + (sel[i.id] || 0) * effPrice(i), 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [order.items, sel, tw]
  )
  const totalLines = useMemo(
    () => lines.reduce((a, l) => a + (Number(l.amount) || 0), 0),
    [lines]
  )
  const left = Math.round((toPay - totalLines) * 100) / 100
  const valid = toPay > 0 && Math.abs(left) < 0.011 && totalLines > 0

  // Changer la sélection des produits : on repart sur une seule ligne
  // Espèces du nouveau montant (les moyens choisis avant sont remis à zéro).
  const changeSel = next => {
    setSel(next)
    const t = (order.items || []).reduce((a, i) => a + (next[i.id] || 0) * effPrice(i), 0)
    setLines([newLine('Espèces', t)])
  }
  // Basculer « Importé » pour un produit : son prix devient 60 MRU et la
  // ligne Espèces repart du nouveau montant (comme un changement de sélection).
  const toggleTakeaway = i => {
    const next = { ...tw }
    if (next[i.id]) delete next[i.id]
    else next[i.id] = true
    setTw(next)
    const t = (order.items || []).reduce((a, it) => a + (sel[it.id] || 0) * (next[it.id] ? TAKEAWAY_PRICE : it.price), 0)
    setLines([newLine('Espèces', t)])
  }
  const toggleItem = i => {
    const next = { ...sel }
    if (next[i.id]) delete next[i.id]
    else next[i.id] = unpaidOf(i)
    changeSel(next)
  }
  const stepItem = (i, delta) => {
    const next = { ...sel }
    const q = Math.max(0, Math.min(unpaidOf(i), (next[i.id] || 0) + delta))
    if (q === 0) delete next[i.id]
    else next[i.id] = q
    changeSel(next)
  }
  const selectAll = () => changeSel(allUnpaid())
  const selectNone = () => changeSel({})

  const setLine = (i, patch) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))

  // Choix du moyen (Eod, 26/11) : cliquer le moyen = valider le paiement
  // quand c'est possible — une seule ligne qui couvre tout le montant
  // (le cas courant : un produit, un moyen, montant déjà rempli). Plus
  // besoin de descendre cliquer « Valider le paiement ». Le paiement
  // partagé (plusieurs moyens) n'est pas concerné : tant qu'il y a
  // plusieurs lignes ou que le montant n'est pas couvert, on ne valide
  // pas tout seul — c'est « Valider le paiement » qui conclut. « Crédit »
  // ne valide jamais tout seul (il passe par l'onglet Crédit).
  // Le paiement ne dépend PAS du statut cuisine : une commande « Attente »
  // (pas encore prête) se paie comme une commande « Prêt » — la base
  // n'interdit que les commandes annulées (Eod, 26/11).
  const chooseMethod = (i, m) => {
    const next = lines.map((l, j) => (j === i ? { ...l, method: m } : l))
    setLines(next)
    if (next.length === 1 && m !== 'Crédit') {
      const total = next.reduce((a, l) => a + (Number(l.amount) || 0), 0)
      const leftAfter = Math.round((toPay - total) * 100) / 100
      if (toPay > 0 && total > 0 && Math.abs(leftAfter) < 0.011) submit(next)
    }
  }

  const addLine = () => {
    const restToFill = Math.max(0, Math.round((toPay - totalLines) * 100) / 100)
    setLines(ls => [...ls, newLine('Bankily', restToFill || '')])
  }

  const fillRest = i => setLine(i, { amount: String(Math.max(0, Math.round((toPay - (totalLines - (Number(lines[i].amount) || 0))) * 100) / 100)) })

  const submit = async (useLines) => {
    const ls = useLines || lines
    const clean = ls.filter(l => Number(l.amount) > 0)
    const totalL = ls.reduce((a, l) => a + (Number(l.amount) || 0), 0)
    const leftL = Math.round((toPay - totalL) * 100) / 100
    const validL = toPay > 0 && Math.abs(leftL) < 0.011 && totalL > 0
    if (toPay <= 0) return toast('Sélectionnez au moins un produit à payer', 'error')
    if (!clean.length) return toast('Montant invalide', 'error')
    if (!validL) {
      return toast(
        leftL > 0 ? 'Il manque ' + M(leftL) + ' : complétez les lignes.' : 'Trop-perçu de ' + M(-leftL) + ' : réduisez une ligne.',
        'error'
      )
    }
    if (clean.some(l => l.method === 'Crédit') && !onCredit) {
      return toast('Paiement à crédit : utilisez l’onglet Crédit (le montant sera mis sur le compte du client).', 'error')
    }
    setBusy(true)
    try {
      const items = (order.items || [])
        .filter(i => (sel[i.id] || 0) > 0)
        .map(i => ({ id: i.id, qty: sel[i.id], takeaway: !!tw[i.id] }))
      if (clean.some(l => l.method === 'Crédit')) {
        // Crédit + autres moyens : on encaisse d'abord le crédit via
        // onCredit, puis le reste par produit. (Ici onCredit n'existe pas
        // dans l'onglet Commandes : le cas est déjà refusé plus haut.)
        for (const l of clean.filter(l => l.method === 'Crédit')) {
          try {
            await onCredit(order, Number(l.amount))
          } catch (e) {
            toast(e.message || 'Mise sur crédit refusée', 'error')
            return
          }
        }
      }
      const restLines = clean
        .filter(l => l.method !== 'Crédit')
        .map(l => ({ method: l.method, amount: Number(l.amount), phone: l.method === 'Espèces' ? null : l.phone.trim() || null }))
      if (restLines.length) {
        const ok = await payItems(order.id, items, restLines)
        if (!ok) return // payItems() a déjà affiché l'erreur
      }
      // Plus de ticket de caisse au paiement (Eod, 27/11 : ça gaspille
      // du papier) — le paiement est enregistré, rien ne sort.
      onClose()
    } finally {
      // Le bouton ne doit JAMAIS rester sur « Enregistrement… » : avant ce
      // garde, une coupure réseau pendant l'appel le bloquait pour toujours.
      setBusy(false)
    }
  }

  return (
    <Dialog title={'Paiement · ' + order.table} onClose={onClose}>
      <p className="mut mb-3 text-xs">
        Total {M(order.subtotal)} · déjà payé {M(paid(order))} · <b className="gt">reste {M(remaining)}</b>
      </p>

      {/* Produits payés par ce paiement : chacun paie les siens. */}
      <div className="mb-3">
        <div className="mut mb-1 flex items-center justify-between text-xs">
          <span>Produits payés par ce paiement</span>
          <span>
            <button type="button" className="underline" onClick={selectAll}>Tout</button>
            {' · '}
            <button type="button" className="underline" onClick={selectNone}>Rien</button>
          </span>
        </div>
        {/* Grille de cartes photo (Eod, 25/11) : même présentation que la
            sélection des plats en Nouvelle commande — on tape une carte
            pour sélectionner le produit à payer, on règle la quantité
            (− / +) s'il y en a plusieurs, on bascule « Importé » si c'est
            à emporter. Les produits déjà payés sont grisés, marqués Payé. */}
        <div className="grid max-h-96 grid-cols-2 gap-3 overflow-y-auto pr-1 sm:grid-cols-3">
          {(order.items || []).map(i => {
            const u = unpaidOf(i)
            const paidQ = i.paidQty || 0
            const q = sel[i.id] || 0
            const dish = menu.find(d => d.id === i.menu_item_id)
            const img = safeImg(dish?.img)
            const isPaid = u === 0
            const selected = q > 0
            return (
              <article
                key={i.id}
                className="card flex flex-col overflow-hidden"
                style={selected ? { borderColor: '#d9a521' } : isPaid ? { opacity: 0.55 } : null}
              >
                <div
                  className="relative flex h-24 items-center justify-center"
                  style={{ background: 'rgba(20,5,9,.4)', cursor: isPaid ? 'default' : 'pointer' }}
                  onClick={isPaid ? undefined : () => toggleItem(i)}
                >
                  {img ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={img} alt={i.name} loading="lazy" className="h-full w-full object-cover" />
                  ) : (
                    <span className="gt opacity-70" aria-hidden="true">
                      <Icon name="plate" size={32} />
                    </span>
                  )}
                  {selected && (
                    <span className="chip absolute left-2 top-2" style={{ background: '#d9a521', color: '#241207', fontWeight: 800 }}>
                      ✓
                    </span>
                  )}
                  {isPaid && (
                    <span className="chip absolute left-2 top-2" style={{ background: '#4cc38a', color: '#0b2e1e', fontWeight: 800 }}>
                      Payé
                    </span>
                  )}
                  {selected && (
                    <span className="chip absolute bottom-2 right-2" style={{ background: 'rgba(36,11,17,.88)' }}>
                      {q}
                    </span>
                  )}
                </div>
                <div className="flex flex-1 flex-col gap-1 p-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="text-sm font-bold leading-tight">{i.name}</h3>
                    <span className="gt whitespace-nowrap text-sm font-bold">{M(effPrice(i))}</span>
                  </div>
                  {paidQ > 0 && !isPaid && <span className="mut text-xs">payé {paidQ}/{i.qty}</span>}
                  {isPaid ? (
                    <span className="mt-auto text-xs font-bold" style={{ color: '#4cc38a' }}>
                      Payé · {M(i.qty * effPrice(i))}
                      {(isTakeawayNote(i.note) || (i.takeawayFlags && i.takeawayFlags.some(Boolean))) && ' (Importé)'}
                    </span>
                  ) : selected ? (
                    <>
                      {/* Contrôles empilés (la carte est étroite) : quantité
                          puis Importé en pleine largeur, sinon le bouton
                          est coupé sur le bord droit de la carte. */}
                      <div className="mt-auto flex flex-col gap-1 pt-1">
                        {u > 1 ? (
                          <span className="flex items-center justify-center gap-1">
                            <button type="button" className="btn qty" onClick={() => stepItem(i, -1)} aria-label={'Retirer un ' + i.name}>−</button>
                            <b className="w-6 text-center">{q}</b>
                            <button type="button" className="btn qty gold" onClick={() => stepItem(i, +1)} aria-label={'Ajouter un ' + i.name}>+</button>
                          </span>
                        ) : (
                          <span className="text-center text-xs">1× sélectionné</span>
                        )}
                        <button
                          type="button"
                          className={'btn sm w-full ' + (tw[i.id] ? 'on' : '')}
                          onClick={() => toggleTakeaway(i)}
                          aria-label={'Importé pour ' + i.name}
                        >
                          Importé
                        </button>
                      </div>
                      <span className="whitespace-nowrap text-right text-sm font-bold">{M(q * effPrice(i))}</span>
                    </>
                  ) : (
                    <>
                      <button type="button" className="btn gold mt-auto w-full" onClick={() => toggleItem(i)}>
                        + Sélectionner
                      </button>
                      <span className="whitespace-nowrap text-right text-sm">{M(u * effPrice(i))} à payer</span>
                    </>
                  )}
                </div>
              </article>
            )
          })}
        </div>
        <div className="bd mt-1 flex justify-between border-t pt-1 text-sm font-bold">
          <span>À payer</span>
          <span className="gt">{M(toPay)}</span>
        </div>
      </div>

      <div className="space-y-2">
        {lines.map((l, i) => (
          <div key={i} className="card space-y-2 p-2" style={{ background: 'rgba(255,255,255,.03)' }}>
            {/* Choix du moyen comme la sélection de profil (/login) :
                gros boutons en grille 2 colonnes, le choix actif en doré. */}
            <div className="mut text-xs">Moyen de paiement</div>
            <div className="grid grid-cols-2 gap-2">
              {LINE_METHODS.map(m => (
                <button key={m} type="button" className={'btn ' + (l.method === m ? 'on' : '')} onClick={() => chooseMethod(i, m)} disabled={busy}>
                  {m}
                </button>
              ))}
            </div>
            {lines.length > 1 && (
              <button className="btn sm red w-full" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))} aria-label="Retirer cette ligne">× Retirer cette ligne</button>
            )}
            {l.method !== 'Espèces' && l.method !== 'Crédit' && (
              <input
                className="inp"
                inputMode="tel"
                placeholder="Numéro du client"
                value={l.phone}
                onChange={e => setLine(i, { phone: e.target.value })}
              />
            )}
            <div className="flex gap-2">
              <input
                type="number"
                className="inp flex-1"
                placeholder="Montant (MRU)"
                min="1"
                value={l.amount}
                onChange={e => setLine(i, { amount: e.target.value })}
              />
              <button className="btn sm" onClick={() => fillRest(i)} title="Compléter avec le reste">Reste</button>
            </div>
          </div>
        ))}
      </div>

      <button className="btn mt-2 w-full" onClick={addLine}>+ Ajouter un moyen de paiement</button>

      <div className="mt-3 space-y-0.5 text-sm">
        <div className="flex justify-between">
          <span>Total des lignes</span>
          <b>{M(totalLines)}</b>
        </div>
        <div className="flex justify-between">
          <span>Reste à répartir</span>
          <b style={{ color: Math.abs(left) < 0.011 ? '#4cc38a' : '#ffb347' }}>
            {Math.abs(left) < 0.011 ? '0 — prêt à valider' : M(left)}
          </b>
        </div>
      </div>

      <button className="btn grn mt-3 w-full" onClick={submit} disabled={busy || !valid}>
        {busy ? 'Enregistrement…' : 'Valider le paiement'}
      </button>
      {!valid && (
        <p className="mut mt-2 text-center text-xs">
          {toPay <= 0
            ? 'Sélectionnez au moins un produit à payer.'
            : 'La somme des lignes doit être égale au montant des produits sélectionnés (' + M(toPay) + ').'}
        </p>
      )}
    </Dialog>
  )
}
