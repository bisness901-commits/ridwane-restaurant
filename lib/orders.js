import { OP_LABEL, ST_LABEL } from '@/lib/config'

/** Une table est une « table client » à crédit mensuel quand elle est liée
 *  à un client (SQL 22 : Moc, Vh, Br — resto_tables.credit_customer_id).
 *  Côté table on choisit le code court, côté Crédit le nom complet du
 *  client. Une commande sur une telle table ne se paie pas à la caisse :
 *  elle part directement sur le crédit. (La zone ne sert pas de marqueur :
 *  la contrainte resto_tables_zone_check n'autorise que NULL, Z1, Z2, Z3
 *  ou SALLE — les tables clients ont zone NULL.) */
export function isCreditTable(tables, code) {
  return (tables || []).some(t => t.code === code && !!t.credit_customer_id)
}

/** v_orders_full (Supabase) -> objet utilisé par l'interface */
export function mapOrder(o) {
  const closed = !!o.closed_at
  return {
    id: o.id,
    no: o.order_no,
    table: o.table_label,
    tableCode: o.table_code,
    status: o.status,
    // une commande soldée est affichée comme "Servi"
    st: closed && o.status !== 'annule' ? 'Servi' : ST_LABEL[o.status] || 'Attente',
    items: (o.items || []).map(i => ({
      id: i.id,
      menu_item_id: i.menu_item_id,
      name: i.name,
      price: Number(i.price),
      qty: i.qty,
      paidQty: Number(i.paid_qty) || 0,
      // Moyen de chaque unité payée (SQL 18) : ['especes','bankily',...],
      // dans l'ordre des paiements — vert = espèces, jaune = mobile money.
      paidMethods: i.paid_methods || [],
      // « Importé » (à emporter) par unité payée (SQL 19) : [true,false,...],
      // dans l'ordre des paiements — 60 MRU l'unité importée.
      takeawayFlags: i.takeaway_flags || [],
      note: i.note || ''
    })),
    pays: (o.pays || []).map(p => ({
      amt: Number(p.amt),
      op: OP_LABEL[p.op] || p.op,
      ph: p.ph || '',
      by: p.by || '',
      t: new Date(p.t).getTime()
    })),
    by: o.created_by_name || '',
    // Description de la commande (orders.note, ≤ 300 caractères) — visible
    // sur la carte de la commande ; modifiable depuis la fenêtre « Modifier »
    // quand la serveuse choisie est l'Admin (SQL 20).
    note: o.note || '',
    channel: o.channel || 'serveur',
    delivery_type: o.delivery_type || null,
    delivery_quarter: o.delivery_quarter || null,
    delivery_address: o.delivery_address || null,
    customer_phone: o.customer_phone || null,
    delivery_fee: Number(o.delivery_fee || 0),
    subtotal: Number(o.subtotal || 0),
    paid: Number(o.paid || 0),
    t: new Date(o.opened_at).getTime(),
    closed
  }
}

export function mapExpense(e) {
  return { id: e.id, n: e.label, p: Number(e.amount), t: new Date(e.spent_at).getTime() }
}

export function mapDish(m) {
  return {
    id: m.id,
    name: m.name,
    desc: m.description || '',
    cat: m.category_slug,
    price: Number(m.price),
    img: m.image_url || '',
    on: m.is_available
  }
}
