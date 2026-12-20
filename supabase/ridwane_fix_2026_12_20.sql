-- Ridwane 20/12/2026 — audit complet : période 16h, fusion par service,
-- À emporter séparé, bon cuisine QR, idempotence fusion, plafond qty,
-- fermeture après annulation, clear_stock, recette atomique, déstockage delta.
begin;

alter table public.order_items drop constraint if exists order_items_qty_check;
alter table public.order_items add constraint order_items_qty_check check (qty between 1 and 999);
drop index if exists public.orders_one_open_per_table;
drop index if exists public.orders_one_open_per_table_period;

alter table public.expenses add column if not exists client_ref uuid;
create unique index if not exists expenses_client_ref_uq on public.expenses(client_ref) where client_ref is not null;
alter table public.menu_items add column if not exists client_ref uuid;
create unique index if not exists menu_items_client_ref_uq on public.menu_items(client_ref) where client_ref is not null;

create table if not exists public.recipe_deductions (
  order_item_id uuid primary key references public.order_items(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  qty_deducted integer not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.recipe_deductions enable row level security;
revoke all on public.recipe_deductions from anon, authenticated;

-- Fermeture quand le reste tombe à 0 après annulation/réduction d'un produit.
create or replace function public.tg_close_when_settled() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_order uuid := coalesce(new.order_id, old.order_id); v_total numeric; v_paid numeric;
begin
  select subtotal into v_total from public.orders where id = v_order and status <> 'annule' and closed_at is null;
  if v_total is null then return null; end if;
  select coalesce(sum(amount),0) into v_paid from public.payments where order_id = v_order;
  if v_paid > 0 and v_paid >= v_total then
    update public.orders set closed_at = now() where id = v_order and closed_at is null;
  end if;
  return null;
end $$;
drop trigger if exists order_items_close_settled on public.order_items;
create trigger order_items_close_settled after insert or update or delete on public.order_items
  for each row execute function public.tg_close_when_settled();

drop function if exists public.place_order_core(uuid, jsonb, text, text, uuid, uuid);
create or replace function public.place_order_core(
  p_table_id uuid, p_items jsonb, p_note text, p_channel text, p_staff uuid,
  p_client_ref uuid default null, p_created_at timestamptz default null,
  p_force_new boolean default false
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order uuid; v_item jsonb; v_menu public.menu_items; v_qty int; v_note text;
  v_period text; v_existing uuid; v_created boolean; v_when timestamptz;
  v_start timestamptz; v_code text; v_hour int;
begin
  if p_client_ref is not null then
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
  if v_hour >= 16 or v_hour < 2 then
    v_period := 'soir';
    v_start := date_trunc('day', v_when at time zone 'UTC') + interval '16 hours';
    if v_hour < 2 then v_start := v_start - interval '1 day'; end if;
  else
    v_period := 'matin';
    v_start := date_trunc('day', v_when at time zone 'UTC') + interval '2 hours';
  end if;
  v_start := v_start at time zone 'UTC';

  perform pg_advisory_xact_lock(hashtext('ridwane_order_' || p_table_id::text || '_' || v_start::text));

  -- À emporter : chaque client sa commande. Récap : toujours séparée.
  if not coalesce(p_force_new,false) and upper(v_code) <> 'EMP' then
    select id into v_order from public.orders
     where table_id = p_table_id and period = v_period and status <> 'annule'
       and closed_at is null and opened_at >= v_start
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

drop function if exists public.staff_place_order(text,jsonb,text,uuid,uuid,boolean);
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
  insert into public.order_tickets (order_id, order_no, table_label, by_name, by_role, lines, note, printed_at)
  values (v_order, (select order_no from public.orders where id=v_order), t.label, v_by, v_role, v_lines,
          nullif(btrim(coalesce(p_note,'')),''), case when p_ticket_printed then now() else null end);
  return v_order;
end $$;
revoke all on function public.staff_place_order(text,jsonb,text,uuid,uuid,boolean,timestamptz,boolean) from public;
grant execute on function public.staff_place_order(text,jsonb,text,uuid,uuid,boolean,timestamptz,boolean) to authenticated;

-- Ajout à une commande précise (hors-ligne : jamais le client suivant).
create or replace function public.staff_add_items_to_order(
  p_order uuid, p_items jsonb, p_client_ref uuid default null, p_created_at timestamptz default null
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_table uuid; v_existing uuid; v_lines jsonb; v_by text; v_role text; v_label text;
begin
  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_client_ref is not null then
    select order_id into v_existing from public.offline_idempotency where client_ref = p_client_ref;
    if v_existing is not null then return v_existing; end if;
  end if;
  select table_id into v_table from public.orders where id = p_order and status <> 'annule' and closed_at is null for update;
  if v_table is null then raise exception 'Commande fermée ou annulée' using errcode = '22023'; end if;
  -- Réutilise le core en forçant la commande visée via verrou + insertion directe :
  if p_client_ref is not null then
    insert into public.offline_idempotency(client_ref, order_id, kind) values (p_client_ref, p_order, 'add')
    on conflict (client_ref) do nothing returning order_id into v_existing;
    if v_existing is null then return p_order; end if;
  end if;
  insert into public.order_items(order_id, menu_item_id, name_snapshot, unit_price, qty, note)
  select p_order, m.id, m.name, m.price, least(greatest(coalesce((e->>'qty')::int,1),1),999),
         nullif(left(btrim(coalesce(e->>'note','')),200),'')
    from jsonb_array_elements(p_items) e join public.menu_items m on m.id=(e->>'menu_item_id')::uuid and m.is_available
  on conflict (order_id, menu_item_id, coalesce(note,'')) do update set qty = least(public.order_items.qty + excluded.qty, 999);
  if not found then raise exception 'Produit indisponible' using errcode='22023'; end if;
  update public.orders set status='attente' where id=p_order and status='servi';
  select coalesce(jsonb_agg(jsonb_build_object('name',m.name,'qty',greatest(1,least(999,coalesce((e->>'qty')::int,1))),
    'note',nullif(btrim(coalesce(e->>'note','')),'')) order by m.name),'[]'::jsonb) into v_lines
    from jsonb_array_elements(p_items) e join public.menu_items m on m.id=(e->>'menu_item_id')::uuid;
  select label into v_label from public.resto_tables where id=v_table;
  select full_name, role::text into v_by, v_role from public.staff where id=auth.uid();
  insert into public.order_tickets(order_id, order_no, table_label, by_name, by_role, lines)
  values (p_order, (select order_no from public.orders where id=p_order), v_label, v_by, v_role, v_lines);
  return p_order;
end $$;
revoke all on function public.staff_add_items_to_order(uuid,jsonb,uuid,timestamptz) from public;
grant execute on function public.staff_add_items_to_order(uuid,jsonb,uuid,timestamptz) to authenticated;

-- Client QR : bon cuisine + idempotence fusion + total serveur.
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
  insert into public.order_tickets(order_id,order_no,table_label,by_name,by_role,lines,note)
  values(v_order,(select order_no from public.orders where id=v_order),t.label,'Client QR','client',v_lines,
         nullif(btrim(coalesce(p_note,'')),''));
  select subtotal+coalesce(delivery_fee,0) into v_total from public.orders where id=v_order;
  return jsonb_build_object('order_id',v_order,'total',v_total,'duplicate',false,'order',public._client_order_json(t.id));
end $$;
revoke all on function public.client_place_order_secure(text,text,jsonb,text,uuid) from public;
grant execute on function public.client_place_order_secure(text,text,jsonb,text,uuid) to anon, authenticated, service_role;

-- Vider le stock d'un lieu (admin).
create or replace function public.staff_clear_stock(p_location text default 'magasin')
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_n int;
begin
  if not public.is_admin() then raise exception 'Non autorisé' using errcode='42501'; end if;
  if p_location not in ('magasin','cuisine') then raise exception 'Lieu invalide' using errcode='22023'; end if;
  delete from public.stock_movements where location=p_location;
  get diagnostics v_n=row_count;
  return jsonb_build_object('location',p_location,'deleted',v_n);
end $$;
revoke all on function public.staff_clear_stock(text) from public, anon;
grant execute on function public.staff_clear_stock(text) to authenticated;

-- Recette atomique, doublons fusionnés.
create or replace function public.staff_save_recipe(p_menu_item uuid, p_lines jsonb, p_options jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if not public.is_manager() then raise exception 'Non autorisé' using errcode='42501'; end if;
  delete from public.recipes where menu_item_id=p_menu_item;
  insert into public.recipes(menu_item_id,ingredient_id,qty,unit)
  select p_menu_item,(e->>'ingredient_id')::uuid,sum((e->>'qty')::numeric),coalesce(nullif(e->>'unit',''),'g')
    from jsonb_array_elements(coalesce(p_lines,'[]'::jsonb)) e
   where coalesce((e->>'qty')::numeric,0)>0
   group by (e->>'ingredient_id')::uuid, coalesce(nullif(e->>'unit',''),'g');
  if p_options is not null then
  delete from public.recipe_options where menu_item_id=p_menu_item;
  insert into public.recipe_options(menu_item_id,label,ingredient_id,qty,required)
  select p_menu_item,left(btrim(e->>'label'),80),(e->>'ingredient_id')::uuid,(e->>'qty')::numeric,
         coalesce((e->>'required')::boolean,false)
    from jsonb_array_elements(coalesce(p_options,'[]'::jsonb)) e
   where coalesce((e->>'qty')::numeric,0)>0 and btrim(coalesce(e->>'label',''))<>'';
  end if;
  return jsonb_build_object('ok',true);
end $$;
revoke all on function public.staff_save_recipe(uuid,jsonb,jsonb) from public, anon;
grant execute on function public.staff_save_recipe(uuid,jsonb,jsonb) to authenticated;

commit;

begin;
create or replace function public.staff_pay_items(p_order uuid, p_items jsonb, p_payments jsonb, p_client_ref uuid default null)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_total numeric; v_paid numeric; v_left numeric;
  v_items_total numeric := 0;
  e jsonb; p jsonb; v_price numeric; v_qty int; v_paid_qty int; v_pay numeric;
  v_pay_methods text[]; v_pay_remaining numeric[]; v_m text; v_k int; v_u int; v_methods text[];
  v_tw boolean[]; v_is_tw boolean;
  v_existing_result jsonb;
  v_payment_ids uuid[] := array[]::uuid[];
  v_pid uuid;
  v_result jsonb;
begin
  -- Déduplication : cette opération a déjà été appliquée — renvoyer le
  -- résultat stocké sans rien ré-appliquer. EN PREMIER, avant toute
  -- validation : un renvoi après une réponse perdue heurterait sinon
  -- « Produit déjà payé (quantité dépassée) ».
  if p_client_ref is not null then
    -- Sérialise les envois concurrents du même paiement (envoi immédiat
    -- + synchro auto) : le second attend, puis trouve la ligne ci-dessus.
    perform pg_advisory_xact_lock(hashtext('offline_pay_' || p_client_ref::text));
    select result into v_existing_result from public.offline_payment_idempotency where client_ref = p_client_ref;
    if v_existing_result is not null then
      return v_existing_result;
    end if;
  end if;

  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;

  select o.subtotal into v_total from public.orders o where o.id = p_order and o.status <> 'annule';
  if v_total is null then
    raise exception 'Commande inconnue ou annulée' using errcode = '22023';
  end if;

  if p_items is null or jsonb_array_length(p_items) = 0 then
    raise exception 'Aucun produit sélectionné' using errcode = '22023';
  end if;
  if p_payments is null or jsonb_array_length(p_payments) = 0 then
    raise exception 'Aucun moyen de paiement' using errcode = '22023';
  end if;

  -- Valider les produits et calculer leur total (60 MRU l'unité importée).
  for e in select * from jsonb_array_elements(p_items) loop
    select i.unit_price, i.qty, i.paid_qty into v_price, v_qty, v_paid_qty
      from public.order_items i where i.id = (e->>'item_id')::uuid and i.order_id = p_order;
    if v_price is null then
      raise exception 'Produit inconnu dans cette commande' using errcode = '22023';
    end if;
    if (e->>'qty')::int is null or (e->>'qty')::int < 1 then
      raise exception 'Quantité invalide' using errcode = '22023';
    end if;
    if v_paid_qty + (e->>'qty')::int > v_qty then
      raise exception 'Produit déjà payé (quantité dépassée)' using errcode = '22023';
    end if;
    -- Ridwane : pas de forfait Importé 60, prix menu toujours.
    v_items_total := v_items_total + v_price * (e->>'qty')::int;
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

  -- Moyens restants à répartir sur les unités (dans l'ordre des moyens choisis).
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

  -- Marquer les quantités payées + le moyen et le choix « importé » de
  -- chaque unité payée. (Chaque unité prend le moyen du premier paiement
  -- qui couvre encore son prix — dans l'ordre des moyens choisis.)
  for e in select * from jsonb_array_elements(p_items) loop
    select i.unit_price into v_price
      from public.order_items i where i.id = (e->>'item_id')::uuid;
    v_is_tw := false;
    v_methods := array[]::text[];
    v_tw := array[]::boolean[];
    for v_u in 1..(e->>'qty')::int loop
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
      v_tw := v_tw || v_is_tw;
    end loop;
    update public.order_items
       set paid_qty = paid_qty + (e->>'qty')::int,
           paid_methods = paid_methods || v_methods,
           takeaway_flags = takeaway_flags || v_tw
     where id = (e->>'item_id')::uuid;
  end loop;

  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.order_id = p_order;
  v_left := v_total - v_paid;
  v_result := jsonb_build_object('paid', v_paid, 'left', round(greatest(v_left, 0), 2));

  -- Enregistrer l'opération (après application : si l'application échoue,
  -- toute la transaction est annulée, y compris cet enregistrement, et le
  -- renvoi pourra réessayer).
  if p_client_ref is not null then
    insert into public.offline_payment_idempotency (client_ref, order_id, payment_ids, result)
    values (p_client_ref, p_order, v_payment_ids, v_result)
    on conflict (client_ref) do nothing;
  end if;

  return v_result;
end $$;


revoke all on function public.staff_pay_items(uuid,jsonb,jsonb,uuid) from public;
grant execute on function public.staff_pay_items(uuid,jsonb,jsonb,uuid) to authenticated;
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
  if p_order is null or not exists (select 1 from public.orders o where o.id = p_order) then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;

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
  on conflict(order_item_id) do update set qty_deducted=excluded.qty_deducted, updated_at=now();
  return v_alerts;
end $$;


revoke all on function public.staff_deduct_recipe(uuid) from public, anon;
grant execute on function public.staff_deduct_recipe(uuid) to authenticated;
commit;

-- client_ref exposé pour la résolution exacte des paiements hors-ligne.
create or replace view public.v_orders_full as
select v.*, o.client_ref from (
  select o.id, o.order_no, o.status, o.channel, o.subtotal, o.note, o.opened_at, o.closed_at,
    (select s.full_name from public.staff s where s.id=o.created_by) as created_by_name,
    t.code as table_code,
    coalesce(t.label, case o.delivery_type when 'livraison' then 'Livraison — '||coalesce(o.delivery_quarter,'')
      when 'emporter' then 'À emporter' when 'sur_place' then 'Sur place' else 'En ligne' end) as table_label,
    o.delivery_type, o.delivery_quarter, o.delivery_address, o.customer_phone, o.delivery_fee,
    coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'menu_item_id',i.menu_item_id,'name',i.name_snapshot,
      'price',i.unit_price,'qty',i.qty,'paid_qty',i.paid_qty,'paid_methods',i.paid_methods,
      'takeaway_flags',i.takeaway_flags,'note',i.note) order by i.name_snapshot)
      from public.order_items i where i.order_id=o.id),'[]'::jsonb) as items,
    coalesce((select sum(p.amount) from public.payments p where p.order_id=o.id),0) as paid,
    coalesce((select jsonb_agg(jsonb_build_object('amt',p.amount,'op',p.method,'ph',p.phone,'t',p.paid_at,
      'by',(select s.full_name from public.staff s where s.id=p.received_by)) order by p.paid_at)
      from public.payments p where p.order_id=o.id),'[]'::jsonb) as pays
  from public.orders o left join public.resto_tables t on t.id=o.table_id
) v join public.orders o on o.id=v.id;
