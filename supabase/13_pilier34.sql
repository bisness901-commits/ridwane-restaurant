-- ============================================================================
--  CAFÉ DUGOUT — PILIERS 3 & 4 : scan IA du menu + commande en ligne
--  Fichier 13 — SQL additionnel, IDEMPOTENT (peut être relancé sans risque).
--  Prérequis : 1_schema.sql + 4_security_hardening.sql déjà installés.
--  À coller dans : Supabase Dashboard > SQL Editor > New query > Run
--
--  Ce que fait ce script :
--    1. orders : colonnes livraison (type, quartier, adresse, téléphone, frais)
--       + canal 'online' autorisé + table_id rendu NULLABLE (une commande en
--       ligne n'a pas de table ; l'index unique partiel « une commande ouverte
--       par table » continue de s'appliquer aux tables, NULL étant distinct).
--    2. settings.delivery_fee_mru : frais de livraison modifiables par le gérant.
--    3. v_orders_full : LEFT JOIN (les commandes en ligne sans table restent
--       visibles dans le POS) + colonnes livraison exposées.
--    4. client_place_online_order_secure() : point d'entrée unique des
--       commandes en ligne (prix relus en base, téléphone/quartier validés,
--       idempotence par client_ref, débit limité). Appelée par /api/orders.
--
--  SÉCURITÉ — clé Gemini : elle n'est JAMAIS stockée ici. La table settings
--  est lisible par anon (nom du resto, devise…) : y mettre la clé l'exposerait
--  à tout le monde. La clé vit dans la variable serveur GEMINI_API_KEY, ou est
--  collée par le gérant dans le POS (localStorage de son navigateur uniquement).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Colonnes livraison sur orders
-- ----------------------------------------------------------------------------
alter table public.orders add column if not exists delivery_type text
  check (delivery_type is null or delivery_type in ('livraison', 'emporter', 'sur_place'));
alter table public.orders add column if not exists delivery_quarter text
  check (delivery_quarter is null or char_length(delivery_quarter) between 1 and 60);
alter table public.orders add column if not exists delivery_address text
  check (delivery_address is null or char_length(delivery_address) between 1 and 200);
alter table public.orders add column if not exists customer_phone text
  check (customer_phone is null or customer_phone ~ '^[0-9+ ]{6,20}$');
alter table public.orders add column if not exists delivery_fee numeric(10, 2) not null default 0
  check (delivery_fee >= 0);

-- Canal 'online' : le check d'origine n'autorisait que ('client', 'serveur').
do $$
begin
  if exists (select 1 from pg_constraint where conname = 'orders_channel_check') then
    alter table public.orders drop constraint orders_channel_check;
  end if;
  alter table public.orders
    add constraint orders_channel_check check (channel in ('client', 'serveur', 'online'));
exception when duplicate_object then null;
end $$;

-- Une commande en ligne n'a pas de table : table_id devient NULLABLE.
-- (Les commandes classiques gardent leur table ; l'index partiel ci-dessous
--  ne s'applique qu'aux lignes table_id NOT NULL en pratique, NULL étant
--  distinct de NULL dans un index unique Postgres.)
alter table public.orders alter column table_id drop not null;

comment on column public.orders.delivery_type is 'livraison | emporter | sur_place (NULL = commande classique en salle)';
comment on column public.orders.delivery_fee is 'Frais de livraison en MRU (0 = gratuite). Le sous-total reste calculé par trigger sur order_items.';

-- ----------------------------------------------------------------------------
-- 2. Frais de livraison dans settings (modifiable par le gérant, lisible par tous)
-- ----------------------------------------------------------------------------
alter table public.settings add column if not exists delivery_fee_mru numeric(10, 2) not null default 0
  check (delivery_fee_mru >= 0);

-- ----------------------------------------------------------------------------
-- 3. Vue POS : les commandes en ligne (table_id NULL) doivent rester visibles
-- ----------------------------------------------------------------------------
-- (drop + create : « create or replace » échoue si une colonne est insérée
-- au milieu — erreur 42P16. Le drop supprime aussi les droits : le grant
-- juste après la vue les restaure.)
drop view if exists public.v_orders_full;
create view public.v_orders_full with (security_invoker = true) as
select o.id,
       o.order_no,
       o.status,
       o.channel,
       o.subtotal,
       o.opened_at,
       o.closed_at,
       (select s.full_name from public.staff s where s.id = o.created_by) as created_by_name,
       t.code  as table_code,
       coalesce(t.label,
                case o.delivery_type
                  when 'livraison' then 'Livraison — ' || coalesce(o.delivery_quarter, '')
                  when 'emporter' then 'À emporter'
                  when 'sur_place' then 'Sur place'
                  else 'En ligne'
                end) as table_label,
       o.delivery_type,
       o.delivery_quarter,
       o.delivery_address,
       o.customer_phone,
       o.delivery_fee,
       coalesce((select jsonb_agg(jsonb_build_object(
                    'id', i.id, 'menu_item_id', i.menu_item_id, 'name', i.name_snapshot,
                    'price', i.unit_price, 'qty', i.qty, 'note', i.note) order by i.name_snapshot)
                 from public.order_items i where i.order_id = o.id), '[]'::jsonb) as items,
       coalesce((select sum(p.amount) from public.payments p where p.order_id = o.id), 0) as paid,
       coalesce((select jsonb_agg(jsonb_build_object(
                    'amt', p.amount, 'op', p.method, 'ph', p.phone, 't', p.paid_at,
                    'by', (select s.full_name from public.staff s where s.id = p.received_by)) order by p.paid_at)
                 from public.payments p where p.order_id = o.id), '[]'::jsonb) as pays
  from public.orders o
  left join public.resto_tables t on t.id = o.table_id;

grant select on public.v_orders_full to authenticated;

-- ----------------------------------------------------------------------------
-- 4. RPC : commande en ligne sécurisée (appelée par /api/orders)
--    p_items : [{"menu_item_id":"uuid","qty":2,"note":"..."}] — prix RELUS en base.
--    p_table_code : seulement pour type='sur_place' (circuit classique sinon).
--    Retourne { order_id, subtotal, delivery_fee, total, duplicate }.
-- ----------------------------------------------------------------------------
create or replace function public.client_place_online_order_secure(
  p_items jsonb,
  p_delivery_type text,
  p_quarter text default null,
  p_address text default null,
  p_phone text default null,
  p_table_code text default null,
  p_note text default null,
  p_client_ref uuid default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order uuid;
  v_existing uuid;
  v_table_id uuid;
  v_fee numeric(10, 2) := 0;
  v_subtotal numeric(10, 2) := 0;
  v_item jsonb;
  v_menu public.menu_items;
  v_qty smallint;
  v_note text;
begin
  -- 4.0 idempotence : renvoi hors-ligne -> même commande, pas de doublon
  if p_client_ref is not null then
    select o.id into v_existing from public.orders o where o.client_ref = p_client_ref;
    if v_existing is not null then
      select o.subtotal, o.delivery_fee into v_subtotal, v_fee
        from public.orders o where o.id = v_existing;
      return jsonb_build_object('order_id', v_existing, 'subtotal', v_subtotal,
                                'delivery_fee', v_fee, 'total', v_subtotal + v_fee, 'duplicate', true);
    end if;
  end if;

  -- 4.1 validation du type / quartier / téléphone
  if p_delivery_type not in ('livraison', 'emporter', 'sur_place') then
    raise exception 'Type de commande invalide' using errcode = '22023';
  end if;
  if p_delivery_type = 'livraison' then
    if p_quarter is null or btrim(p_quarter) = '' then
      raise exception 'Quartier de livraison requis' using errcode = '22023';
    end if;
    if p_address is null or char_length(btrim(p_address)) < 5 then
      raise exception 'Adresse de livraison requise' using errcode = '22023';
    end if;
    if p_phone is null or p_phone !~ '^(\+?222)?[234][0-9]{7}$' then
      raise exception 'Téléphone invalide (ex. 46 12 34 56)' using errcode = '22023';
    end if;
  elsif p_delivery_type = 'emporter' and p_phone is not null and btrim(p_phone) <> ''
        and p_phone !~ '^(\+?222)?[234][0-9]{7}$' then
    raise exception 'Téléphone invalide (ex. 46 12 34 56)' using errcode = '22023';
  end if;

  -- 4.2 débit : 10 commandes en ligne / minute par téléphone (ou par type si pas de tél.)
  begin
    if not public.check_rate_limit('online:' || coalesce(p_phone, p_delivery_type), 10, '1 minute') then
      raise exception 'Trop de commandes envoyées. Patientez une minute.' using errcode = '22023';
    end if;
  exception when undefined_function then null;
  end;

  -- 4.3 panier : forme + produits existants/disponibles, prix relus en base
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Panier vide' using errcode = '22023';
  end if;
  if jsonb_array_length(p_items) > 30 then
    raise exception 'Trop d''articles (30 max)' using errcode = '22023';
  end if;

  -- 4.4 table (sur_place uniquement) ; livraison/emporter = table_id NULL
  if p_delivery_type = 'sur_place' then
    select t.id into v_table_id from public.resto_tables t
     where t.code = upper(btrim(coalesce(p_table_code, ''))) and t.is_active;
    if v_table_id is null then
      raise exception 'Table inconnue ou fermée' using errcode = '22023';
    end if;
  end if;

  -- 4.5 frais de livraison (réglages du restaurant, jamais le navigateur)
  if p_delivery_type = 'livraison' then
    select coalesce(s.delivery_fee_mru, 0) into v_fee from public.settings s where s.id = 1;
  end if;

  insert into public.orders (table_id, status, channel, note, client_ref,
                             delivery_type, delivery_quarter, delivery_address,
                             customer_phone, delivery_fee)
  values (v_table_id, 'attente', 'online', nullif(btrim(coalesce(p_note, '')), ''),
          p_client_ref, p_delivery_type,
          nullif(btrim(coalesce(p_quarter, '')), ''),
          nullif(btrim(coalesce(p_address, '')), ''),
          nullif(btrim(coalesce(p_phone, '')), ''), v_fee)
  returning id into v_order;

  for v_item in select * from jsonb_array_elements(p_items) loop
    begin
      select * into v_menu from public.menu_items m
       where m.id = (v_item ->> 'menu_item_id')::uuid;
    exception when others then
      raise exception 'Article invalide' using errcode = '22023';
    end;
    if v_menu.id is null then
      raise exception 'Produit introuvable' using errcode = '22023';
    end if;
    if not v_menu.is_available then
      raise exception 'Produit indisponible: %', v_menu.name using errcode = '22023';
    end if;
    v_qty := least(greatest(coalesce((v_item ->> 'qty')::smallint, 1), 1), 20);
    v_note := nullif(btrim(coalesce(v_item ->> 'note', '')), '');
    if v_note is not null and char_length(v_note) > 200 then v_note := left(v_note, 200); end if;
    insert into public.order_items (order_id, menu_item_id, name_snapshot, unit_price, qty, note)
    values (v_order, v_menu.id, v_menu.name, v_menu.price, v_qty, v_note);
  end loop;

  -- Le trigger tg_recalc_subtotal a recalculé o.subtotal ; on le relit.
  select o.subtotal into v_subtotal from public.orders o where o.id = v_order;

  return jsonb_build_object('order_id', v_order, 'subtotal', v_subtotal,
                            'delivery_fee', v_fee, 'total', v_subtotal + v_fee, 'duplicate', false);
end $$;

revoke all on function public.client_place_online_order_secure(jsonb, text, text, text, text, text, text, uuid) from public;
grant execute on function public.client_place_online_order_secure(jsonb, text, text, text, text, text, text, uuid)
  to anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. Vérification rapide (à lire dans le résultat de la requête)
-- ----------------------------------------------------------------------------
select
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'orders'
      and column_name in ('delivery_type','delivery_quarter','delivery_address','customer_phone','delivery_fee')) as colonnes_livraison,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'client_place_online_order_secure') as rpc_en_ligne,
  (select delivery_fee_mru from public.settings where id = 1) as frais_livraison_actuels;
