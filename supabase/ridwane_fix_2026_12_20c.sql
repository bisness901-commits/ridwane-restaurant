-- Ridwane 20/12/2026 (c) — à appliquer APRÈS ridwane_fix_2026_12_20b.sql.
-- Idempotent (create or replace / drop trigger if exists / revoke) :
-- relançable sans effet de bord. Signatures RPC inchangées.
--   1. place_order_core (8 args) et check_rate_limit : EXECUTE retiré
--      à public, anon, authenticated (fonctions internes seulement).
--   2. Fermeture soldée : le trigger recalcule lui-même le subtotal
--      depuis order_items (jamais la valeur périmée d'avant recalc)
--      et passe après order_items_recalc (nom en zz_ : les triggers
--      AFTER de même événement tirent par ordre alphabétique).
--   3. staff_set_status : cuisine = attente/pret/servi ; personne
--      (admin/gérant compris) ne modifie une commande fermée/annulée.
--   4. staff_pay_items : refus si fermée, annulée ou récap.
--   5. staff_move_order : refus si source fermée/annulée, cible
--      occupée seulement sur la même période, verrou consultatif.
--   6. staff_reassign_order / staff_set_order_note : refus si fermée
--      (annulée déjà refusée), verrou sur la ligne commande.
-- Choix documentés :
--   * Commande vide impayée : subtotal = 0 et paid = 0 ne ferment PAS
--     à eux seuls (une ligne gratuite à 0 MRU ne ferme rien). Fermeture
--     seulement si paid > 0 couvre le total recalculé, OU si la
--     suppression de la dernière ligne laisse la commande sans aucune
--     ligne (toutes annulées, rien à payer, table libérée).
--   * Récap = marqueur STRICT de l'app (RECAP_NOTE_RE, lib/config.js) :
--     une note libre contenant « récap » reste une vraie commande
--     payable, seul le ticket de synthèse généré est refusé.
--   * Rejeu hors-ligne déjà dans l'état demandé (même statut, même
--     table, même serveuse, même note) : sans effet et sans refus,
--     même si la commande s'est fermée entre-temps — aucune
--     modification n'a lieu. Tout changement réel sur fermée/annulée
--     est refusé.
begin;

-- ------------------------------------------------- 1. fonctions internes
-- Signatures vérifiées dans les définitions actuelles :
--   place_order_core(uuid, jsonb, text, text, uuid, uuid, timestamptz,
--     boolean) — ridwane_fix_2026_12_20b.sql, 8 arguments (3 derniers
--     avec défaut). Le revoke du fix 20/20b ne visait que anon et
--     authenticated : le EXECUTE par défaut accordé à PUBLIC restait.
--   check_rate_limit(text, integer, interval) — 13_install_complet.sql,
--     où EXECUTE était accordé à anon et authenticated : n'importe qui
--     pouvait gonfler les compteurs et bloquer les commandes QR.
-- Les appelants SQL sont tous des fonctions security definer
-- (staff_place_order, client_place_order_secure,
-- client_place_online_order_secure) : ils exécutent avec les droits du
-- propriétaire, le revoke ne les affecte pas. Aucun appel RPC direct
-- depuis l'app. service_role garde son grant explicite sur
-- check_rate_limit.
revoke execute on function public.place_order_core(uuid, jsonb, text, text, uuid, uuid, timestamptz, boolean)
  from public, anon, authenticated;
revoke execute on function public.check_rate_limit(text, integer, interval)
  from public, anon, authenticated;

-- ------------------------------------------- 2. fermeture quand soldée
-- Bug fermé : order_items_close_settled tirait AVANT
-- order_items_recalc (ordre alphabétique) et lisait orders.subtotal
-- périmé. Ex. : produit impayé annulé après un paiement partiel, le
-- reste tombe à 0 mais paid < ancien subtotal, la commande ne se
-- fermait jamais. Ici la fonction recalcule le total depuis les
-- lignes, réécrit subtotal, et le trigger renommé en zz_ tire après
-- order_items_recalc (double garde, l'ordre ne compte plus).
create or replace function public.tg_close_when_settled() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_orders uuid[] := array[]::uuid[];
  v_order uuid;
  v_status public.order_status; v_closed timestamptz;
  v_total numeric; v_paid numeric; v_lines int;
begin
  if tg_op in ('UPDATE', 'DELETE') then v_orders := v_orders || old.order_id; end if;
  if tg_op in ('INSERT', 'UPDATE') then v_orders := v_orders || new.order_id; end if;
  -- Une ligne déplacée d'une commande à l'autre (UPDATE de order_id)
  -- recalculerait les deux ; ordre trié = pas d'interblocage.
  for v_order in select distinct x from unnest(v_orders) as x order by x loop
    select o.status, o.closed_at into v_status, v_closed
      from public.orders o where o.id = v_order for update;
    if v_status is null or v_status = 'annule' or v_closed is not null then
      continue; -- commande supprimée (cascade), annulée ou déjà fermée
    end if;
    select coalesce(sum(i.line_total), 0), count(*) into v_total, v_lines
      from public.order_items i where i.order_id = v_order;
    select coalesce(sum(p.amount), 0) into v_paid
      from public.payments p where p.order_id = v_order;
    update public.orders
       set subtotal = v_total,
           closed_at = case
             when v_paid > 0 and v_paid >= v_total then now()
             when tg_op = 'DELETE' and v_lines = 0 then now()
             else closed_at
           end
     where id = v_order;
  end loop;
  return null;
end $$;
drop trigger if exists order_items_close_settled on public.order_items;
drop trigger if exists order_items_zz_close_settled on public.order_items;
create trigger order_items_zz_close_settled after insert or update or delete on public.order_items
  for each row execute function public.tg_close_when_settled();

-- Même garde côté paiements : total recalculé depuis les lignes (pas
-- orders.subtotal, qui pourrait être périmé), jamais de fermeture
-- d'une commande annulée. paid > 0 toujours vrai ici (amount > 0).
create or replace function public.tg_close_when_paid() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_status public.order_status; v_closed timestamptz;
  v_total numeric; v_paid numeric;
begin
  select o.status, o.closed_at into v_status, v_closed
    from public.orders o where o.id = new.order_id for update;
  if v_status is null or v_status = 'annule' or v_closed is not null then
    return null;
  end if;
  select coalesce(sum(i.line_total), 0) into v_total
    from public.order_items i where i.order_id = new.order_id;
  select coalesce(sum(p.amount), 0) into v_paid
    from public.payments p where p.order_id = new.order_id;
  update public.orders
     set subtotal = v_total,
         closed_at = case when v_paid > 0 and v_paid >= v_total
                          then now() else closed_at end
   where id = new.order_id;
  return null;
end $$;
drop trigger if exists payments_close_order on public.payments;
create trigger payments_close_order after insert on public.payments
  for each row execute function public.tg_close_when_paid();

-- ------------------------------------------------------- 3. statut
-- Cuisine : attente/pret/servi (servi ajouté). Serveur : jamais
-- d'annulation (règle 20b conservée). Fermée ou annulée : personne ne
-- change le statut, admin/gérant compris (avant : un gérant pouvait
-- modifier le statut d'une commande fermée ou annulée). Rejeu du
-- même statut : sans effet, jamais refusé (idempotence hors-ligne).
create or replace function public.staff_set_status(p_order uuid, p_status public.order_status)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_status public.order_status; v_closed timestamptz;
  v_is_manager boolean; v_is_serveur boolean; v_is_cuisine boolean;
begin
  if p_status is null then
    raise exception 'Statut invalide' using errcode = '22023';
  end if;
  v_is_manager := public.has_role(array['admin','gerant']::public.staff_role[]);
  v_is_serveur := public.has_role(array['serveur']::public.staff_role[]);
  v_is_cuisine := public.has_role(array['cuisine']::public.staff_role[]);
  if not (v_is_manager or v_is_serveur
          or (v_is_cuisine and p_status in ('attente','pret','servi'))) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  select status, closed_at into v_status, v_closed
    from public.orders where id = p_order for update;
  if v_status is null then return; end if; -- déjà supprimée : rejeu sans effet
  if v_status = p_status then return; end if; -- déjà dans l'état demandé
  if v_status = 'annule' or v_closed is not null then
    raise exception 'Commande fermée ou annulée : statut non modifiable'
      using errcode = '22023';
  end if;
  if v_is_serveur and not v_is_manager and p_status = 'annule' then
    raise exception 'Non autorisé : seul un gérant ou un admin peut annuler une commande'
      using errcode = '42501';
  end if;
  update public.orders
     set status = p_status,
         closed_at = case when p_status = 'annule' then now() else closed_at end
   where id = p_order;
end $$;
revoke all on function public.staff_set_status(uuid, public.order_status) from public, anon;
grant execute on function public.staff_set_status(uuid, public.order_status) to authenticated;

-- ------------------------------------------------- 4. paiement par produit
-- Corps du fix 20b inchangé, garde ajoutée sous le verrou commande :
-- paiement refusé si la commande est fermée, annulée ou récap (avant :
-- une commande fermée restait payable, et un ticket récap resté ouvert
-- pouvait être encaissé comme une vente). Le rejeu idempotent par
-- client_ref reste AVANT la garde : un paiement déjà enregistré
-- renvoie son résultat stocké même si la commande s'est fermée depuis
-- (c'est ce paiement qui l'a fermée).
-- Verrous : client_ref (consultatif) -> commande (FOR UPDATE) -> lignes
-- (FOR UPDATE, triées par id). Deux paiements concurrents sur la même
-- commande se sérialisent ; les doublons d'une même ligne dans p_items
-- sont CUMULÉS avant validation (2+2 sur une ligne de 2 est refusé,
-- pas validé deux fois contre le même paid_qty).
create or replace function public.staff_pay_items(p_order uuid, p_items jsonb, p_payments jsonb, p_client_ref uuid default null)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_total numeric; v_paid numeric; v_left numeric;
  v_items_total numeric := 0;
  e jsonb; p jsonb; r record;
  v_price numeric; v_qty int; v_paid_qty int; v_pay numeric;
  v_pay_methods text[]; v_pay_remaining numeric[]; v_m text; v_k int; v_u int; v_methods text[];
  v_tw boolean[];
  v_existing_result jsonb;
  v_payment_ids uuid[] := array[]::uuid[];
  v_pid uuid;
  v_result jsonb;
  v_updated int;
  v_status public.order_status; v_closed timestamptz; v_note text;
begin
  -- Déduplication d'abord (renvoi après réponse perdue), sérialisée par
  -- client_ref : le second envoi attend, puis renvoie le résultat stocké.
  if p_client_ref is not null then
    perform pg_advisory_xact_lock(hashtext('offline_pay_' || p_client_ref::text));
    select result into v_existing_result from public.offline_payment_idempotency where client_ref = p_client_ref;
    if v_existing_result is not null then
      return v_existing_result;
    end if;
  end if;

  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Aucun produit sélectionné' using errcode = '22023';
  end if;
  if p_payments is null or jsonb_typeof(p_payments) <> 'array' or jsonb_array_length(p_payments) = 0 then
    raise exception 'Aucun moyen de paiement' using errcode = '22023';
  end if;
  -- Chaque entrée brute doit être valide AVANT cumul (un doublon à 0 ou
  -- négatif ne doit pas être masqué par le cumul).
  for e in select * from jsonb_array_elements(p_items) loop
    if (e->>'item_id') is null then
      raise exception 'Produit inconnu dans cette commande' using errcode = '22023';
    end if;
    if (e->>'qty')::int is null or (e->>'qty')::int < 1 then
      raise exception 'Quantité invalide' using errcode = '22023';
    end if;
  end loop;

  -- Verrou commande, puis lignes visées (ordre déterministe par id :
  -- pas d'interblocage entre paiements concurrents).
  select o.subtotal, o.status, o.closed_at, o.note
    into v_total, v_status, v_closed, v_note
    from public.orders o where o.id = p_order
    for update;
  if v_total is null then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;
  if v_status = 'annule' or v_closed is not null then
    raise exception 'Commande fermée ou annulée : paiement refusé' using errcode = '22023';
  end if;
  -- Marqueur récap STRICT, identique à RECAP_NOTE_RE (lib/config.js) :
  -- « Recap matin 7h-16h du 20/12/2026 - 12 commandes » (+ « (1/2) »).
  if btrim(coalesce(v_note, '')) ~
       '^Recap (matin 7h-16h|soir 16h-6h) du [0-9]{2}/[0-9]{2}/[0-9]{4} - [0-9]+ commandes( \([0-9]+/[0-9]+\))?$' then
    raise exception 'Commande récap : paiement refusé (ticket de synthèse, pas une vente)'
      using errcode = '22023';
  end if;
  perform 1 from public.order_items i
   where i.order_id = p_order
     and i.id in (select (x->>'item_id')::uuid from jsonb_array_elements(p_items) x)
   order by i.id
   for update;

  -- Valider les produits CUMULÉS par ligne et calculer leur total.
  for r in
    select (x->>'item_id')::uuid as item_id, sum((x->>'qty')::int)::int as qty
      from jsonb_array_elements(p_items) x
     group by (x->>'item_id')::uuid
     order by (x->>'item_id')::uuid
  loop
    select i.unit_price, i.qty, i.paid_qty into v_price, v_qty, v_paid_qty
      from public.order_items i where i.id = r.item_id and i.order_id = p_order;
    if v_price is null then
      raise exception 'Produit inconnu dans cette commande' using errcode = '22023';
    end if;
    if v_paid_qty + r.qty > v_qty then
      raise exception 'Produit déjà payé (quantité dépassée)' using errcode = '22023';
    end if;
    v_items_total := v_items_total + v_price * r.qty;
  end loop;

  -- Valider les moyens : la somme doit être égale au total des produits.
  v_pay := 0;
  for p in select * from jsonb_array_elements(p_payments) loop
    if (p->>'amount')::numeric is null or (p->>'amount')::numeric <= 0 then
      raise exception 'Montant invalide' using errcode = '22023';
    end if;
    if not exists (select 1 from pg_enum where enumlabel = (p->>'method') and enumtypid = 'public.payment_method'::regtype) then
      raise exception 'Moyen de paiement inconnu' using errcode = '22023';
    end if;
    v_pay := v_pay + (p->>'amount')::numeric;
  end loop;
  if abs(v_pay - v_items_total) > 0.01 then
    raise exception 'Le total des moyens (%) doit être égal au total des produits (%)', round(v_pay, 2), round(v_items_total, 2) using errcode = '22023';
  end if;

  v_pay_methods := array[]::text[];
  v_pay_remaining := array[]::numeric[];
  for p in select * from jsonb_array_elements(p_payments) loop
    v_pay_methods := v_pay_methods || (p->>'method');
    v_pay_remaining := v_pay_remaining || (p->>'amount')::numeric;
  end loop;

  -- Encaisser (un paiement par moyen ; reçu par celui qui est connecté).
  for p in select * from jsonb_array_elements(p_payments) loop
    insert into public.payments (order_id, amount, method, phone, received_by)
    values (p_order, round((p->>'amount')::numeric, 2), (p->>'method')::public.payment_method,
            nullif(btrim(coalesce(p->>'phone', '')), ''), (select auth.uid()))
    returning id into v_pid;
    v_payment_ids := v_payment_ids || v_pid;
  end loop;

  -- Marquer les quantités payées (lignes cumulées), moyen par unité.
  -- Garde paid_qty + qty <= qty dans l'UPDATE même, sous verrou.
  for r in
    select (x->>'item_id')::uuid as item_id, sum((x->>'qty')::int)::int as qty
      from jsonb_array_elements(p_items) x
     group by (x->>'item_id')::uuid
     order by (x->>'item_id')::uuid
  loop
    select i.unit_price into v_price
      from public.order_items i where i.id = r.item_id;
    v_methods := array[]::text[];
    v_tw := array[]::boolean[];
    for v_u in 1..r.qty loop
      v_m := null;
      for v_k in 1..array_length(v_pay_methods, 1) loop
        if v_pay_remaining[v_k] >= v_price - 0.01 then
          v_m := v_pay_methods[v_k];
          v_pay_remaining[v_k] := v_pay_remaining[v_k] - v_price;
          exit;
        end if;
      end loop;
      if v_m is null then
        v_m := v_pay_methods[1]; -- ne devrait pas arriver (sommes validées égales)
      end if;
      v_methods := v_methods || v_m;
      v_tw := v_tw || false; -- Ridwane : pas de forfait Importé
    end loop;
    update public.order_items
       set paid_qty = paid_qty + r.qty,
           paid_methods = paid_methods || v_methods,
           takeaway_flags = takeaway_flags || v_tw
     where id = r.item_id and order_id = p_order
       and paid_qty + r.qty <= qty;
    get diagnostics v_updated = row_count;
    if v_updated <> 1 then
      raise exception 'Produit déjà payé (quantité dépassée)' using errcode = '22023';
    end if;
  end loop;

  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.order_id = p_order;
  v_left := v_total - v_paid;
  v_result := jsonb_build_object('paid', v_paid, 'left', round(greatest(v_left, 0), 2));

  if p_client_ref is not null then
    insert into public.offline_payment_idempotency (client_ref, order_id, payment_ids, result)
    values (p_client_ref, p_order, v_payment_ids, v_result)
    on conflict (client_ref) do nothing;
  end if;

  return v_result;
end $$;
revoke all on function public.staff_pay_items(uuid,jsonb,jsonb,uuid) from public, anon;
grant execute on function public.staff_pay_items(uuid,jsonb,jsonb,uuid) to authenticated;

-- ------------------------------------------------- 5. changer de table
-- Avant : une commande fermée/annulée pouvait être déplacée, et la
-- cible était dite occupée par n'importe quelle commande ouverte,
-- même de l'autre période (matin resté ouvert bloquant le soir, alors
-- que matin et soir sur la même table sont deux commandes). Ici :
-- source fermée/annulée refusée, cible occupée seulement par une
-- commande ouverte de la MÊME période, et verrou consultatif sur la
-- table cible avec la même clé que place_order_core (table + début de
-- fenêtre de période) : un déplacement et une création/fusion sur la
-- cible, ou deux déplacements vers la cible sur la même période, se
-- sérialisent au lieu de créer deux commandes ouvertes même période.
-- La lecture « occupée » n'est pas FOR UPDATE : verrouiller la ligne
-- occupante interbloquerait un échange de tables (A->B pendant B->A) ;
-- le verrou consultatif suffit, et une cible libérée entre-temps donne
-- au pire un refus « occupée » à réessayer.
create or replace function public.staff_move_order(p_order uuid, p_table_code text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_target public.resto_tables;
  v_table uuid; v_status public.order_status; v_closed timestamptz;
  v_period text; v_opened timestamptz; v_hour int; v_start timestamptz;
  v_busy uuid;
begin
  if not public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  select * into v_target from public.resto_tables
   where code = upper(p_table_code) and is_active;
  if v_target.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;
  select o.table_id, o.status, o.closed_at, o.period, o.opened_at
    into v_table, v_status, v_closed, v_period, v_opened
    from public.orders o where o.id = p_order for update;
  if v_table is null then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;
  if v_table = v_target.id then return; end if; -- rejeu : déjà sur cette table
  if v_status = 'annule' or v_closed is not null then
    raise exception 'Commande fermée ou annulée : déplacement refusé'
      using errcode = '22023';
  end if;
  -- Début de fenêtre de la période de la commande, comme
  -- place_order_core : matin [2h, 16h), soir [16h, 2h) heure UTC.
  v_hour := extract(hour from v_opened at time zone 'UTC')::int;
  if v_period = 'soir' then
    v_start := date_trunc('day', v_opened at time zone 'UTC') + interval '16 hours';
    if v_hour < 2 then v_start := v_start - interval '1 day'; end if;
  else
    v_start := date_trunc('day', v_opened at time zone 'UTC') + interval '2 hours';
  end if;
  v_start := v_start at time zone 'UTC';
  perform pg_advisory_xact_lock(
    hashtext('ridwane_order_' || v_target.id::text || '_' || v_start::text));
  select o.id into v_busy from public.orders o
   where o.table_id = v_target.id and o.period = v_period
     and o.status <> 'annule' and o.closed_at is null and o.id <> p_order
   limit 1;
  if v_busy is not null then
    raise exception 'La table % a déjà une commande en cours sur la même période (%)',
      v_target.label, v_period using errcode = '22023';
  end if;
  update public.orders set table_id = v_target.id
   where id = p_order and status <> 'annule' and closed_at is null;
end $$;
revoke all on function public.staff_move_order(uuid, text) from public, anon;
grant execute on function public.staff_move_order(uuid, text) to authenticated;

-- --------------------------------- 6. serveuse / description : pas fermée
-- Avant : seule l'annulée était refusée, une commande fermée (soldée)
-- pouvait encore changer de serveuse ou de description, faussant les
-- récaps par serveuse après coup. Verrou sur la ligne commande : la
-- garde tient même si un paiement ferme la commande en parallèle.
create or replace function public.staff_reassign_order(p_order uuid, p_by uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_name text; v_role text;
  v_status public.order_status; v_closed timestamptz; v_current uuid;
begin
  -- Seuls l'admin, le gérant et le compte partagé « Serveur » réassignent.
  if not (
    public.has_role(array['admin', 'gerant']::public.staff_role[])
    or (
      public.has_role(array['serveur']::public.staff_role[])
      and exists (select 1 from public.staff s where s.id = auth.uid() and s.full_name = 'Serveur')
    )
  ) then
    raise exception 'Non autorisé : seul l''admin, le gérant ou le compte Serveur peut changer la serveuse d''une commande' using errcode = '42501';
  end if;

  if not exists (select 1 from public.staff s where s.id = p_by and s.is_active and s.role = 'serveur') then
    raise exception 'Serveuse inconnue ou inactive' using errcode = '22023';
  end if;

  select o.status, o.closed_at, o.created_by
    into v_status, v_closed, v_current
    from public.orders o where o.id = p_order for update;
  if v_status is null then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;
  if v_current = p_by then return; end if; -- rejeu : déjà cette serveuse
  if v_status = 'annule' or v_closed is not null then
    raise exception 'Commande fermée ou annulée : serveuse non modifiable'
      using errcode = '22023';
  end if;

  select s.full_name, s.role::text into v_name, v_role from public.staff s where s.id = p_by;

  update public.orders set created_by = p_by
   where id = p_order and status <> 'annule' and closed_at is null;
  update public.order_tickets set by_name = v_name, by_role = v_role where order_id = p_order;
end $$;
revoke all on function public.staff_reassign_order(uuid, uuid) from public, anon;
grant execute on function public.staff_reassign_order(uuid, uuid) to authenticated;

create or replace function public.staff_set_order_note(p_order uuid, p_note text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_note text; v_current text;
  v_status public.order_status; v_closed timestamptz;
begin
  -- Seuls l'admin, le gérant et le compte partagé « Serveur » modifient
  -- une commande (même règle que staff_reassign_order).
  if not (
    public.has_role(array['admin', 'gerant']::public.staff_role[])
    or (
      public.has_role(array['serveur']::public.staff_role[])
      and exists (select 1 from public.staff s where s.id = auth.uid() and s.full_name = 'Serveur')
    )
  ) then
    raise exception 'Non autorisé : seul l''admin, le gérant ou le compte Serveur peut changer la description d''une commande' using errcode = '42501';
  end if;

  select o.status, o.closed_at, o.note
    into v_status, v_closed, v_current
    from public.orders o where o.id = p_order for update;
  if v_status is null then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;

  v_note := nullif(btrim(coalesce(p_note, '')), '');
  if v_note is not null and char_length(v_note) > 300 then
    raise exception 'Description trop longue (300 caractères maximum)' using errcode = '22023';
  end if;
  if v_note is not distinct from v_current then return; end if; -- rejeu
  if v_status = 'annule' or v_closed is not null then
    raise exception 'Commande fermée ou annulée : description non modifiable'
      using errcode = '22023';
  end if;

  update public.orders set note = v_note
   where id = p_order and status <> 'annule' and closed_at is null;
end $$;
revoke all on function public.staff_set_order_note(uuid, text) from public, anon;
grant execute on function public.staff_set_order_note(uuid, text) to authenticated;

commit;
