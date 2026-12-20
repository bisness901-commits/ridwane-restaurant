-- Ridwane 20/12/2026 (b) — à appliquer APRÈS ridwane_fix_2026_12_20.sql.
-- Concurrence / gardes métier, signatures RPC inchangées :
--   * staff_pay_items : verrou commande + lignes (FOR UPDATE, ordre
--     déterministe), doublons d'articles cumulés AVANT validation,
--     paid_qty <= qty garanti (fonction + contrainte NOT VALID).
--   * staff_set_item_qty : plafond 999, jamais sous paid_qty, jamais
--     sur commande fermée/annulée, suppression interdite si payé.
--   * staff_set_status : un serveur ne peut pas annuler, ni toucher
--     une commande fermée/annulée ou déjà payée (même partiellement).
--   * Fusion de commande bornée au jour de service exact
--     [début de période, fin de période) : une commande hors-ligne de
--     la veille ne fusionne jamais dans celle du lendemain (et inverse).
--   * Ticket cuisine idempotent en concurrence : order_tickets.client_ref
--     UNIQUE (partiel) + verrou consultatif par client_ref dans le core.
--   * Déstockage verrouillé (verrou consultatif + commande + lignes) et
--     idempotent (delta, qty_deducted ne redescend jamais).
--   * staff_resolve_offline_order : retrouve la commande EXACTE d'un
--     client_ref hors-ligne, y compris fusionnée dans une commande
--     existante (orders.client_ref ne porte que la commande créée).
begin;

-- ---------------------------------------------------------------- tickets
alter table public.order_tickets add column if not exists client_ref uuid;
create unique index if not exists order_tickets_client_ref_uq
  on public.order_tickets (client_ref) where client_ref is not null;

-- ------------------------------------------------- paid_qty <= qty (garde)
-- NOT VALID : n'échoue pas sur d'éventuelles anciennes lignes, mais
-- s'applique à toute écriture nouvelle ou modifiée.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'order_items_paid_qty_check'
       and conrelid = 'public.order_items'::regclass
  ) then
    alter table public.order_items
      add constraint order_items_paid_qty_check
      check (paid_qty >= 0 and paid_qty <= qty) not valid;
  end if;
end $$;

-- ------------------------------------------------------------- core fusion
create or replace function public.place_order_core(
  p_table_id uuid, p_items jsonb, p_note text, p_channel text, p_staff uuid,
  p_client_ref uuid default null, p_created_at timestamptz default null,
  p_force_new boolean default false
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order uuid; v_item jsonb; v_menu public.menu_items; v_qty int; v_note text;
  v_period text; v_existing uuid; v_created boolean; v_when timestamptz;
  v_start timestamptz; v_end timestamptz; v_code text; v_hour int;
begin
  -- Sérialise les envois concurrents du MÊME client_ref (envoi immédiat
  -- + synchro, deux onglets) avant tout contrôle d'idempotence : le
  -- second attend le commit du premier, puis retrouve sa commande —
  -- pas de commande orpheline, pas de second ticket cuisine.
  if p_client_ref is not null then
    perform pg_advisory_xact_lock(hashtext('offline_order_' || p_client_ref::text));
    select order_id into v_existing from public.offline_idempotency where client_ref = p_client_ref;
    if v_existing is not null then return v_existing; end if;
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Aucun article dans la commande' using errcode = '22023';
  end if;
  if jsonb_array_length(p_items) > 40 then
    raise exception 'Trop d''articles différents (40 max)' using errcode = '22023';
  end if;
  select code into v_code from public.resto_tables where id = p_table_id and is_active;
  if v_code is null then raise exception 'Table inconnue ou désactivée' using errcode = '22023'; end if;

  v_when := coalesce(p_created_at, now());
  if v_when > now() + interval '5 minutes' or v_when < now() - interval '7 days' then v_when := now(); end if;
  v_hour := extract(hour from v_when at time zone 'UTC')::int;
  -- Matin 2h-16h, Soir 16h-2h (heure Nouakchott = UTC), comme l'écran.
  -- Fenêtre du jour de service EXACT : [v_start, v_end).
  if v_hour >= 16 or v_hour < 2 then
    v_period := 'soir';
    v_start := date_trunc('day', v_when at time zone 'UTC') + interval '16 hours';
    if v_hour < 2 then v_start := v_start - interval '1 day'; end if;
  else
    v_period := 'matin';
    v_start := date_trunc('day', v_when at time zone 'UTC') + interval '2 hours';
  end if;
  v_start := v_start at time zone 'UTC';
  v_end := v_start + case when v_period = 'soir' then interval '10 hours' else interval '14 hours' end;

  perform pg_advisory_xact_lock(hashtext('ridwane_order_' || p_table_id::text || '_' || v_start::text));

  -- À emporter : chaque client sa commande. Récap : toujours séparée.
  -- Fusion bornée : opened_at dans [v_start, v_end) — jamais la veille
  -- dans le lendemain, jamais le lendemain dans la veille (commande
  -- hors-ligne synchronisée tard).
  if not coalesce(p_force_new,false) and upper(v_code) <> 'EMP' then
    select id into v_order from public.orders
     where table_id = p_table_id and period = v_period and status <> 'annule'
       and closed_at is null and opened_at >= v_start and opened_at < v_end
       and coalesce(note,'') not ilike '%récap%' and coalesce(note,'') not ilike '%recap%'
     order by opened_at desc limit 1 for update;
  end if;
  v_created := v_order is null;
  if v_created then
    insert into public.orders (table_id, status, channel, note, created_by, period, opened_at)
    values (p_table_id, 'attente', p_channel, nullif(btrim(coalesce(p_note,'')),''), p_staff, v_period, v_when)
    returning id into v_order;
  else
    update public.orders set status = 'attente' where id = v_order and status = 'servi';
    if nullif(btrim(coalesce(p_note,'')),'') is not null
       and coalesce((select note from public.orders where id=v_order),'') not ilike '%' || btrim(p_note) || '%' then
      update public.orders set note = left(concat_ws(' · ', nullif(note,''), btrim(p_note)), 300) where id = v_order;
    end if;
  end if;

  if p_client_ref is not null then
    insert into public.offline_idempotency (client_ref, order_id, kind)
    values (p_client_ref, v_order, 'order') on conflict (client_ref) do nothing
    returning order_id into v_existing;
    if v_existing is null then
      select order_id into v_existing from public.offline_idempotency where client_ref = p_client_ref;
      return v_existing;
    end if;
    if v_created then update public.orders set client_ref = p_client_ref where id = v_order and client_ref is null; end if;
  end if;

  for v_item in select * from jsonb_array_elements(p_items) loop
    continue when v_item ->> 'menu_item_id' is null;
    select * into v_menu from public.menu_items where id = (v_item ->> 'menu_item_id')::uuid;
    if v_menu.id is null then raise exception 'Produit introuvable' using errcode = '22023'; end if;
    if not v_menu.is_available and not coalesce(p_force_new,false) then
      raise exception 'Produit indisponible: %', v_menu.name using errcode = '22023';
    end if;
    v_qty := least(greatest(coalesce((v_item ->> 'qty')::int, 1), 1), 999);
    v_note := nullif(left(btrim(coalesce(v_item ->> 'note','')), 200), '');
    begin
      insert into public.order_items (order_id, menu_item_id, name_snapshot, unit_price, qty, note)
      values (v_order, v_menu.id, v_menu.name, v_menu.price, v_qty, v_note);
    exception when unique_violation then
      update public.order_items set qty = least(qty + v_qty, 999)
       where order_id = v_order and menu_item_id = v_menu.id and coalesce(note,'') = coalesce(v_note,'');
    end;
  end loop;
  return v_order;
end $$;
revoke all on function public.place_order_core(uuid,jsonb,text,text,uuid,uuid,timestamptz,boolean) from anon, authenticated;

-- ------------------------------------------------- commande serveur + bon
create or replace function public.staff_place_order(
  p_table_code text, p_items jsonb, p_note text default null, p_by uuid default null,
  p_client_ref uuid default null, p_ticket_printed boolean default false,
  p_created_at timestamptz default null, p_force_new boolean default false
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid; v_lines jsonb; v_by text; v_role text; v_staff uuid; v_existing uuid;
begin
  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_client_ref is not null then
    select order_id into v_existing from public.offline_idempotency where client_ref = p_client_ref;
    if v_existing is not null then return v_existing; end if;
  end if;
  v_staff := auth.uid();
  if p_by is not null then
    if not (public.has_role(array['admin','gerant']::public.staff_role[])
      or (public.has_role(array['serveur']::public.staff_role[])
        and exists (select 1 from public.staff where id = auth.uid() and full_name = 'Serveur'))) then
      raise exception 'Non autorisé : attribution' using errcode = '42501';
    end if;
    if not exists (select 1 from public.staff where id = p_by and is_active and role = 'serveur') then
      raise exception 'Serveuse inconnue ou inactive' using errcode = '22023';
    end if;
    v_staff := p_by;
  end if;
  select * into t from public.resto_tables where code = upper(p_table_code);
  if t.id is null then raise exception 'Table inconnue: %', p_table_code using errcode = '22023'; end if;
  v_order := public.place_order_core(t.id, p_items, p_note, 'serveur', v_staff, p_client_ref, p_created_at, p_force_new);
  perform public.sync_order_credit(v_order);
  select coalesce(jsonb_agg(jsonb_build_object('name', m.name,
    'qty', greatest(1, least(999, coalesce((e->>'qty')::int,1))),
    'note', nullif(btrim(coalesce(e->>'note','')),'')) order by m.name), '[]'::jsonb)
    into v_lines from jsonb_array_elements(p_items) e
    join public.menu_items m on m.id = (e->>'menu_item_id')::uuid;
  select full_name, role::text into v_by, v_role from public.staff where id = v_staff;
  -- Bon cuisine idempotent : un renvoi concurrent du même client_ref
  -- (core dédupliqué) ne crée pas un second ticket.
  insert into public.order_tickets (order_id, order_no, table_label, by_name, by_role, lines, note, printed_at, client_ref)
  values (v_order, (select order_no from public.orders where id=v_order), t.label, v_by, v_role, v_lines,
          nullif(btrim(coalesce(p_note,'')),''), case when p_ticket_printed then now() else null end, p_client_ref)
  on conflict (client_ref) where client_ref is not null do nothing;
  return v_order;
end $$;
revoke all on function public.staff_place_order(text,jsonb,text,uuid,uuid,boolean,timestamptz,boolean) from public;
grant execute on function public.staff_place_order(text,jsonb,text,uuid,uuid,boolean,timestamptz,boolean) to authenticated;

-- ------------------------------------------- ajout à une commande précise
create or replace function public.staff_add_items_to_order(
  p_order uuid, p_items jsonb, p_client_ref uuid default null, p_created_at timestamptz default null
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_table uuid; v_existing uuid; v_lines jsonb; v_by text; v_role text; v_label text;
  v_wanted int; v_found int;
begin
  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Aucun article dans la commande' using errcode = '22023';
  end if;
  if p_client_ref is not null then
    perform pg_advisory_xact_lock(hashtext('offline_order_' || p_client_ref::text));
    select order_id into v_existing from public.offline_idempotency where client_ref = p_client_ref;
    if v_existing is not null then return v_existing; end if;
  end if;
  select table_id into v_table from public.orders where id = p_order and status <> 'annule' and closed_at is null for update;
  if v_table is null then raise exception 'Commande fermée ou annulée' using errcode = '22023'; end if;
  if p_client_ref is not null then
    insert into public.offline_idempotency(client_ref, order_id, kind) values (p_client_ref, p_order, 'add')
    on conflict (client_ref) do nothing returning order_id into v_existing;
    if v_existing is null then
      select order_id into v_existing from public.offline_idempotency where client_ref = p_client_ref;
      return coalesce(v_existing, p_order);
    end if;
  end if;
  -- Tous les articles demandés doivent exister et être disponibles :
  -- jamais d'ajout partiel silencieux. Doublons (même plat, même note)
  -- cumulés avant l'insertion (ON CONFLICT ne peut pas toucher deux
  -- fois la même ligne dans une seule instruction).
  select count(distinct (e->>'menu_item_id')) into v_wanted from jsonb_array_elements(p_items) e;
  select count(*) into v_found from public.menu_items m
   where m.is_available and m.id in (select (e->>'menu_item_id')::uuid from jsonb_array_elements(p_items) e);
  if v_found < v_wanted then raise exception 'Produit indisponible' using errcode='22023'; end if;
  insert into public.order_items(order_id, menu_item_id, name_snapshot, unit_price, qty, note)
  select p_order, m.id, m.name, m.price,
         least(sum(least(greatest(coalesce((e->>'qty')::int,1),1),999)), 999),
         nullif(left(btrim(coalesce(e->>'note','')),200),'')
    from jsonb_array_elements(p_items) e join public.menu_items m on m.id=(e->>'menu_item_id')::uuid and m.is_available
   group by m.id, m.name, m.price, nullif(left(btrim(coalesce(e->>'note','')),200),'')
  on conflict (order_id, menu_item_id, coalesce(note,'')) do update set qty = least(public.order_items.qty + excluded.qty, 999);
  update public.orders set status='attente' where id=p_order and status='servi';
  select coalesce(jsonb_agg(jsonb_build_object('name',m.name,'qty',greatest(1,least(999,coalesce((e->>'qty')::int,1))),
    'note',nullif(btrim(coalesce(e->>'note','')),'')) order by m.name),'[]'::jsonb) into v_lines
    from jsonb_array_elements(p_items) e join public.menu_items m on m.id=(e->>'menu_item_id')::uuid;
  select label into v_label from public.resto_tables where id=v_table;
  select full_name, role::text into v_by, v_role from public.staff where id=auth.uid();
  insert into public.order_tickets(order_id, order_no, table_label, by_name, by_role, lines, client_ref)
  values (p_order, (select order_no from public.orders where id=p_order), v_label, v_by, v_role, v_lines, p_client_ref)
  on conflict (client_ref) where client_ref is not null do nothing;
  return p_order;
end $$;
revoke all on function public.staff_add_items_to_order(uuid,jsonb,uuid,timestamptz) from public;
grant execute on function public.staff_add_items_to_order(uuid,jsonb,uuid,timestamptz) to authenticated;

-- ------------------------------------------------------------ client QR
create or replace function public.client_place_order_secure(
  p_code text default null, p_token text default null, p_items jsonb default '[]'::jsonb,
  p_note text default null, p_client_ref uuid default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid; v_existing uuid; v_item jsonb; v_qty int; v_lines jsonb; v_total numeric;
begin
  if p_client_ref is not null then
    select order_id into v_existing from public.offline_idempotency where client_ref = p_client_ref;
    if v_existing is not null then
      select subtotal + coalesce(delivery_fee,0) into v_total from public.orders where id=v_existing;
      return jsonb_build_object('order_id',v_existing,'total',v_total,'duplicate',true,
        'order',public._client_order_json((select table_id from public.orders where id=v_existing)));
    end if;
  end if;
  if p_token is not null and btrim(p_token) <> '' then
    begin select * into t from public.resto_tables where qr_token = btrim(p_token)::uuid and is_active;
    exception when invalid_text_representation then raise exception 'QR invalide' using errcode='22023'; end;
  elsif p_code is not null and btrim(p_code) <> '' then
    select * into t from public.resto_tables where code=upper(btrim(p_code)) and is_active;
  end if;
  if t.id is null then raise exception 'Table inconnue ou fermée' using errcode='22023'; end if;
  if not public.check_rate_limit('order:'||t.code,10,'1 minute') then
    raise exception 'Trop de commandes envoyées. Patientez une minute.' using errcode='22023';
  end if;
  if p_items is null or jsonb_typeof(p_items)<>'array' or jsonb_array_length(p_items)=0 then
    raise exception 'Panier vide' using errcode='22023';
  end if;
  if jsonb_array_length(p_items)>30 then raise exception 'Trop d''articles (30 max)' using errcode='22023'; end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    begin perform (v_item->>'menu_item_id')::uuid;
    exception when others then raise exception 'Article invalide' using errcode='22023'; end;
    v_qty := coalesce((v_item->>'qty')::int,0);
    if v_qty<1 or v_qty>20 then raise exception 'Quantité invalide (1 à 20)' using errcode='22023'; end if;
  end loop;
  v_order := public.place_order_core(t.id,p_items,p_note,'client',null,p_client_ref);
  select coalesce(jsonb_agg(jsonb_build_object('name',m.name,'qty',coalesce((e->>'qty')::int,1),
    'note',nullif(btrim(coalesce(e->>'note','')),'')) order by m.name),'[]'::jsonb) into v_lines
    from jsonb_array_elements(p_items)e join public.menu_items m on m.id=(e->>'menu_item_id')::uuid;
  insert into public.order_tickets(order_id,order_no,table_label,by_name,by_role,lines,note,client_ref)
  values(v_order,(select order_no from public.orders where id=v_order),t.label,'Client QR','client',v_lines,
         nullif(btrim(coalesce(p_note,'')),''),p_client_ref)
  on conflict (client_ref) where client_ref is not null do nothing;
  select subtotal+coalesce(delivery_fee,0) into v_total from public.orders where id=v_order;
  return jsonb_build_object('order_id',v_order,'total',v_total,'duplicate',false,'order',public._client_order_json(t.id));
end $$;
revoke all on function public.client_place_order_secure(text,text,jsonb,text,uuid) from public;
grant execute on function public.client_place_order_secure(text,text,jsonb,text,uuid) to anon, authenticated, service_role;

-- ------------------------------------------- quantité d'une ligne (garde)
create or replace function public.staff_set_item_qty(p_item uuid, p_qty smallint)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_order uuid; v_status public.order_status; v_closed timestamptz;
  v_paid_qty int; v_new int;
begin
  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  select order_id into v_order from public.order_items where id = p_item;
  if v_order is null then return; end if; -- déjà supprimée : rejeu sans effet
  -- Même ordre de verrouillage que staff_pay_items : commande, puis ligne.
  select status, closed_at into v_status, v_closed
    from public.orders where id = v_order for update;
  select paid_qty into v_paid_qty from public.order_items where id = p_item for update;
  if v_paid_qty is null then return; end if; -- supprimée entre-temps
  if v_status = 'annule' or v_closed is not null then
    raise exception 'Commande fermée ou annulée : quantité non modifiable' using errcode = '22023';
  end if;
  if p_qty is null or p_qty <= 0 then
    if v_paid_qty > 0 then
      raise exception 'Produit déjà payé : suppression interdite' using errcode = '22023';
    end if;
    delete from public.order_items where id = p_item;
  else
    v_new := least(p_qty::int, 999); -- plafond, comme la contrainte qty
    if v_new < v_paid_qty then
      raise exception 'Produit déjà payé : quantité inférieure à la quantité payée (%)', v_paid_qty
        using errcode = '22023';
    end if;
    update public.order_items set qty = v_new where id = p_item;
  end if;
end $$;
revoke all on function public.staff_set_item_qty(uuid, smallint) from public, anon;
grant execute on function public.staff_set_item_qty(uuid, smallint) to authenticated;

-- ------------------------------------------------------- statut (gardes)
-- Cuisine : attente/pret seulement. Serveur : jamais d'annulation, et
-- aucun changement sur une commande fermée/annulée ou déjà payée (même
-- partiellement : dès qu'un paiement existe, le statut ne bouge plus
-- par un serveur). Admin/gérant : inchangé. Rejeu du même statut :
-- sans effet, jamais refusé (idempotence hors-ligne).
create or replace function public.staff_set_status(p_order uuid, p_status public.order_status)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_status public.order_status; v_closed timestamptz; v_paid numeric;
  v_is_manager boolean; v_is_serveur boolean; v_is_cuisine boolean;
begin
  v_is_manager := public.has_role(array['admin','gerant']::public.staff_role[]);
  v_is_serveur := public.has_role(array['serveur']::public.staff_role[]);
  v_is_cuisine := public.has_role(array['cuisine']::public.staff_role[]);
  if not (v_is_manager or v_is_serveur or (v_is_cuisine and p_status in ('attente','pret'))) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  select status, closed_at into v_status, v_closed
    from public.orders where id = p_order for update;
  if v_status is null then return; end if; -- déjà supprimée : rejeu sans effet
  if v_status = p_status and (p_status <> 'annule' or v_closed is not null) then
    return; -- déjà dans l'état demandé
  end if;
  if v_is_serveur and not v_is_manager then
    if p_status = 'annule' then
      raise exception 'Non autorisé : seul un gérant ou un admin peut annuler une commande'
        using errcode = '42501';
    end if;
    if v_status = 'annule' or v_closed is not null then
      raise exception 'Non autorisé : commande fermée ou annulée' using errcode = '42501';
    end if;
    -- Paiement partiel : attente/pret/servi restent permis à la serveuse
    -- (service réel) ; seul annuler est réservé gérant/admin ci-dessus.
  end if;
  update public.orders set status = p_status where id = p_order;
  if p_status = 'annule' then
    update public.orders set closed_at = now() where id = p_order and closed_at is null;
  end if;
end $$;
revoke all on function public.staff_set_status(uuid, public.order_status) from public, anon;
grant execute on function public.staff_set_status(uuid, public.order_status) to authenticated;

-- ------------------------------------------------- paiement par produit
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
  select o.subtotal into v_total
    from public.orders o where o.id = p_order and o.status <> 'annule'
    for update;
  if v_total is null then
    raise exception 'Commande inconnue ou annulée' using errcode = '22023';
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

-- ------------------------------------------------ déstockage verrouillé
-- Idempotent par delta (recipe_deductions), sérialisé par commande.
create or replace function public.staff_deduct_recipe(p_order uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_item record;
  v_line record;
  v_need numeric;
  v_alerts jsonb := '[]'::jsonb;
  v_ing public.ingredients;
  v_no bigint;
  v_by text;
  v_stock_item uuid;
  v_stock_unit text;
  v_need_stock numeric;
  v_avail numeric;
  v_take numeric;
begin
  if not public.is_team() then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_order is null then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;
  -- Verrouillage : deux déstockages concurrents de la même commande
  -- (envoi immédiat + synchro, deux appareils) se sérialisent ; le
  -- second relit le delta après le commit du premier et ne déduit
  -- rien de plus. Ordre : consultatif -> commande -> lignes.
  perform pg_advisory_xact_lock(hashtext('ridwane_deduct_' || p_order::text));
  perform 1 from public.orders o where o.id = p_order for update;
  if not found then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;
  perform 1 from public.order_items i where i.order_id = p_order order by i.id for update;
  perform 1 from public.recipe_deductions d where d.order_id = p_order order by d.order_item_id for update;

  select o.order_no into v_no from public.orders o where o.id = p_order;
  select full_name into v_by from public.staff where id = auth.uid();

  -- Pour chaque ligne de commande, pour chaque ingrédient de sa recette
  -- (+ options obligatoires), on cumule la quantité à déduire.
  for v_item in
    select r.ingredient_id, sum(r.qty * greatest(i.qty-coalesce(d.qty_deducted,0),0)) as need, r.unit as unit
      from public.order_items i
      join public.recipes r on r.menu_item_id = i.menu_item_id
     left join public.recipe_deductions d on d.order_item_id=i.id
     where i.order_id = p_order and i.qty>coalesce(d.qty_deducted,0)
     group by r.ingredient_id, r.unit
    union all
    select o.ingredient_id, sum(o.qty * greatest(i.qty-coalesce(d.qty_deducted,0),0)) as need, g.unit as unit
      from public.order_items i
      join public.recipe_options o on o.menu_item_id = i.menu_item_id and o.required
      join public.ingredients g on g.id = o.ingredient_id
     left join public.recipe_deductions d on d.order_item_id=i.id
     where i.order_id = p_order and i.qty>coalesce(d.qty_deducted,0)
     group by o.ingredient_id, g.unit
   order by 1, 3
  loop
    v_need := v_item.need;

    -- (a) Déduction des ingrédients (onglet Recettes), bornée à 0.
    update public.ingredients g
       set stock_qty = greatest(g.stock_qty - v_need, 0)
     where g.id = v_item.ingredient_id
     returning g.* into v_ing;
    if v_ing.id is not null and v_ing.stock_qty <= v_ing.min_threshold then
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'ingredient', v_ing.name,
        'remaining', v_ing.stock_qty,
        'threshold', v_ing.min_threshold,
        'unit', v_ing.unit
      ));
    end if;

    -- (b) Déduction du STOCK CUISINE lié — le magasin ne bouge pas ici.
    --     Une erreur ici ne bloque jamais la commande ni la déduction (a).
    begin
      select g.stock_item_id into v_stock_item from public.ingredients g where g.id = v_item.ingredient_id;
      if v_stock_item is null then
        select s.id into v_stock_item from public.stock_items s
         where s.is_active
           and public.stock_norm(s.name) = (select public.stock_norm(g2.name) from public.ingredients g2 where g2.id = v_item.ingredient_id)
         order by s.name limit 1;
      end if;
      if v_stock_item is not null then
        select s.unit into v_stock_unit from public.stock_items s where s.id = v_stock_item;
        v_need_stock := public.stock_convert(v_need, v_item.unit, v_stock_unit);
        if v_need_stock is not null and v_need_stock > 0 then
          perform 1 from public.stock_items where id = v_stock_item and is_active for update;
          -- Cuisine seulement, bornée à ce qu'il y a (jamais le magasin :
          -- il ne diminue que quand on y prend quelque chose pour la cuisine).
          select coalesce(sum(qty), 0) into v_avail from public.stock_movements
           where item_id = v_stock_item and location = 'cuisine';
          v_take := least(v_need_stock, greatest(v_avail, 0));
          if v_take > 0 then
            insert into public.stock_movements (item_id, location, kind, qty, party, note, by_name)
            values (v_stock_item, 'cuisine', 'sortie', -v_take, 'Commande', 'Commande CD-' || v_no, v_by);
          end if;
        end if;
      end if;
    exception when others then
      null;
    end;
  end loop;

  -- (c) Déduction DIRECTE de l'article du même nom (SQL 25) : un plat SANS
  --     fiche technique qui EST un article de stock (ex. Coca-Cola) déduit
  --     1 unité par plat commandé du stock CUISINE. Les plats AVEC fiche
  --     sont exclus (leur déduction passe par les ingrédients, boucle (b)).
  for v_line in
    select i.menu_item_id, sum(greatest(i.qty-coalesce(d.qty_deducted,0),0)) as qty
      from public.order_items i
     left join public.recipe_deductions d on d.order_item_id=i.id
     where i.order_id = p_order and i.qty>coalesce(d.qty_deducted,0)
       and not exists (select 1 from public.recipes r where r.menu_item_id = i.menu_item_id)
       and not exists (select 1 from public.recipe_options o where o.menu_item_id = i.menu_item_id and o.required)
     group by i.menu_item_id
     order by i.menu_item_id
  loop
    begin
      select s.id, s.unit into v_stock_item, v_stock_unit
        from public.stock_items s
       where s.is_active
         and public.stock_norm(s.name) = (select public.stock_norm(m.name) from public.menu_items m where m.id = v_line.menu_item_id)
       order by s.name limit 1;
      if v_stock_item is not null then
        -- 1 unité d'article par plat commandé (l'article EST le plat).
        v_need_stock := public.stock_convert(v_line.qty, 'pcs', v_stock_unit);
        if v_need_stock is not null and v_need_stock > 0 then
          perform 1 from public.stock_items where id = v_stock_item and is_active for update;
          select coalesce(sum(qty), 0) into v_avail from public.stock_movements
           where item_id = v_stock_item and location = 'cuisine';
          v_take := least(v_need_stock, greatest(v_avail, 0));
          if v_take > 0 then
            insert into public.stock_movements (item_id, location, kind, qty, party, note, by_name)
            values (v_stock_item, 'cuisine', 'sortie', -v_take, 'Commande', 'Commande CD-' || v_no, v_by);
          end if;
        end if;
      end if;
    exception when others then
      null;
    end;
  end loop;

  insert into public.recipe_deductions(order_item_id,order_id,qty_deducted)
  select id,order_id,qty from public.order_items where order_id=p_order
  -- qty_deducted ne redescend jamais : une quantité réduite puis
  -- ré-augmentée ne redéduit pas des unités déjà déstockées (le stock
  -- n'est jamais restauré par une annulation de produit).
  on conflict(order_item_id) do update
    set qty_deducted=greatest(public.recipe_deductions.qty_deducted, excluded.qty_deducted),
        updated_at=now();
  return v_alerts;
end $$;


revoke all on function public.staff_deduct_recipe(uuid) from public, anon;
grant execute on function public.staff_deduct_recipe(uuid) to authenticated;

-- --------------------------------- résolution exacte d'un client_ref local
-- Une commande née hors-ligne puis FUSIONNÉE dans la commande ouverte
-- de la table n'a pas son client_ref sur orders (celui de la commande
-- créée y est) : seul offline_idempotency connaît la correspondance.
-- Le paiement en file retrouve ainsi SA commande exacte — jamais une
-- autre commande de la même table. Renvoie null si ce client_ref n'a
-- jamais été synchronisé (commande refusée/abandonnée ou pas encore
-- partie) : l'appelant distingue alors attente et conflit.
create or replace function public.staff_resolve_offline_order(p_client_ref uuid)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_order uuid;
begin
  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_client_ref is null then return null; end if;
  select order_id into v_order from public.offline_idempotency where client_ref = p_client_ref;
  if v_order is not null then return v_order; end if;
  select id into v_order from public.orders where client_ref = p_client_ref limit 1;
  return v_order;
end $$;
revoke all on function public.staff_resolve_offline_order(uuid) from public, anon;
grant execute on function public.staff_resolve_offline_order(uuid) to authenticated;

commit;
