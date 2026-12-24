-- ============================================================================
-- Remise à neuf : tout supprimer SAUF le menu (24/12/2026).
-- À exécuter UNE fois dans Supabase > SQL Editor. Ce fichier n'efface RIEN :
-- il installe seulement la fonction appelée par l'écran « Remise à neuf ».
--
-- Effacé  : commandes, paiements, bons, dépenses, charges fixes, clôtures,
--           pertes, crédits clients, stock (articles + mouvements), livreurs,
--           quartiers. Les numéros de commande repartent à 1.
-- Gardé   : rubriques, plats, prix, photos, fiches techniques (quantités
--           d'ingrédients à 0), tables et QR, comptes, réglages.
--
-- Avant d'effacer, une copie complète est écrite dans reset_backups, dans la
-- même transaction : si la copie échoue, rien n'est effacé.
-- Pour revenir en arrière (SQL Editor seulement) :
--   select id, created_at, by_name, counts from public.reset_backups order by id desc;
--   select public.restore_reset_backup(NUMERO);
-- ============================================================================
begin;

create table if not exists public.reset_backups (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  by_name    text,
  counts     jsonb not null,
  data       jsonb not null
);
-- Aucune policy, aucun droit : illisible depuis l'application.
alter table public.reset_backups enable row level security;
revoke all on public.reset_backups from public, anon, authenticated;

-- Tables effacées, parents d'abord (ordre utilisé aussi par la restauration).
create or replace function public._reset_tables() returns text[]
language sql immutable set search_path = public, pg_temp as $$
  select array['couriers','delivery_zones','credit_customers','stock_items','orders','order_items',
    'payments','order_tickets','payment_intents','webhook_events','offline_idempotency',
    'offline_payment_idempotency','recipe_deductions','order_courier','credit_transactions',
    'stock_movements','expenses','fixed_charges','losses','cash_closures']
$$;
revoke all on function public._reset_tables() from public, anon, authenticated;

create or replace function public.staff_reset_all(p_confirm text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  t text; v_list text := ''; v_rows jsonb; v_id bigint;
  v_data jsonb := '{}'::jsonb; v_counts jsonb := '{}'::jsonb;
begin
  if not public.is_admin() then
    raise exception 'Réservé à l''admin' using errcode = '42501';
  end if;
  if p_confirm is distinct from 'SUPPRIMER' then
    raise exception 'Confirmation manquante' using errcode = '22023';
  end if;
  perform set_config('lock_timeout', '5s', true);

  foreach t in array public._reset_tables() loop
    continue when to_regclass('public.' || t) is null;
    if t not in ('stock_items', 'credit_customers') then
      v_list := v_list || case when v_list = '' then '' else ', ' end || format('public.%I', t);
    end if;
  end loop;

  -- Personne n'écrit entre la copie et l'effacement.
  execute 'lock table ' || v_list || ' in access exclusive mode';
  lock table public.stock_items, public.credit_customers, public.ingredients in share row exclusive mode;

  foreach t in array public._reset_tables() || array['ingredients', 'resto_tables'] loop
    continue when to_regclass('public.' || t) is null;
    execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]''::jsonb) from public.%I x', t) into v_rows;
    v_data := v_data || jsonb_build_object(t, v_rows);
    v_counts := v_counts || jsonb_build_object(t, jsonb_array_length(v_rows));
  end loop;
  insert into public.reset_backups (by_name, counts, data)
  values ((select full_name from public.staff where id = auth.uid()), v_counts, v_data)
  returning id into v_id;

  -- Sans CASCADE exprès : si une table inconnue dépend des commandes, tout
  -- s'annule au lieu d'effacer plus que prévu.
  execute 'truncate table ' || v_list || ' restart identity';
  -- Ingrédients et tables pointent vers ces deux listes : DELETE détache le
  -- lien, alors que TRUNCATE serait refusé.
  delete from public.stock_items where id is not null;
  delete from public.credit_customers where id is not null;
  update public.ingredients set stock_qty = 0 where stock_qty <> 0;

  return jsonb_build_object('backup_id', v_id, 'counts', v_counts);
end $$;
revoke all on function public.staff_reset_all(text) from public, anon;
grant execute on function public.staff_reset_all(text) to authenticated;

-- Restauration : jamais depuis l'application, seulement depuis le SQL Editor.
create or replace function public.restore_reset_backup(p_id bigint)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_data jsonb; t text; v_cols text; v_n int; v_done jsonb := '{}'::jsonb; v_seq text;
begin
  select data into v_data from public.reset_backups where id = p_id;
  if v_data is null then raise exception 'Sauvegarde % introuvable', p_id; end if;
  foreach t in array public._reset_tables() loop
    continue when to_regclass('public.' || t) is null or not (v_data ? t);
    -- Toutes les colonnes sauf celles que la base calcule seule.
    select string_agg(format('%I', attname), ', ' order by attnum) into v_cols
      from pg_attribute
     where attrelid = ('public.' || t)::regclass and attnum > 0 and not attisdropped and attgenerated = '';
    execute format('alter table public.%I disable trigger user', t);
    execute format('insert into public.%1$I (%2$s) overriding system value select %2$s from jsonb_populate_recordset(null::public.%1$I, $1) on conflict do nothing', t, v_cols)
      using v_data -> t;
    get diagnostics v_n = row_count;
    execute format('alter table public.%I enable trigger user', t);
    v_done := v_done || jsonb_build_object(t, v_n);
  end loop;
  update public.ingredients g set stock_qty = b.stock_qty, stock_item_id = b.stock_item_id
    from jsonb_populate_recordset(null::public.ingredients, v_data -> 'ingredients') b where b.id = g.id;
  if exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'resto_tables' and column_name = 'credit_customer_id') then
    update public.resto_tables g set credit_customer_id = b.credit_customer_id
      from jsonb_populate_recordset(null::public.resto_tables, v_data -> 'resto_tables') b
     where b.id = g.id and b.credit_customer_id is not null;
  end if;
  v_seq := pg_get_serial_sequence('public.orders', 'order_no');
  if v_seq is not null then
    perform setval(v_seq, greatest((select coalesce(max(order_no), 0) from public.orders), 1));
  end if;
  v_seq := pg_get_serial_sequence('public.webhook_events', 'id');
  if v_seq is not null then
    perform setval(v_seq, greatest((select coalesce(max(id), 0) from public.webhook_events), 1));
  end if;
  return v_done;
end $$;
revoke all on function public.restore_reset_backup(bigint) from public, anon, authenticated;

commit;

-- L'API de Supabase voit la nouvelle fonction tout de suite.
notify pgrst, 'reload schema';


-- ============================================================================
-- Hors-ligne complet (24/12/2026) : stock, clôture, livreurs, quartiers,
-- charges fixes, pertes et fiches techniques.
-- À exécuter UNE fois dans Supabase > SQL Editor. N'efface rien.
--
-- Chaque opération porte un numéro unique (p_ref). Si le téléphone l'envoie
-- deux fois (réponse perdue), la deuxième est ignorée : le stock ne bouge
-- jamais en double. Si l'opération est refusée, son numéro n'est pas retenu.
-- SECURITY INVOKER : les droits de chaque rôle (RLS) restent ceux d'avant.
-- ============================================================================
begin;

create table if not exists public.offline_ops (
  ref        uuid primary key,
  op         text not null,
  by_id      uuid,
  created_at timestamptz not null default now()
);
alter table public.offline_ops enable row level security;
revoke all on public.offline_ops from public, anon, authenticated;

create or replace function public._claim_op(p_ref uuid, p_op text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_team() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  insert into public.offline_ops (ref, op, by_id) values (p_ref, left(p_op, 40), auth.uid())
  on conflict (ref) do nothing;
  return found;
end $$;
revoke all on function public._claim_op(uuid, text) from public, anon;
grant execute on function public._claim_op(uuid, text) to authenticated;

create or replace function public.staff_apply_op(p_ref uuid, p_op text, p_args jsonb, p_at timestamptz default now())
returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  a jsonb := coalesce(p_args, '{}'::jsonb);
  v_id uuid := (a ->> 'id')::uuid;
  v_at timestamptz := least(coalesce(p_at, now()), now());
  v_n int := 1;
begin
  if p_op = 'ping' then return jsonb_build_object('ok', true); end if;
  if p_ref is null then raise exception 'Référence manquante' using errcode = '22023'; end if;
  if not public._claim_op(p_ref, p_op) then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;

  case p_op
    when 'stock_in' then
      perform public.staff_stock_move(v_id, 'entree', (a ->> 'qty')::numeric, (a ->> 'unit_cost')::numeric, a ->> 'party', a ->> 'note');
    when 'stock_out' then
      perform public.staff_stock_move(v_id, 'sortie', (a ->> 'qty')::numeric, null, null, a ->> 'note');
    when 'stock_use' then
      perform public.staff_kitchen_use(v_id, (a ->> 'qty')::numeric, a ->> 'reason', a ->> 'note');
    when 'stock_count' then
      perform public.staff_stock_count(v_id, (a ->> 'counted')::numeric, a ->> 'note', a ->> 'location');
    when 'stock_item_add' then
      insert into public.stock_items (id, name, unit, category, min_qty, min_cuisine)
      values (v_id, a ->> 'name', a ->> 'unit', a ->> 'category',
              coalesce((a ->> 'min_qty')::numeric, 0), coalesce((a ->> 'min_cuisine')::numeric, 0));
    when 'stock_item_update' then
      update public.stock_items set
        is_active   = coalesce((a ->> 'is_active')::boolean, is_active),
        min_qty     = coalesce((a ->> 'min_qty')::numeric, min_qty),
        min_cuisine = coalesce((a ->> 'min_cuisine')::numeric, min_cuisine)
      where id = v_id;
      get diagnostics v_n = row_count;
    when 'closure_add' then
      -- Une seule clôture par service, même si deux téléphones clôturent.
      perform pg_advisory_xact_lock(hashtext('cash_closure'));
      if a ->> 'marker' is not null and exists (
        select 1 from public.cash_closures where position(a ->> 'marker' in coalesce(note, '')) > 0) then
        raise exception 'Clôture déjà enregistrée pour ce service' using errcode = '23505';
      end if;
      insert into public.cash_closures (id, expected, counted, difference, by_staff, note, created_at)
      values (v_id, (a ->> 'expected')::numeric, (a ->> 'counted')::numeric, (a ->> 'difference')::numeric,
              a ->> 'by_staff', a ->> 'note', v_at);
    when 'zone_add' then
      insert into public.delivery_zones (id, name, fee) values (v_id, a ->> 'name', (a ->> 'fee')::numeric);
    when 'zone_update' then
      update public.delivery_zones set fee = (a ->> 'fee')::numeric where id = v_id;
      get diagnostics v_n = row_count;
    when 'courier_add' then
      insert into public.couriers (id, name, phone) values (v_id, a ->> 'name', a ->> 'phone');
    when 'courier_active' then
      update public.couriers set is_active = (a ->> 'is_active')::boolean where id = v_id;
      get diagnostics v_n = row_count;
    when 'courier_assign' then
      insert into public.order_courier (order_id, courier_id, zone_id, assigned_at)
      values ((a ->> 'order_id')::uuid, (a ->> 'courier_id')::uuid, (a ->> 'zone_id')::uuid, v_at)
      on conflict (order_id) do update set courier_id = excluded.courier_id,
        zone_id = excluded.zone_id, assigned_at = excluded.assigned_at;
    when 'courier_unassign' then
      delete from public.order_courier where order_id = (a ->> 'order_id')::uuid;
    when 'charge_add' then
      insert into public.fixed_charges (id, label, amount, frequency)
      values (v_id, a ->> 'label', (a ->> 'amount')::numeric, coalesce(a ->> 'frequency', 'mensuel'));
    when 'charge_delete' then
      delete from public.fixed_charges where id = v_id;
    when 'ingredient_add' then
      insert into public.ingredients (id, name, unit, stock_qty, min_threshold, purchase_price, purchase_unit_qty, purchase_unit)
      values (v_id, a ->> 'name', a ->> 'unit', coalesce((a ->> 'stock_qty')::numeric, 0),
              coalesce((a ->> 'min_threshold')::numeric, 0), (a ->> 'purchase_price')::numeric,
              coalesce((a ->> 'purchase_unit_qty')::numeric, 1), coalesce(a ->> 'purchase_unit', 'g'));
    when 'ingredient_stock' then
      update public.ingredients set stock_qty = (a ->> 'stock_qty')::numeric where id = v_id;
      get diagnostics v_n = row_count;
    when 'recipe_save' then
      perform public.staff_save_recipe((a ->> 'menu_item_id')::uuid, a -> 'lines', nullif(a -> 'options', 'null'::jsonb));
    else
      raise exception 'Opération inconnue : %', p_op using errcode = '22023';
  end case;
  if v_n = 0 then raise exception 'Élément introuvable ou non autorisé' using errcode = '22023'; end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.staff_apply_op(uuid, text, jsonb, timestamptz) from public, anon;
grant execute on function public.staff_apply_op(uuid, text, jsonb, timestamptz) to authenticated;

commit;
notify pgrst, 'reload schema';
