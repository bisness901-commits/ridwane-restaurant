-- ============================================================================
--  CAFÉ DUGOUT v2 — INSTALLATION COMPLÈTE (UN SEUL FICHIER)
--  À coller dans : Supabase Dashboard > SQL Editor > New query > Run
--  (projet Supabase GRATUIT du restaurant — architecture BYOD : chaque
--  restaurant possède sa propre base, aucune donnée n'est hébergée par Eod)
--
--  Contenu consolidé (dans l'ordre, idempotent — relançable sans casser
--  les données) :
--    §1  1_schema.sql            : structure, RLS, fonctions métier, bucket
--    §4  4_security_hardening.sql: client_ref, rate limiting, intents, webhooks
--    §5  5_category_icons.sql    : icônes de rubriques
--    §6  6_inventory.sql         : stock magasin
--    §7  7_staff_only.sql        : commandes réservées à l'équipe
--    §8  8_comptes_et_bons.sql   : comptes équipe + bons à imprimer
--    §9  9_stock_cuisine.sql     : stock cuisine séparé
--    §10 10_actualisation.sql    : empreinte orders_signature (2 s)
--    §12 12_reparer_droits.sql   : droits d'écriture admin
--    §v2 Extensions Phase 0      : salle 3D (zone/pos_x/pos_z), bucket, seed structurel
--
--  CATALOGUE VIERGE : ce fichier ne crée AUCUN plat. Les 5 rubriques et les
--  21 tables (T01–T20 + À emporter, UUID fixes = QR imprimés) sont créées
--  pour que le restaurant puisse fonctionner immédiatement.
--  Pour retrouver le menu de démonstration (17 plats Dugout) :
--    supabase/seed_demo_optionnel.sql  (à exécuter APRÈS ce fichier)
--
--  ⚠️ §8 crée les 4 comptes équipe avec des mots de passe par défaut
--  (voir 8_comptes_et_bons.sql) : CHANGEZ-LES après l'installation.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- §1 — 1_schema.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
--  CAFÉ DUGOUT — SCHÉMA SUPABASE (partie 1/2 : structure + sécurité)
--  À coller dans : Supabase Dashboard > SQL Editor > New query > Run
--  Ce script est idempotent : on peut le relancer sans casser les données.
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. TYPES
-- ----------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_type where typname = 'staff_role') then
    create type public.staff_role as enum ('admin', 'gerant', 'serveur', 'cuisine');
  end if;
  if not exists (select 1 from pg_type where typname = 'order_status') then
    create type public.order_status as enum ('attente', 'pret', 'servi', 'annule');
  end if;
  if not exists (select 1 from pg_type where typname = 'payment_method') then
    create type public.payment_method as enum ('bankily', 'masrivi', 'sedad', 'click', 'especes');
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 2. TABLES
-- ----------------------------------------------------------------------------

-- 2.1 Personnel : 1 ligne = 1 compte Supabase Auth + son rôle.
--     Le rôle n'est JAMAIS décidé par le navigateur : il vient d'ici.
create table if not exists public.staff (
  id         uuid primary key references auth.users (id) on delete cascade,
  full_name  text not null default 'Employé',
  role       public.staff_role not null default 'serveur',
  is_active  boolean not null default true,
  created_at timestamptz not null default now()
);

-- 2.2 Tables du restaurant (le QR encode code + qr_token)
create table if not exists public.resto_tables (
  id         uuid primary key default gen_random_uuid(),
  code       text not null unique,                       -- 'T01' ... 'T20', 'EMP'
  label      text not null,                              -- 'Table 1', 'À emporter'
  seats      smallint not null default 4 check (seats between 1 and 50),
  qr_token   uuid not null unique default gen_random_uuid(),
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  constraint resto_tables_code_format check (code ~ '^[A-Z0-9]{2,8}$')
);

-- 2.3 Catégories du menu
create table if not exists public.categories (
  slug       text primary key,
  label      text not null,
  sort_order smallint not null default 0
);

-- 2.4 Produits (le PRIX fait foi ici, jamais dans le navigateur)
create table if not exists public.menu_items (
  id            uuid primary key default gen_random_uuid(),
  name          text not null check (char_length(btrim(name)) between 1 and 80),
  description   text check (char_length(description) <= 300),
  category_slug text not null references public.categories (slug) on update cascade,
  price         numeric(10, 2) not null check (price > 0 and price <= 100000),
  image_url     text,
  is_available  boolean not null default true,
  sort_order    integer not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists menu_items_cat_idx on public.menu_items (category_slug, sort_order);

-- 2.5 Commandes : une seule commande "ouverte" par table (index unique partiel)
create table if not exists public.orders (
  id         uuid primary key default gen_random_uuid(),
  order_no   bigint generated always as identity,
  table_id   uuid not null references public.resto_tables (id) on delete restrict,
  status     public.order_status not null default 'attente',
  channel    text not null default 'client' check (channel in ('client', 'serveur')),
  note       text check (char_length(note) <= 300),
  subtotal   numeric(10, 2) not null default 0 check (subtotal >= 0),
  created_by uuid references public.staff (id) on delete set null,
  opened_at  timestamptz not null default now(),
  closed_at  timestamptz
);
create unique index if not exists orders_one_open_per_table
  on public.orders (table_id)
  where (status <> 'annule' and closed_at is null);
create index if not exists orders_opened_idx on public.orders (opened_at desc);

-- 2.6 Lignes de commande (prix recopié = "snapshot", le menu peut changer après)
create table if not exists public.order_items (
  id           uuid primary key default gen_random_uuid(),
  order_id     uuid not null references public.orders (id) on delete cascade,
  menu_item_id uuid references public.menu_items (id) on delete set null,
  name_snapshot text not null,
  unit_price   numeric(10, 2) not null check (unit_price >= 0),
  qty          smallint not null check (qty between 1 and 99),
  note         text check (char_length(note) <= 200),
  line_total   numeric(10, 2) generated always as (round(unit_price * qty, 2)) stored
);
create index if not exists order_items_order_idx on public.order_items (order_id);
create unique index if not exists order_items_merge_idx
  on public.order_items (order_id, menu_item_id, coalesce(note, ''));

-- 2.7 Paiements (plusieurs paiements possibles pour une même table)
create table if not exists public.payments (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references public.orders (id) on delete cascade,
  amount      numeric(10, 2) not null check (amount > 0),
  method      public.payment_method not null,
  phone       text check (phone is null or phone ~ '^[0-9+ ]{6,20}$'),
  received_by uuid references public.staff (id) on delete set null,
  paid_at     timestamptz not null default now()
);
create index if not exists payments_order_idx on public.payments (order_id);
create index if not exists payments_paid_at_idx on public.payments (paid_at desc);

-- 2.8 Dépenses (achats, salaires, gaz, etc.)
create table if not exists public.expenses (
  id         uuid primary key default gen_random_uuid(),
  label      text not null check (char_length(btrim(label)) between 1 and 120),
  amount     numeric(10, 2) not null check (amount > 0),
  spent_at   timestamptz not null default now(),
  created_by uuid references public.staff (id) on delete set null
);
create index if not exists expenses_spent_idx on public.expenses (spent_at desc);

-- 2.9 Réglages (nom du resto, devise…) — une seule ligne
create table if not exists public.settings (
  id         smallint primary key default 1 check (id = 1),
  brand_name text not null default 'Café DUGOUT',
  brand_ar   text not null default 'مقهى سنترال',
  tagline    text not null default 'Grillades, Volailles & Spécialités • Nouakchott',
  currency   text not null default 'MRU',
  updated_at timestamptz not null default now()
);
insert into public.settings (id) values (1) on conflict (id) do nothing;

-- 2.10 Anti-spam pour les appels publics (scan QR = anonyme)
create table if not exists public.client_throttle (
  id          bigserial primary key,
  fingerprint text not null,
  created_at  timestamptz not null default now()
);
create index if not exists client_throttle_idx on public.client_throttle (fingerprint, created_at desc);

-- ----------------------------------------------------------------------------
-- 3. FONCTIONS UTILITAIRES (rôle réel de l'utilisateur connecté)
-- ----------------------------------------------------------------------------
create or replace function public.current_staff_role()
returns public.staff_role
language sql stable security definer set search_path = public, pg_temp
as $$
  select s.role from public.staff s where s.id = (select auth.uid()) and s.is_active
$$;

create or replace function public.has_role(p_roles public.staff_role[])
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.staff s
    where s.id = (select auth.uid()) and s.is_active and s.role = any (p_roles)
  )
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$ select public.has_role(array['admin']::public.staff_role[]) $$;

create or replace function public.is_manager() returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$ select public.has_role(array['admin','gerant']::public.staff_role[]) $$;

create or replace function public.is_team() returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$ select public.has_role(array['admin','gerant','serveur','cuisine']::public.staff_role[]) $$;

-- ----------------------------------------------------------------------------
-- 4. TRIGGERS
-- ----------------------------------------------------------------------------
create or replace function public.tg_touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists menu_items_touch on public.menu_items;
create trigger menu_items_touch before update on public.menu_items
  for each row execute function public.tg_touch_updated_at();

-- 4.1 Le total de la commande est TOUJOURS recalculé en base
create or replace function public.tg_recalc_subtotal() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_order uuid := coalesce(new.order_id, old.order_id);
begin
  update public.orders o
     set subtotal = coalesce((select sum(i.line_total) from public.order_items i where i.order_id = v_order), 0)
   where o.id = v_order;
  return null;
end $$;

drop trigger if exists order_items_recalc on public.order_items;
create trigger order_items_recalc after insert or update or delete on public.order_items
  for each row execute function public.tg_recalc_subtotal();

-- 4.2 Une commande soldée se ferme automatiquement (libère/reprend la table)
create or replace function public.tg_close_when_paid() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_total numeric; v_paid numeric;
begin
  select o.subtotal into v_total from public.orders o where o.id = new.order_id;
  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.order_id = new.order_id;
  if v_total is not null and v_paid >= v_total then
    update public.orders set closed_at = now() where id = new.order_id and closed_at is null;
  end if;
  return null;
end $$;

drop trigger if exists payments_close_order on public.payments;
create trigger payments_close_order after insert on public.payments
  for each row execute function public.tg_close_when_paid();

-- ----------------------------------------------------------------------------
-- 5. FONCTIONS MÉTIER (le navigateur n'écrit jamais directement dans les tables)
-- ----------------------------------------------------------------------------

-- 5.1 Anti-spam : vrai si l'appelant dépasse N appels / fenêtre
create or replace function public.check_throttle(p_key text, p_max integer default 12, p_window interval default '1 minute')
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_ip text; v_fp text; v_count integer;
begin
  begin
    v_ip := coalesce(
      current_setting('request.headers', true)::json ->> 'cf-connecting-ip',
      current_setting('request.headers', true)::json ->> 'x-forwarded-for',
      'unknown');
  exception when others then v_ip := 'unknown';
  end;
  v_fp := md5(coalesce(v_ip, 'unknown') || '|' || p_key);

  select count(*) into v_count
    from public.client_throttle
   where fingerprint = v_fp and created_at > now() - p_window;

  if v_count >= p_max then
    return false;
  end if;

  insert into public.client_throttle (fingerprint) values (v_fp);
  if random() < 0.02 then
    delete from public.client_throttle where created_at < now() - interval '1 day';
  end if;
  return true;
end $$;

-- 5.2 Cœur commun : ajouter des lignes à la commande ouverte d'une table.
--     p_items = [{"menu_item_id":"uuid","qty":2,"note":"sans piment"}, ...]
--     Le prix est relu dans menu_items : impossible de le falsifier côté client.
create or replace function public.place_order_core(
  p_table_id uuid,
  p_items    jsonb,
  p_note     text,
  p_channel  text,
  p_staff    uuid
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order uuid;
  v_item  jsonb;
  v_menu  public.menu_items;
  v_qty   smallint;
  v_note  text;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Aucun article dans la commande' using errcode = '22023';
  end if;
  if jsonb_array_length(p_items) > 40 then
    raise exception 'Trop d''articles différents (40 max)' using errcode = '22023';
  end if;

  perform 1 from public.resto_tables t where t.id = p_table_id and t.is_active;
  if not found then
    raise exception 'Table inconnue ou désactivée' using errcode = '22023';
  end if;

  insert into public.orders (table_id, status, channel, note, created_by)
  values (p_table_id, 'attente', p_channel, nullif(btrim(coalesce(p_note, '')), ''), p_staff)
  on conflict (table_id) where (status <> 'annule' and closed_at is null) do nothing
  returning id into v_order;

  if v_order is null then
    select o.id into v_order
      from public.orders o
     where o.table_id = p_table_id and o.status <> 'annule' and o.closed_at is null
     limit 1;
    update public.orders set status = 'attente' where id = v_order and status = 'servi';
  end if;

  for v_item in select * from jsonb_array_elements(p_items) loop
    continue when v_item ->> 'menu_item_id' is null;
    select * into v_menu from public.menu_items m where m.id = (v_item ->> 'menu_item_id')::uuid;
    if v_menu.id is null then
      raise exception 'Produit introuvable: %', v_item ->> 'menu_item_id' using errcode = '22023';
    end if;
    if not v_menu.is_available then
      raise exception 'Produit indisponible: %', v_menu.name using errcode = '22023';
    end if;

    v_qty := least(greatest(coalesce((v_item ->> 'qty')::smallint, 1), 1), 99);
    v_note := nullif(btrim(coalesce(v_item ->> 'note', '')), '');
    if v_note is not null and char_length(v_note) > 200 then
      v_note := left(v_note, 200);
    end if;

    begin
      insert into public.order_items (order_id, menu_item_id, name_snapshot, unit_price, qty, note)
      values (v_order, v_menu.id, v_menu.name, v_menu.price, v_qty, v_note);
    exception when unique_violation then
      update public.order_items i
         set qty = least(i.qty + v_qty, 99)
       where i.order_id = v_order and i.menu_item_id = v_menu.id and coalesce(i.note, '') = coalesce(v_note, '');
    end;
  end loop;


  return v_order;
end $$;

-- 5.3 API publique (anon) : le client scanne le QR -> table identifiée par son jeton
create or replace function public.client_table_info(p_token uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables;
begin
  select * into t from public.resto_tables where qr_token = p_token and is_active;
  if t.id is null then
    return null;
  end if;
  return jsonb_build_object('code', t.code, 'label', t.label, 'seats', t.seats);
end $$;

create or replace function public.client_open_order(p_token uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v jsonb;
begin
  select * into t from public.resto_tables where qr_token = p_token and is_active;
  if t.id is null then
    raise exception 'QR invalide' using errcode = '22023';
  end if;

  select to_jsonb(x) into v from (
    select o.id, o.status, o.subtotal, o.opened_at,
           coalesce((select jsonb_agg(jsonb_build_object(
                      'id', i.id, 'menu_item_id', i.menu_item_id, 'name', i.name_snapshot,
                      'price', i.unit_price, 'qty', i.qty, 'note', i.note) order by i.name_snapshot)
                     from public.order_items i where i.order_id = o.id), '[]'::jsonb) as items,
           coalesce((select sum(p.amount) from public.payments p where p.order_id = o.id), 0) as paid
      from public.orders o
     where o.table_id = t.id and o.status <> 'annule' and o.closed_at is null
     limit 1
  ) x;
  return v;
end $$;

create or replace function public.client_place_order(p_token uuid, p_items jsonb, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid;
begin
  select * into t from public.resto_tables where qr_token = p_token and is_active;
  if t.id is null then
    raise exception 'QR invalide' using errcode = '22023';
  end if;
  if not public.check_throttle(t.code, 12, '1 minute') then
    raise exception 'Trop de commandes envoyées. Patientez une minute.' using errcode = '22023';
  end if;

  v_order := public.place_order_core(t.id, p_items, p_note, 'client', null);
  return jsonb_build_object('order_id', v_order,
                            'order', public.client_open_order(p_token));
end $$;

-- 5.3b Variante SANS jeton : le client choisit sa table dans la liste.
--      (demandé pour les clients qui n'ont pas scanné le QR) — même sécurité de prix,
--      même anti-spam : le code de table est simplement résolu ici, en base.
create or replace function public._client_order_json(p_table_id uuid)
returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(x) from (
    select o.id, o.status, o.subtotal, o.opened_at,
           coalesce((select jsonb_agg(jsonb_build_object(
                      'id', i.id, 'menu_item_id', i.menu_item_id, 'name', i.name_snapshot,
                      'price', i.unit_price, 'qty', i.qty, 'note', i.note) order by i.name_snapshot)
                     from public.order_items i where i.order_id = o.id), '[]'::jsonb) as items,
           coalesce((select sum(p.amount) from public.payments p where p.order_id = o.id), 0) as paid
      from public.orders o
     where o.table_id = p_table_id and o.status <> 'annule' and o.closed_at is null
     limit 1
  ) x
$$;

create or replace function public.client_open_order_by_table(p_code text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables;
begin
  select * into t from public.resto_tables where code = upper(btrim(coalesce(p_code, ''))) and is_active;
  if t.id is null then
    raise exception 'Table inconnue' using errcode = '22023';
  end if;
  return public._client_order_json(t.id);
end $$;

create or replace function public.client_place_order_by_table(p_code text, p_items jsonb, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid;
begin
  select * into t from public.resto_tables where code = upper(btrim(coalesce(p_code, ''))) and is_active;
  if t.id is null then
    raise exception 'Table inconnue ou fermée' using errcode = '22023';
  end if;
  if not public.check_throttle('T:' || t.code, 12, '1 minute') then
    raise exception 'Trop de commandes envoyées. Patientez une minute.' using errcode = '22023';
  end if;
  v_order := public.place_order_core(t.id, p_items, p_note, 'client', null);
  return jsonb_build_object('order_id', v_order, 'order', public._client_order_json(t.id));
end $$;

revoke all on function public._client_order_json(uuid) from public, anon, authenticated;
revoke all on function public.client_open_order_by_table(text) from public;
revoke all on function public.client_place_order_by_table(text, jsonb, text) from public;
grant execute on function public.client_open_order_by_table(text) to anon, authenticated;
grant execute on function public.client_place_order_by_table(text, jsonb, text) to anon, authenticated;

-- 5.4 API équipe (authenticated + rôle) : commande prise par un serveur
create or replace function public.staff_place_order(p_table_code text, p_items jsonb, p_note text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables;
begin
  if not public.is_team() then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  select * into t from public.resto_tables where code = upper(p_table_code);
  if t.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;
  return public.place_order_core(t.id, p_items, p_note, 'serveur', (select auth.uid()));
end $$;

-- 5.5 Changer le statut (Attente -> Prêt -> Servi)
create or replace function public.staff_set_status(p_order uuid, p_status public.order_status)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.has_role(array['admin','gerant','serveur','cuisine']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  update public.orders set status = p_status where id = p_order;
  if p_status = 'annule' then
    update public.orders set closed_at = now() where id = p_order and closed_at is null;
  end if;
end $$;

-- 5.6 Modifier la quantité d'une ligne / supprimer une ligne
create or replace function public.staff_set_item_qty(p_item uuid, p_qty smallint)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_qty is null or p_qty <= 0 then
    delete from public.order_items where id = p_item;
  else
    update public.order_items set qty = least(p_qty, 99) where id = p_item;
  end if;
end $$;

-- 5.7 Encaisser (contrôle : jamais plus que le reste à payer)
create or replace function public.staff_record_payment(p_order uuid, p_amount numeric, p_method public.payment_method, p_phone text default null)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_total numeric; v_paid numeric; v_left numeric;
begin
  if not public.has_role(array['admin','gerant','serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;

  select o.subtotal into v_total from public.orders o where o.id = p_order and o.status <> 'annule';
  if v_total is null then
    raise exception 'Commande inconnue ou annulée' using errcode = '22023';
  end if;

  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.order_id = p_order;
  v_left := v_total - v_paid;

  if p_amount is null or p_amount <= 0 then
    raise exception 'Montant invalide' using errcode = '22023';
  end if;
  if p_amount > v_left + 0.01 then
    raise exception 'Montant supérieur au reste à payer (% MRU)', round(v_left, 2) using errcode = '22023';
  end if;

  insert into public.payments (order_id, amount, method, phone, received_by)
  values (p_order, round(p_amount, 2), p_method, nullif(btrim(coalesce(p_phone, '')), ''), (select auth.uid()));

  return jsonb_build_object('paid', v_paid + round(p_amount, 2),
                            'left', round(greatest(v_left - p_amount, 0), 2));
end $$;

-- 5.7b Déplacer une commande ouverte vers une autre table
create or replace function public.staff_move_order(p_order uuid, p_table_code text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_target public.resto_tables; v_busy uuid;
begin
  if not public.is_team() then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_order is null or not exists (select 1 from public.orders o where o.id = p_order) then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;
  select * into v_target from public.resto_tables where code = upper(p_table_code) and is_active;
  if v_target.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;
  select o.id into v_busy from public.orders o
   where o.table_id = v_target.id and o.status <> 'annule' and o.closed_at is null and o.id <> p_order
   limit 1;
  if v_busy is not null then
    raise exception 'La table % a déjà une commande en cours', v_target.label using errcode = '22023';
  end if;
  update public.orders set table_id = v_target.id where id = p_order;
end $$;

-- 5.8 Annuler / supprimer une commande (admin ou gérant)
create or replace function public.staff_cancel_order(p_order uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_manager() then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  update public.orders set status = 'annule', closed_at = now() where id = p_order;
end $$;

create or replace function public.staff_delete_order(p_order uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_paid numeric;
begin
  if not public.is_manager() then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.order_id = p_order;
  if v_paid > 0 and not public.is_admin() then
    raise exception 'Commande déjà encaissée : réservé à l''admin' using errcode = '42501';
  end if;
  delete from public.orders where id = p_order;
end $$;

-- 5.9 Purger l'historique (admin seulement, et jamais les commandes du jour non soldées)
create or replace function public.staff_purge_history(p_before timestamptz default now() - interval '30 days')
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_count integer;
begin
  if not public.is_admin() then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  with d as (
    delete from public.orders
     where closed_at is not null and closed_at < p_before
     returning 1
  ) select count(*) into v_count from d;
  return v_count;
end $$;

-- 5.10 Donner un rôle à un compte déjà créé dans Authentication > Users
--      (à exécuter depuis le SQL Editor, jamais depuis le navigateur)
create or replace function public.promote_staff(p_email text, p_role public.staff_role, p_name text default null)
returns uuid
language plpgsql security definer set search_path = public, auth, pg_temp as $$
declare v_id uuid;
begin
  select u.id into v_id from auth.users u where lower(u.email) = lower(btrim(p_email));
  if v_id is null then
    raise exception 'Aucun compte avec l''email % — créez-le d''abord dans Authentication > Users', p_email;
  end if;
  insert into public.staff (id, full_name, role, is_active)
  values (v_id, coalesce(nullif(btrim(p_name), ''), split_part(p_email, '@', 1)), p_role, true)
  on conflict (id) do update set role = excluded.role, is_active = true, full_name = coalesce(excluded.full_name, public.staff.full_name);
  return v_id;
end $$;

revoke all on function public.promote_staff(text, public.staff_role, text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. VUES (lecture agrégée pour le tableau de bord)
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
       t.label as table_label,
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
  join public.resto_tables t on t.id = o.table_id;

grant select on public.v_orders_full to authenticated;

-- Liste publique des tables : code + libellé UNIQUEMENT (jamais qr_token,
-- sinon n'importe qui pourrait commander à la place d'une autre table).
create or replace view public.v_tables_public as
select t.code, t.label, t.seats
  from public.resto_tables t
 where t.is_active;

create or replace view public.v_revenue_by_day with (security_invoker = true) as
select (p.paid_at at time zone 'Africa/Nouakchott')::date as day,
       sum(p.amount) filter (where p.method = 'especes') as cash,
       sum(p.amount) as total,
       count(*) as ticket_lines
  from public.payments p
 group by 1;

create or replace view public.v_revenue_by_method with (security_invoker = true) as
select p.method, sum(p.amount) as total, count(*) as n
  from public.payments p
 group by 1;

-- ----------------------------------------------------------------------------
-- 7. ROW LEVEL SECURITY
-- ----------------------------------------------------------------------------
alter table public.staff           enable row level security;
alter table public.resto_tables    enable row level security;
alter table public.categories      enable row level security;
alter table public.menu_items      enable row level security;
alter table public.orders          enable row level security;
alter table public.order_items     enable row level security;
alter table public.payments        enable row level security;
alter table public.expenses        enable row level security;
alter table public.settings        enable row level security;
alter table public.client_throttle enable row level security;

-- Rien n'est lisible par défaut : on retire les droits, puis on les rend au cas par cas.
revoke all on all tables in schema public from anon, authenticated;
-- Les tables créées PLUS TARD ne seront pas ouvertes par défaut non plus.
alter default privileges in schema public revoke all on tables from anon, authenticated;

-- 7.1 staff : chacun voit sa ligne, l'admin voit tout
drop policy if exists staff_read_self on public.staff;
create policy staff_read_self on public.staff
  for select to authenticated
  using (id = (select auth.uid()) or public.is_admin());

-- L'équipe voit les noms + rôles de tous les employés (pas de secret : le
-- nom s'affiche déjà dans l'app). Nécessaire pour que l'historique montre
-- qui a pris chaque commande et qui a encaissé chaque paiement.
create policy staff_read_team on public.staff
  for select to authenticated
  using (public.is_team());

drop policy if exists staff_admin_write on public.staff;
create policy staff_admin_write on public.staff
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- Une règle RLS ne suffit pas : sans GRANT, authenticated ne peut pas lire
-- la table du tout (l'app voyait « Compte sans rôle actif » alors que les
-- lignes existent). Correctif 2026-11-19 (test bout en bout Café du Goût).
grant select on public.staff to authenticated;

-- 7.2 categories / menu_items / resto_tables / settings : lecture publique du catalogue
grant select on public.categories, public.menu_items to anon, authenticated;
grant select on public.settings to anon, authenticated;
-- Écriture : réservée à l'admin par les règles RLS (menu_admin, categories_admin, settings_admin, tables_admin)
grant insert, update, delete on public.menu_items, public.categories, public.settings, public.resto_tables to authenticated;
grant select on public.resto_tables to authenticated;

drop policy if exists categories_read on public.categories;
create policy categories_read on public.categories for select to anon, authenticated using (true);

drop policy if exists categories_admin on public.categories;
create policy categories_admin on public.categories for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists menu_read on public.menu_items;
create policy menu_read on public.menu_items for select to anon, authenticated
  using (is_available or public.is_team());

drop policy if exists menu_admin on public.menu_items;
create policy menu_admin on public.menu_items for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists tables_read on public.resto_tables;
-- Lu par l'équipe uniquement (contient qr_token). Les clients passent par v_tables_public
-- et par les fonctions client_* : le jeton n'est donc jamais exposé.
create policy tables_read on public.resto_tables for select to authenticated
  using (public.is_team());

drop policy if exists tables_admin on public.resto_tables;
create policy tables_admin on public.resto_tables for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists settings_read on public.settings;
create policy settings_read on public.settings for select to anon, authenticated using (true);

drop policy if exists settings_admin on public.settings;
create policy settings_admin on public.settings for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- 7.3 orders / order_items / payments : jamais d'accès direct pour anon.
--     Tout passe par les fonctions ci-dessus (SECURITY DEFINER + contrôles).
grant select on public.orders, public.order_items, public.payments to authenticated;

drop policy if exists orders_team on public.orders;
create policy orders_team on public.orders for select to authenticated
  using (public.is_team());

drop policy if exists order_items_team on public.order_items;
create policy order_items_team on public.order_items for select to authenticated
  using (public.is_team());

drop policy if exists payments_team on public.payments;
create policy payments_team on public.payments for select to authenticated
  using (public.is_team()); -- toute l'équipe (admin, gérant, serveur, cuisine) : sinon le serveur voyait ses tickets « non payé » alors que le paiement était enregistré. Correctif 2026-11-19.

-- 7.4 expenses : admin (écriture) / admin + gérant (lecture)
grant select, insert, update, delete on public.expenses to authenticated;

drop policy if exists expenses_read on public.expenses;
create policy expenses_read on public.expenses for select to authenticated
  using (public.is_manager());

drop policy if exists expenses_admin_write on public.expenses;
create policy expenses_admin_write on public.expenses for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- 7.5 Vues : on n'accorde l'accès qu'aux personnes connectées
grant select on public.v_tables_public to anon, authenticated;
grant select on public.v_orders_full, public.v_revenue_by_day, public.v_revenue_by_method to authenticated;

-- 7.6 client_throttle : personne (uniquement via les fonctions security definer)
-- ----------------------------------------------------------------------------
-- 8. DROITS D'EXÉCUTION DES FONCTIONS
-- ----------------------------------------------------------------------------
revoke all on function public.client_table_info(uuid) from public;
revoke all on function public.client_open_order(uuid) from public;
revoke all on function public.client_place_order(uuid, jsonb, text) from public;
revoke all on function public.place_order_core(uuid, jsonb, text, text, uuid) from public;
revoke all on function public.check_throttle(text, integer, interval) from public;
revoke all on function public.staff_place_order(text, jsonb, text) from public;
revoke all on function public.staff_set_status(uuid, public.order_status) from public;
revoke all on function public.staff_set_item_qty(uuid, smallint) from public;
revoke all on function public.staff_record_payment(uuid, numeric, public.payment_method, text) from public;
revoke all on function public.staff_move_order(uuid, text) from public;
revoke all on function public.staff_cancel_order(uuid) from public;
revoke all on function public.staff_delete_order(uuid) from public;
revoke all on function public.staff_purge_history(timestamptz) from public;

grant execute on function public.client_table_info(uuid) to anon, authenticated;
grant execute on function public.client_open_order(uuid) to anon, authenticated;
grant execute on function public.client_place_order(uuid, jsonb, text) to anon, authenticated;

grant execute on function public.staff_place_order(text, jsonb, text) to authenticated;
grant execute on function public.staff_set_status(uuid, public.order_status) to authenticated;
grant execute on function public.staff_set_item_qty(uuid, smallint) to authenticated;
grant execute on function public.staff_record_payment(uuid, numeric, public.payment_method, text) to authenticated;
grant execute on function public.staff_move_order(uuid, text) to authenticated;
grant execute on function public.staff_cancel_order(uuid) to authenticated;
grant execute on function public.staff_delete_order(uuid) to authenticated;
grant execute on function public.staff_purge_history(timestamptz) to authenticated;

-- place_order_core et check_throttle restent internes (non appelables depuis l'API)
revoke all on function public.place_order_core(uuid, jsonb, text, text, uuid) from anon, authenticated;
revoke all on function public.check_throttle(text, integer, interval) from anon, authenticated;

-- ----------------------------------------------------------------------------
-- 9. STORAGE (photos des plats)
--    Si cette section renvoie une erreur "must be owner of table objects" (cela dépend
--    des versions de Supabase), fais-le à la main : Storage > New bucket > "menu", Public,
--    puis Storage > Policies > New policy (lecture publique / écriture admin).
--    Bucket public en lecture (les images du menu sont visibles par les clients),
--    écriture réservée à l'admin, taille max 2 Mo, types image uniquement.
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('menu', 'menu', true, 2097152, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update
  set public = true,
      file_size_limit = 2097152,
      allowed_mime_types = array['image/jpeg','image/png','image/webp'];

drop policy if exists menu_images_public_read on storage.objects;
create policy menu_images_public_read on storage.objects
  for select to anon, authenticated
  using (bucket_id = 'menu');

drop policy if exists menu_images_admin_write on storage.objects;
create policy menu_images_admin_write on storage.objects
  for insert to authenticated
  with check (bucket_id = 'menu' and public.is_admin());

drop policy if exists menu_images_admin_update on storage.objects;
create policy menu_images_admin_update on storage.objects
  for update to authenticated
  using (bucket_id = 'menu' and public.is_admin());

drop policy if exists menu_images_admin_delete on storage.objects;
create policy menu_images_admin_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'menu' and public.is_admin());

-- ----------------------------------------------------------------------------
-- §4 — 4_security_hardening.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
--  CAFÉ DUGOUT — DURCISSEMENT SÉCURITÉ (migration 4)
--  À coller dans : Supabase Dashboard > SQL Editor > New query > Run
--  Idempotent : peut être relancé sans casser les données.
--
--  Contenu :
--    1. Idempotence des commandes (client_ref)      -> pas de doublon hors-ligne
--    2. Compteurs de débit en base (check_rate_limit)
--    3. Intents de paiement (payment_intents)
--    4. Journal des webhooks + unicité anti-rejeu (webhook_events)
--    5. webhook_apply_payment() : application vérifiée d'un paiement
--    6. client_place_order_secure() : point d'entrée unique et validé
--    7. Hygiène des droits (GRANT/REVOKE)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. IDEMPOTENCE : une commande envoyée deux fois = une seule en base
-- ----------------------------------------------------------------------------
alter table public.orders add column if not exists client_ref uuid;
create unique index if not exists orders_client_ref_uniq
  on public.orders (client_ref) where client_ref is not null;

comment on column public.orders.client_ref is
  'UUID généré par le téléphone (file d''attente hors-ligne). Contrainte unique = anti-doublon.';

-- ----------------------------------------------------------------------------
-- 2. LIMITATION DE DÉBIT EN BASE
--    Complète le rate limiting de l'API (l'app peut être contournée :
--    un attaquant peut appeler Supabase directement avec la clé anon).
-- ----------------------------------------------------------------------------
create table if not exists public.rate_limits (
  key          text primary key,
  hits         integer not null default 0,
  window_start timestamptz not null default now()
);
alter table public.rate_limits enable row level security;
-- aucune policy : table interne, accessible seulement aux fonctions security definer

create or replace function public.check_rate_limit(p_key text, p_max integer, p_window interval)
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare r public.rate_limits;
begin
  insert into public.rate_limits (key) values (left(p_key, 200))
    on conflict (key) do nothing;

  select * into r from public.rate_limits where key = left(p_key, 200) for update;

  -- fenêtre expirée : on repart de zéro
  if r.window_start < now() - p_window then
    update public.rate_limits set hits = 1, window_start = now() where key = r.key;
    return true;
  end if;

  if r.hits >= p_max then
    return false;
  end if;

  update public.rate_limits set hits = r.hits + 1 where key = r.key;
  return true;
end $$;

revoke all on function public.check_rate_limit(text, integer, interval) from public;
grant execute on function public.check_rate_limit(text, integer, interval) to anon, authenticated, service_role;

-- purge périodique (à planifier une fois/jour depuis le dashboard, ou via pg_cron)
create or replace function public.purge_rate_limits()
returns void language sql security definer set search_path = public as $$
  delete from public.rate_limits where window_start < now() - interval '1 hour';
$$;
revoke all on function public.purge_rate_limits() from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. INTENTS DE PAIEMENT
--    Un "intent" = « la commande X doit être payée Y MRU par l'opérateur Z ».
--    Le webhook de l'opérateur ne fait que confirmer cet intent : il ne peut
--    ni inventer un montant, ni payer une commande qui n'a pas été ouverte.
-- ----------------------------------------------------------------------------
create table if not exists public.payment_intents (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references public.orders (id) on delete cascade,
  provider   text not null check (provider in ('bankily', 'masrivi', 'sedad', 'click')),
  amount     numeric(10, 2) not null check (amount > 0),
  reference  text not null,
  status     text not null default 'pending' check (status in ('pending', 'paid', 'failed', 'refunded')),
  created_at timestamptz not null default now(),
  paid_at    timestamptz,
  constraint payment_intents_ref_uniq unique (provider, reference)
);
alter table public.payment_intents enable row level security;
-- aucune policy : seul le service_role (webhooks) et les fonctions ci-dessous y accèdent

create index if not exists payment_intents_order_idx on public.payment_intents (order_id);

-- Création d'un intent par l'équipe (POS) : renvoie la référence à transmettre
-- à l'opérateur de paiement.
create or replace function public.staff_create_payment_intent(
  p_order uuid, p_provider text, p_amount numeric default null, p_reference text default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_role public.staff_role; v_total numeric; v_paid numeric; v_left numeric;
        v_amount numeric; v_ref text; v_id uuid;
begin
  select role into v_role from public.staff where id = auth.uid() and is_active;
  if v_role is null or v_role not in ('admin', 'gerant', 'serveur') then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_provider not in ('bankily', 'masrivi', 'sedad', 'click') then
    raise exception 'Opérateur inconnu' using errcode = '22023';
  end if;

  select subtotal into v_total from public.orders where id = p_order;
  if v_total is null then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;
  select coalesce(sum(amount), 0) into v_paid from public.payments where order_id = p_order;
  v_left := round(v_total - v_paid, 2);
  if v_left <= 0 then
    raise exception 'Commande déjà payée' using errcode = '22023';
  end if;

  v_amount := round(coalesce(p_amount, v_left), 2);
  if v_amount <= 0 or v_amount > v_left + 0.01 then
    raise exception 'Montant invalide (reste à payer : % MRU)', v_left using errcode = '22023';
  end if;

  v_ref := coalesce(nullif(btrim(p_reference), ''), 'CC-' || substr(replace(p_order::text, '-', ''), 1, 8) || '-' || floor(random() * 100000)::text);

  insert into public.payment_intents (order_id, provider, amount, reference)
  values (p_order, p_provider, v_amount, v_ref)
  returning id into v_id;

  return jsonb_build_object('intent_id', v_id, 'reference', v_ref, 'amount', v_amount, 'provider', p_provider);
end $$;

revoke all on function public.staff_create_payment_intent(uuid, text, numeric, text) from public, anon;
grant execute on function public.staff_create_payment_intent(uuid, text, numeric, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. JOURNAL DES WEBHOOKS (idempotence + piste d'audit)
-- ----------------------------------------------------------------------------
create table if not exists public.webhook_events (
  id          bigserial primary key,
  provider    text not null,
  event_id    text not null,
  reference   text,
  amount      numeric(10, 2),
  status      text,
  payload     jsonb not null,
  received_at timestamptz not null default now(),
  constraint webhook_events_uniq unique (provider, event_id)
);
alter table public.webhook_events enable row level security;
-- aucune policy : service_role uniquement

create index if not exists webhook_events_received_idx on public.webhook_events (received_at desc);

-- ----------------------------------------------------------------------------
-- 5. APPLICATION D'UN PAIEMENT CONFIRMÉ PAR UN WEBHOOK
--    security definer + EXECUTE réservé au service_role : appelée uniquement
--    par /api/payments/webhook/[provider], après vérification de la signature.
--
--    Garanties :
--      - un même event_id n'est jamais traité deux fois (contrainte unique)
--      - le montant reçu doit correspondre à l'intent (tolérance 1 centime)
--      - le paiement ne peut pas dépasser le reste à payer
--      - tout est tracé (webhook_events.payload)
-- ----------------------------------------------------------------------------
create or replace function public.webhook_apply_payment(
  p_provider text, p_event_id text, p_reference text, p_amount numeric,
  p_status text, p_payload jsonb
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_intent public.payment_intents; v_total numeric; v_paid numeric; v_left numeric; v_take numeric;
begin
  -- 5.1 idempotence : l'insertion échoue silencieusement si l'événement existe déjà
  insert into public.webhook_events (provider, event_id, reference, amount, status, payload)
  values (p_provider, p_event_id, p_reference, p_amount, p_status, coalesce(p_payload, '{}'::jsonb))
  on conflict (provider, event_id) do nothing;

  if not found then
    return jsonb_build_object('duplicate', true, 'result', 'already_processed');
  end if;

  -- 5.2 l'intent correspondant doit exister (référence + opérateur)
  select * into v_intent from public.payment_intents
   where provider = p_provider and reference = p_reference
   for update;

  if v_intent.id is null then
    return jsonb_build_object('duplicate', false, 'result', 'no_intent');
  end if;

  if p_status <> 'paid' then
    update public.payment_intents set status = p_status where id = v_intent.id;
    return jsonb_build_object('duplicate', false, 'result', p_status);
  end if;

  if v_intent.status = 'paid' then
    return jsonb_build_object('duplicate', false, 'result', 'already_paid');
  end if;

  -- 5.3 le montant annoncé par l'opérateur doit être celui de l'intent
  if abs(coalesce(p_amount, 0) - v_intent.amount) > 0.01 then
    update public.payment_intents set status = 'failed' where id = v_intent.id;
    return jsonb_build_object('duplicate', false, 'result', 'amount_mismatch');
  end if;

  -- 5.4 on n'encaisse jamais plus que le reste à payer
  select subtotal into v_total from public.orders where id = v_intent.order_id;
  select coalesce(sum(amount), 0) into v_paid from public.payments where order_id = v_intent.order_id;
  v_left := round(coalesce(v_total, 0) - v_paid, 2);
  if v_left <= 0 then
    update public.payment_intents set status = 'paid', paid_at = now() where id = v_intent.id;
    return jsonb_build_object('duplicate', false, 'result', 'nothing_left');
  end if;
  v_take := least(v_intent.amount, v_left);

  insert into public.payments (order_id, amount, method, phone, received_by)
  values (v_intent.order_id, v_take, p_provider::public.payment_method, null, null);

  update public.payment_intents set status = 'paid', paid_at = now() where id = v_intent.id;

  return jsonb_build_object(
    'duplicate', false, 'result', 'paid',
    'order_id', v_intent.order_id, 'amount', v_take, 'provider', p_provider
  );
end $$;

revoke all on function public.webhook_apply_payment(text, text, text, numeric, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.webhook_apply_payment(text, text, text, numeric, text, jsonb)
  to service_role;

-- ----------------------------------------------------------------------------
-- 6. POINT D'ENTRÉE UNIQUE DES COMMANDES CLIENT
--    Appelée par /api/orders (validateurs Zod + rate limiting déjà passés).
--    Re-vérifie TOUT en base : table active, produits existants et disponibles,
--    prix relus dans menu_items, quantités bornées, débit, idempotence.
-- ----------------------------------------------------------------------------
create or replace function public.client_place_order_secure(
  p_code text default null,
  p_token text default null,
  p_items jsonb default '[]'::jsonb,
  p_note text default null,
  p_client_ref uuid default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid; v_existing uuid; v_item jsonb; v_qty int;
begin
  -- 6.0 idempotence : si ce client_ref a déjà produit une commande, on renvoie la même
  if p_client_ref is not null then
    select o.id into v_existing from public.orders o where o.client_ref = p_client_ref;
    if v_existing is not null then
      return jsonb_build_object(
        'order_id', v_existing,
        'order', public._client_order_json((select table_id from public.orders where id = v_existing)),
        'duplicate', true
      );
    end if;
  end if;

  -- 6.1 résolution de la table : jeton QR (secret) OU code fourni par le client
  if p_token is not null and btrim(p_token) <> '' then
    begin
      select * into t from public.resto_tables
       where qr_token = btrim(p_token)::uuid and is_active;
    exception when invalid_text_representation then
      raise exception 'QR invalide' using errcode = '22023';
    end;
  elsif p_code is not null and btrim(p_code) <> '' then
    select * into t from public.resto_tables
     where code = upper(btrim(p_code)) and is_active;
  end if;

  if t.id is null then
    raise exception 'Table inconnue ou fermée' using errcode = '22023';
  end if;

  -- 6.2 débit : 10 envois/minute par table (en plus du throttle applicatif)
  if not public.check_rate_limit('order:' || t.code, 10, '1 minute') then
    raise exception 'Trop de commandes envoyées. Patientez une minute.' using errcode = '22023';
  end if;

  -- 6.3 forme des articles (le détail prix est fait par place_order_core)
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Panier vide' using errcode = '22023';
  end if;
  if jsonb_array_length(p_items) > 30 then
    raise exception 'Trop d''articles (30 max)' using errcode = '22023';
  end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    begin
      perform (v_item ->> 'menu_item_id')::uuid;
    exception when others then
      raise exception 'Article invalide' using errcode = '22023';
    end;
    v_qty := coalesce((v_item ->> 'qty')::int, 0);
    if v_qty < 1 or v_qty > 20 then
      raise exception 'Quantité invalide (1 à 20)' using errcode = '22023';
    end if;
  end loop;

  -- 6.4 création (prix relus en base, totaux recalculés par trigger)
  v_order := public.place_order_core(t.id, p_items, p_note, 'client', null);

  if p_client_ref is not null then
    update public.orders set client_ref = p_client_ref
     where id = v_order and client_ref is null;
  end if;

  return jsonb_build_object(
    'order_id', v_order,
    'order', public._client_order_json(t.id),
    'duplicate', false
  );
end $$;

revoke all on function public.client_place_order_secure(text, text, jsonb, text, uuid) from public;
grant execute on function public.client_place_order_secure(text, text, jsonb, text, uuid)
  to anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 7. HYGIÈNE DES DROITS
-- ----------------------------------------------------------------------------

-- 7.1 Les chemins historiques restent ouverts pour compatibilité (ancienne
--     version « 1 fichier HTML »). Une fois que tout le monde utilise l'app
--     Next.js / PWA, décommentez les deux lignes ci-dessous : les commandes ne
--     pourront alors passer QUE par /api/orders (validation + débit + idempotence).
--
-- revoke execute on function public.client_place_order(uuid, jsonb, text) from anon, authenticated;
-- revoke execute on function public.client_place_order_by_table(text, jsonb, text) from anon, authenticated;

-- 7.2 Aucune fonction d'administration ne doit être exécutable par Anon.
revoke execute on function public.promote_staff(text, public.staff_role, text) from anon;
revoke all on function public.purge_rate_limits() from anon, authenticated;

-- 7.3 La table resto_tables contient les jetons QR (secrets) : le rôle public
--     n'y accède pas, seulement au minimum utile via la vue v_tables_public
--     (code + libellé). L'équipe connectée garde l'accès complet.
revoke select on public.resto_tables from anon;
grant select (code, label, seats, is_active) on public.resto_tables to authenticated;

-- 7.4 Rappel : la clé service_role ne doit JAMAIS être exposée au navigateur.
--     (contrôle de bon sens, visible dans les logs du SQL Editor)

-- ----------------------------------------------------------------------------
-- 8. VÉRIFICATION
-- ----------------------------------------------------------------------------
select
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('check_rate_limit', 'webhook_apply_payment',
                        'client_place_order_secure', 'staff_create_payment_intent')) as fonctions_installees,
  (select count(*) from information_schema.tables
    where table_schema = 'public'
      and table_name in ('payment_intents', 'webhook_events', 'rate_limits')) as tables_creees,
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'orders' and column_name = 'client_ref') as colonne_client_ref;
-- Attendu : 4 | 3 | 1

-- ----------------------------------------------------------------------------
-- §5 — 5_category_icons.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
-- CAFÉ DUGOUT — 5. Icônes de rubriques modifiables depuis l'admin
-- À exécuter une fois (SQL Editor). Réutilise le bucket public « menu » (PNG/JPG/WebP, 2 Mo).
-- ============================================================================
alter table public.categories add column if not exists icon_url text;

-- Lecture publique : déjà couverte par le grant select de 1_schema.sql.
-- Écriture : réservée à l'admin (policy categories_admin) + droit de colonne explicite.
grant update (icon_url) on public.categories to authenticated;

comment on column public.categories.icon_url is
  'URL publique (bucket menu/icones/…) de l''icône ronde affichée en haut du menu client ; null = icône par défaut.';

-- ----------------------------------------------------------------------------
-- §6 — 6_inventory.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
-- CAFÉ DUGOUT — 6. Inventaire du magasin (entrées, sorties vers le restaurant, stock)
-- À exécuter une fois dans le SQL Editor (après 1_schema.sql). Réservé admin + gérant.
--
-- Principe : le stock n'est JAMAIS saisi à la main. Il est la somme d'un registre
-- de mouvements (stock_movements) qu'on ne modifie ni ne supprime :
--   entree     (+)  marchandise reçue au magasin (achat fournisseur)
--   sortie     (-)  marchandise sortie du magasin vers le restaurant (cuisine, bar, salle)
--   ajustement (±)  correction après comptage physique / casse / péremption
-- Une sortie supérieure au stock disponible est refusée par la base.
-- ============================================================================

create table if not exists public.stock_items (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(btrim(name)) between 1 and 80),
  unit       text not null default 'unité' check (char_length(unit) between 1 and 20),
  category   text check (category is null or char_length(category) <= 40),
  min_qty    numeric(12,3) not null default 0 check (min_qty >= 0),   -- seuil d'alerte « stock bas »
  is_active  boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists stock_items_name_uq on public.stock_items (lower(btrim(name)));

create table if not exists public.stock_movements (
  id         uuid primary key default gen_random_uuid(),
  item_id    uuid not null references public.stock_items (id) on delete restrict,
  kind       text not null check (kind in ('entree', 'sortie', 'ajustement')),
  qty        numeric(12,3) not null check (qty <> 0),                  -- signée : + entrée, - sortie
  unit_cost  numeric(12,2) check (unit_cost is null or unit_cost >= 0), -- MRU / unité (entrées)
  party      text check (party is null or char_length(party) <= 80),   -- fournisseur (entrée) / destination (sortie)
  note       text check (note is null or char_length(note) <= 200),
  by_name    text,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  moved_at   timestamptz not null default now(),
  constraint stock_sign_ck check ((kind = 'entree' and qty > 0) or (kind = 'sortie' and qty < 0) or kind = 'ajustement')
);
create index if not exists stock_movements_item_idx on public.stock_movements (item_id, moved_at desc);
create index if not exists stock_movements_date_idx on public.stock_movements (moved_at desc);

-- ---------------------------------------------------------------- sécurité (RLS)
alter table public.stock_items     enable row level security;
alter table public.stock_movements enable row level security;
revoke all on public.stock_items, public.stock_movements from anon;
revoke all on public.stock_items, public.stock_movements from authenticated;
grant select, insert, update on public.stock_items to authenticated;   -- pas de delete : on archive
grant select on public.stock_movements to authenticated;               -- écriture uniquement via les fonctions ci-dessous

drop policy if exists stock_items_read   on public.stock_items;
drop policy if exists stock_items_insert on public.stock_items;
drop policy if exists stock_items_update on public.stock_items;
create policy stock_items_read   on public.stock_items for select to authenticated using (public.is_manager());
create policy stock_items_insert on public.stock_items for insert to authenticated with check (public.is_manager());
create policy stock_items_update on public.stock_items for update to authenticated
  using (public.is_manager()) with check (public.is_manager());

drop policy if exists stock_movements_read on public.stock_movements;
create policy stock_movements_read on public.stock_movements for select to authenticated using (public.is_manager());

-- ---------------------------------------------------------------- vue « stock actuel »
create or replace view public.v_stock with (security_invoker = on) as
select
  i.id, i.name, i.unit, i.category, i.min_qty, i.is_active,
  coalesce(sum(m.qty), 0)::numeric(12,3)                                  as qty_on_hand,
  coalesce(sum(m.qty)  filter (where m.kind = 'entree'), 0)::numeric(12,3) as total_in,
  coalesce(-sum(m.qty) filter (where m.kind = 'sortie'), 0)::numeric(12,3) as total_out,
  max(m.moved_at) filter (where m.kind = 'entree')                        as last_in_at,
  max(m.moved_at) filter (where m.kind = 'sortie')                        as last_out_at,
  (array_agg(m.unit_cost order by m.moved_at desc)
     filter (where m.kind = 'entree' and m.unit_cost is not null))[1]     as last_unit_cost,
  (i.min_qty > 0 and coalesce(sum(m.qty), 0) <= i.min_qty)                as is_low
from public.stock_items i
left join public.stock_movements m on m.item_id = i.id
group by i.id;
grant select on public.v_stock to authenticated;

-- ---------------------------------------------------------------- entrée / sortie
create or replace function public.staff_stock_move(
  p_item      uuid,
  p_kind      text,            -- 'entree' | 'sortie'
  p_qty       numeric,         -- toujours positif
  p_unit_cost numeric default null,
  p_party     text    default null,
  p_note      text    default null
) returns numeric              -- nouveau stock de l'article
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_stock numeric; v_signed numeric;
begin
  if not public.is_manager() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  if p_kind not in ('entree', 'sortie') then raise exception 'Type de mouvement invalide'; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Quantité invalide'; end if;

  perform 1 from public.stock_items where id = p_item and is_active for update;   -- verrou anti double sortie
  if not found then raise exception 'Article introuvable'; end if;

  select coalesce(sum(qty), 0) into v_stock from public.stock_movements where item_id = p_item;
  v_signed := case when p_kind = 'entree' then p_qty else -p_qty end;
  if p_kind = 'sortie' and v_stock + v_signed < 0 then
    raise exception 'Stock insuffisant : % disponible', v_stock;
  end if;

  insert into public.stock_movements (item_id, kind, qty, unit_cost, party, note, by_name)
  values (p_item, p_kind, v_signed,
          case when p_kind = 'entree' then p_unit_cost end,
          nullif(btrim(p_party), ''), nullif(btrim(p_note), ''),
          (select full_name from public.staff where id = auth.uid()));
  return v_stock + v_signed;
end $$;

-- ---------------------------------------------------------------- comptage physique
create or replace function public.staff_stock_count(p_item uuid, p_counted numeric, p_note text default null)
returns numeric
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_stock numeric; v_delta numeric;
begin
  if not public.is_manager() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  if p_counted is null or p_counted < 0 then raise exception 'Quantité comptée invalide'; end if;

  perform 1 from public.stock_items where id = p_item and is_active for update;
  if not found then raise exception 'Article introuvable'; end if;

  select coalesce(sum(qty), 0) into v_stock from public.stock_movements where item_id = p_item;
  v_delta := p_counted - v_stock;
  if v_delta <> 0 then
    insert into public.stock_movements (item_id, kind, qty, note, by_name)
    values (p_item, 'ajustement', v_delta, coalesce(nullif(btrim(p_note), ''), 'Inventaire physique'),
            (select full_name from public.staff where id = auth.uid()));
  end if;
  return p_counted;
end $$;

revoke all on function public.staff_stock_move(uuid, text, numeric, numeric, text, text) from public, anon;
revoke all on function public.staff_stock_count(uuid, numeric, text) from public, anon;
grant execute on function public.staff_stock_move(uuid, text, numeric, numeric, text, text) to authenticated;
grant execute on function public.staff_stock_count(uuid, numeric, text) to authenticated;

-- ---------------------------------------------------------------- articles de départ (stock à 0)
insert into public.stock_items (name, unit, category, min_qty) values
  ('Café en grains', 'kg', 'Boissons', 2),   ('Lait', 'L', 'Boissons', 10),
  ('Sucre', 'kg', 'Épicerie', 5),            ('Thé', 'paquet', 'Boissons', 5),
  ('Farine', 'kg', 'Épicerie', 10),          ('Huile', 'L', 'Épicerie', 5),
  ('Poulet', 'kg', 'Viandes', 5),            ('Viande hachée', 'kg', 'Viandes', 5),
  ('Pain', 'unité', 'Boulangerie', 30),      ('Œufs', 'plaquette', 'Épicerie', 3),
  ('Pommes de terre', 'kg', 'Légumes', 10),  ('Gobelets et emballages', 'paquet', 'Emballages', 5)
on conflict do nothing;

-- ----------------------------------------------------------------------------
-- §7 — 7_staff_only.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
-- CAFÉ DUGOUT — 7. Commandes et paiements réservés à l'équipe (pas de QR / pas de commande client)
-- À exécuter une fois dans le SQL Editor (après 1 à 6).
--
--   Prendre une commande ........ serveur, gérant, admin
--   Encaisser (paiement) ........ serveur, gérant, admin      (déjà le cas : staff_record_payment)
--   Annuler / supprimer ......... gérant, admin               (déjà le cas)
--   Cuisine ..................... voit les commandes et passe « Attente » <-> « Prêt » uniquement
--   Clients ..................... consultent le menu, ne peuvent plus créer de commande
-- ============================================================================

-- 1. Plus aucune commande publique : on retire le droit d'exécution (anon + connectés + public).
do $$
declare r record;
begin
  for r in
    select p.oid::regprocedure as fn
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in ('client_place_order', 'client_place_order_by_table', 'client_place_order_secure')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', r.fn);
  end loop;
end $$;

-- 2. Prendre une commande : serveur, gérant, admin (plus la cuisine).
create or replace function public.staff_place_order(p_table_code text, p_items jsonb, p_note text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables;
begin
  if not public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    raise exception 'Non autorisé : seuls les serveurs, le gérant et l''admin prennent les commandes' using errcode = '42501';
  end if;
  select * into t from public.resto_tables where code = upper(p_table_code);
  if t.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;
  return public.place_order_core(t.id, p_items, p_note, 'serveur', (select auth.uid()));
end $$;

-- 3. Changer de table : serveur, gérant, admin.
create or replace function public.staff_move_order(p_order uuid, p_table_code text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_target public.resto_tables; v_busy uuid;
begin
  if not public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_order is null or not exists (select 1 from public.orders o where o.id = p_order) then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;
  select * into v_target from public.resto_tables where code = upper(p_table_code) and is_active;
  if v_target.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;
  select o.id into v_busy from public.orders o
   where o.table_id = v_target.id and o.status <> 'annule' and o.closed_at is null and o.id <> p_order
   limit 1;
  if v_busy is not null then
    raise exception 'La table % a déjà une commande en cours', v_target.label using errcode = '22023';
  end if;
  update public.orders set table_id = v_target.id where id = p_order;
end $$;

-- 4. Statut : la cuisine ne peut que « Attente » / « Prêt » ; servi et annulé = serveur, gérant, admin.
create or replace function public.staff_set_status(p_order uuid, p_status public.order_status)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    null;
  elsif public.has_role(array['cuisine']::public.staff_role[]) and p_status in ('attente', 'pret') then
    null;
  else
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  update public.orders set status = p_status where id = p_order;
  if p_status = 'annule' then
    update public.orders set closed_at = now() where id = p_order and closed_at is null;
  end if;
end $$;

-- Vérification : doit renvoyer 0 ligne (aucune fonction de commande client ne reste ouverte au public).
select p.proname, has_function_privilege('anon', p.oid, 'execute') as anon_peut_executer
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname like 'client_place_order%'
   and has_function_privilege('anon', p.oid, 'execute');

-- ----------------------------------------------------------------------------
-- §8 — 8_comptes_et_bons.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
-- CAFÉ DUGOUT — 8. Comptes par code à 4 chiffres + bon imprimé à chaque commande
-- À exécuter une fois dans le SQL Editor (après 1 à 7).
--
-- Mots de passe (à saisir sur la page de connexion, après avoir choisi le profil) :
--     comptes génériques désactivés par ridwane_seed.sql — utiliser Admin / Serveuse 1 Ridwane
-- Le fichier peut être relancé : il met à jour les mots de passe des comptes existants.
-- Pour changer un mot de passe plus tard : voir la section 4 en bas du fichier.
-- ============================================================================

-- ---------------------------------------------------------------- 1. Comptes
do $$
declare r record; v_id uuid;
begin
  perform set_config('search_path', 'public, extensions, auth, pg_temp', true);   -- crypt() / gen_salt()

  for r in
    select * from (values
      ('admin@dugout.mr',   'PIN_A_CHANGER_1', 'admin',   'Admin'),
      ('gerant@dugout.mr',  'PIN_A_CHANGER_2', 'gerant',  'Gérant'),
      ('serveur@dugout.mr', 'PIN_A_CHANGER_3', 'serveur', 'Serveur'),
      ('cuisine@dugout.mr', 'PIN_A_CHANGER_4', 'cuisine', 'Cuisine')
    ) as t(email, pin, role_name, label)
  loop
    select id into v_id from auth.users where email = r.email;
    if v_id is null then
      v_id := gen_random_uuid();
      insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
                              raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
                              confirmation_token, recovery_token, email_change_token_new, email_change)
      values ('00000000-0000-0000-0000-000000000000', v_id, 'authenticated', 'authenticated', r.email,
              crypt(r.pin, gen_salt('bf')), now(),
              '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');
      insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
      values (gen_random_uuid(), v_id, v_id::text,
              jsonb_build_object('sub', v_id::text, 'email', r.email, 'email_verified', true),
              'email', now(), now(), now());
    else
      update auth.users
         set encrypted_password = crypt(r.pin, gen_salt('bf')),
             email_confirmed_at = coalesce(email_confirmed_at, now()), updated_at = now()
       where id = v_id;
    end if;

    insert into public.staff (id, full_name, role, is_active)
    values (v_id, r.label, r.role_name::public.staff_role, true)
    on conflict (id) do update set role = excluded.role, full_name = excluded.full_name, is_active = true;
  end loop;

  -- Anciens comptes de test en @gmail.com : adresses réelles appartenant à d'autres personnes
  -- (une réinitialisation de mot de passe leur serait envoyée) -> on les supprime.
  begin
    delete from auth.users where email in ('admin@gmail.com', 'serveuse@gmail.com');
  exception when foreign_key_violation then
    raise notice 'Anciens comptes gmail conservés (des commandes y sont rattachées) : désactivez-les dans Authentication > Users.';
  end;
end $$;

-- ---------------------------------------------------------------- 2. Bons de commande
create table if not exists public.order_tickets (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references public.orders (id) on delete cascade,
  order_no    bigint,
  table_label text not null,
  by_name     text,                         -- qui a lancé la commande
  by_role     text,                         -- admin / gerant / serveur
  lines       jsonb not null,               -- [{name, qty, note}]
  note        text,
  created_at  timestamptz not null default now(),
  printed_at  timestamptz                   -- null = pas encore imprimé
);
create index if not exists order_tickets_pending_idx on public.order_tickets (created_at) where printed_at is null;
create index if not exists order_tickets_order_idx   on public.order_tickets (order_id);

alter table public.order_tickets enable row level security;
revoke all on public.order_tickets from anon, authenticated;
grant select on public.order_tickets to authenticated;
drop policy if exists order_tickets_read on public.order_tickets;
create policy order_tickets_read on public.order_tickets for select to authenticated using (public.is_team());

-- Prendre une commande (serveur, gérant, admin) : crée aussi le bon à imprimer.
create or replace function public.staff_place_order(p_table_code text, p_items jsonb, p_note text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid; v_lines jsonb; v_by text; v_role text;
begin
  if not public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    raise exception 'Non autorisé : seuls les serveurs, le gérant et l''admin prennent les commandes' using errcode = '42501';
  end if;
  select * into t from public.resto_tables where code = upper(p_table_code);
  if t.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;

  v_order := public.place_order_core(t.id, p_items, p_note, 'serveur', (select auth.uid()));

  select coalesce(jsonb_agg(jsonb_build_object(
           'name', m.name,
           'qty',  greatest(1, least(99, coalesce((e->>'qty')::int, 1))),
           'note', nullif(btrim(coalesce(e->>'note', '')), '')) order by m.name), '[]'::jsonb)
    into v_lines
    from jsonb_array_elements(p_items) e
    join public.menu_items m on m.id = (e->>'menu_item_id')::uuid;

  select s.full_name, s.role::text into v_by, v_role from public.staff s where s.id = auth.uid();

  insert into public.order_tickets (order_id, order_no, table_label, by_name, by_role, lines, note)
  values (v_order, (select o.order_no from public.orders o where o.id = v_order), t.label,
          v_by, v_role, v_lines, nullif(btrim(coalesce(p_note, '')), ''));
  return v_order;
end $$;

-- Le poste d'impression « réclame » les bons non imprimés (un seul poste imprime chaque bon).
create or replace function public.staff_claim_tickets(p_limit int default 10)
returns setof public.order_tickets
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_team() then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  return query
    with c as (
      select id from public.order_tickets
       where printed_at is null and created_at > now() - interval '12 hours'
       order by created_at
       limit least(greatest(p_limit, 1), 20)
       for update skip locked)
    update public.order_tickets t set printed_at = now() from c where t.id = c.id returning t.*;
end $$;

revoke all on function public.staff_claim_tickets(int) from public, anon;
grant execute on function public.staff_claim_tickets(int) to authenticated;

-- ---------------------------------------------------------------- 3. Vérification (doit lister 4 comptes)
select u.email, s.role, s.full_name, s.is_active
  from auth.users u join public.staff s on s.id = u.id
 where u.email like '%@dugout.mr' order by s.role;

-- ---------------------------------------------------------------- 4. Changer un code ou un nom plus tard
-- update auth.users set encrypted_password = extensions.crypt('NOUVEAUMOTDEPASSE', extensions.gen_salt('bf'))
--  where email = 'serveur@dugout.mr';
-- update public.staff set full_name = 'Mariem' where id = (select id from auth.users where email = 'serveur@dugout.mr');

-- ----------------------------------------------------------------------------
-- §9 — 9_stock_cuisine.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
-- CAFÉ DUGOUT — 9. Stock MAGASIN (grand stock) et stock CUISINE séparés
-- À exécuter une fois dans le SQL Editor (après 1 à 8).
--
--   Magasin  : le grand stock. Entrées (achats), envois vers la cuisine, comptage.   Admin + gérant.
--   Cuisine  : le petit stock de travail. Il se remplit UNIQUEMENT par les envois du magasin
--              et diminue quand la cuisine déclare « Utilisé / Perte / Casse ».        Admin + gérant + cuisine.
--
-- Un envoi Magasin -> Cuisine crée deux lignes liées (−magasin / +cuisine) dans la même transaction.
-- La cuisine ne voit jamais le stock du magasin ni les prix d'achat.
-- ============================================================================

alter table public.stock_movements add column if not exists location    text not null default 'magasin';
alter table public.stock_movements add column if not exists transfer_id uuid;       -- relie les 2 lignes d'un envoi
alter table public.stock_movements drop constraint if exists stock_movements_location_ck;
alter table public.stock_movements add  constraint stock_movements_location_ck check (location in ('magasin', 'cuisine'));
create index if not exists stock_movements_loc_idx on public.stock_movements (item_id, location, moved_at desc);

alter table public.stock_items add column if not exists min_cuisine numeric(12,3) not null default 0 check (min_cuisine >= 0);  -- seuil « stock bas » en cuisine

-- ---------------------------------------------------------------- droits de lecture
drop policy if exists stock_items_read on public.stock_items;
create policy stock_items_read on public.stock_items for select to authenticated
  using (public.has_role(array['admin', 'gerant', 'cuisine']::public.staff_role[]));

drop policy if exists stock_movements_read on public.stock_movements;
create policy stock_movements_read on public.stock_movements for select to authenticated
  using (public.is_manager() or (location = 'cuisine' and public.has_role(array['cuisine']::public.staff_role[])));

-- ---------------------------------------------------------------- vue : les deux stocks côte à côte
drop view if exists public.v_stock;
create view public.v_stock with (security_invoker = on) as
select
  i.id, i.name, i.unit, i.category, i.min_qty, i.min_cuisine, i.is_active,
  -- MAGASIN
  coalesce(sum(m.qty)  filter (where m.location = 'magasin'), 0)::numeric(12,3)                           as qty_on_hand,
  coalesce(sum(m.qty)  filter (where m.location = 'magasin' and m.kind = 'entree'), 0)::numeric(12,3)     as total_in,
  coalesce(-sum(m.qty) filter (where m.location = 'magasin' and m.kind = 'sortie'), 0)::numeric(12,3)     as total_out,
  max(m.moved_at) filter (where m.location = 'magasin' and m.kind = 'entree')                             as last_in_at,
  max(m.moved_at) filter (where m.location = 'magasin' and m.kind = 'sortie')                             as last_out_at,
  (array_agg(m.unit_cost order by m.moved_at desc)
     filter (where m.location = 'magasin' and m.kind = 'entree' and m.unit_cost is not null))[1]          as last_unit_cost,
  (i.min_qty > 0 and coalesce(sum(m.qty) filter (where m.location = 'magasin'), 0) <= i.min_qty)         as is_low,
  -- CUISINE
  coalesce(sum(m.qty)  filter (where m.location = 'cuisine'), 0)::numeric(12,3)                           as qty_cuisine,
  coalesce(sum(m.qty)  filter (where m.location = 'cuisine' and m.kind = 'entree'), 0)::numeric(12,3)     as cuisine_in,
  coalesce(-sum(m.qty) filter (where m.location = 'cuisine' and m.kind = 'sortie'), 0)::numeric(12,3)     as cuisine_used,
  max(m.moved_at) filter (where m.location = 'cuisine' and m.kind = 'entree')                             as last_cuisine_in_at,
  (i.min_cuisine > 0 and coalesce(sum(m.qty) filter (where m.location = 'cuisine'), 0) <= i.min_cuisine) as is_low_cuisine
from public.stock_items i
left join public.stock_movements m on m.item_id = i.id
group by i.id;
grant select on public.v_stock to authenticated;

-- ---------------------------------------------------------------- Magasin : entrée (achat) / envoi vers la cuisine
create or replace function public.staff_stock_move(
  p_item uuid, p_kind text, p_qty numeric, p_unit_cost numeric default null,
  p_party text default null, p_note text default null
) returns numeric                              -- nouveau stock MAGASIN de l'article
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_stock numeric; v_by text; v_tid uuid;
begin
  if not public.is_manager() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  if p_kind not in ('entree', 'sortie') then raise exception 'Type de mouvement invalide'; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Quantité invalide'; end if;

  perform 1 from public.stock_items where id = p_item and is_active for update;
  if not found then raise exception 'Article introuvable'; end if;

  select coalesce(sum(qty), 0) into v_stock from public.stock_movements where item_id = p_item and location = 'magasin';
  select full_name into v_by from public.staff where id = auth.uid();

  if p_kind = 'entree' then
    insert into public.stock_movements (item_id, location, kind, qty, unit_cost, party, note, by_name)
    values (p_item, 'magasin', 'entree', p_qty, p_unit_cost, nullif(btrim(p_party), ''), nullif(btrim(p_note), ''), v_by);
    return v_stock + p_qty;
  end if;

  if v_stock - p_qty < 0 then raise exception 'Stock magasin insuffisant : % disponible', v_stock; end if;
  v_tid := gen_random_uuid();
  insert into public.stock_movements (item_id, location, kind, qty, party, note, by_name, transfer_id)
  values (p_item, 'magasin', 'sortie', -p_qty, 'Cuisine', nullif(btrim(p_note), ''), v_by, v_tid),
         (p_item, 'cuisine', 'entree',  p_qty, 'Magasin', nullif(btrim(p_note), ''), v_by, v_tid);
  return v_stock - p_qty;
end $$;

-- ---------------------------------------------------------------- Cuisine : utilisé / perte / casse
create or replace function public.staff_kitchen_use(p_item uuid, p_qty numeric, p_reason text default 'Utilisé', p_note text default null)
returns numeric                                -- nouveau stock CUISINE de l'article
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_stock numeric; v_by text;
begin
  if not public.has_role(array['admin', 'gerant', 'cuisine']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Quantité invalide'; end if;

  perform 1 from public.stock_items where id = p_item and is_active for update;
  if not found then raise exception 'Article introuvable'; end if;

  select coalesce(sum(qty), 0) into v_stock from public.stock_movements where item_id = p_item and location = 'cuisine';
  if v_stock - p_qty < 0 then raise exception 'Stock cuisine insuffisant : % disponible', v_stock; end if;

  select full_name into v_by from public.staff where id = auth.uid();
  insert into public.stock_movements (item_id, location, kind, qty, party, note, by_name)
  values (p_item, 'cuisine', 'sortie', -p_qty, left(coalesce(nullif(btrim(p_reason), ''), 'Utilisé'), 80), nullif(btrim(p_note), ''), v_by);
  return v_stock - p_qty;
end $$;

-- ---------------------------------------------------------------- Comptage physique (magasin ou cuisine)
drop function if exists public.staff_stock_count(uuid, numeric, text);
create or replace function public.staff_stock_count(p_item uuid, p_counted numeric, p_note text default null, p_location text default 'magasin')
returns numeric
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_stock numeric; v_delta numeric;
begin
  if p_location not in ('magasin', 'cuisine') then raise exception 'Lieu invalide'; end if;
  if p_location = 'magasin' and not public.is_manager() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  if p_location = 'cuisine' and not public.has_role(array['admin', 'gerant', 'cuisine']::public.staff_role[]) then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_counted is null or p_counted < 0 then raise exception 'Quantité comptée invalide'; end if;

  perform 1 from public.stock_items where id = p_item and is_active for update;
  if not found then raise exception 'Article introuvable'; end if;

  select coalesce(sum(qty), 0) into v_stock from public.stock_movements where item_id = p_item and location = p_location;
  v_delta := p_counted - v_stock;
  if v_delta <> 0 then
    insert into public.stock_movements (item_id, location, kind, qty, note, by_name)
    values (p_item, p_location, 'ajustement', v_delta, coalesce(nullif(btrim(p_note), ''), 'Inventaire physique'),
            (select full_name from public.staff where id = auth.uid()));
  end if;
  return p_counted;
end $$;

revoke all on function public.staff_stock_move(uuid, text, numeric, numeric, text, text) from public, anon;
revoke all on function public.staff_kitchen_use(uuid, numeric, text, text) from public, anon;
revoke all on function public.staff_stock_count(uuid, numeric, text, text) from public, anon;
grant execute on function public.staff_stock_move(uuid, text, numeric, numeric, text, text) to authenticated;
grant execute on function public.staff_kitchen_use(uuid, numeric, text, text) to authenticated;
grant execute on function public.staff_stock_count(uuid, numeric, text, text) to authenticated;

-- Vérification : liste les articles avec leurs deux stocks (tout à 0 au départ).
select name, unit, qty_on_hand as magasin, qty_cuisine as cuisine from public.v_stock order by name limit 5;

-- ----------------------------------------------------------------------------
-- §10 — 10_actualisation.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
-- CAFÉ DUGOUT — 10. Actualisation toutes les 2 secondes, sans surcharger la base
-- À exécuter une fois dans le SQL Editor (après 1 à 9).
--
-- Chaque écran de l'équipe demande toutes les 2 s « quelque chose a-t-il changé ? ».
-- La réponse est une courte empreinte (32 caractères). Les commandes ne sont rechargées
-- QUE lorsque l'empreinte change : nouvelle commande, changement de statut, paiement, ajout de plat…
-- ============================================================================
create or replace function public.orders_signature()
returns text
language sql stable set search_path = public, pg_temp as $$
  with o as (
    select id, status, closed_at, table_id
      from public.orders
     where closed_at is null
        or opened_at > now() - interval '48 hours'
        or closed_at > now() - interval '48 hours'
  )
  select md5(
       coalesce((select string_agg(id::text || status::text || coalesce(closed_at::text, '') || coalesce(table_id::text, ''), ',' order by id) from o), '')
    || '|' || coalesce((select count(*)::text || ':' || coalesce(sum(qty), 0)::text from public.order_items where order_id in (select id from o)), '')
    || '|' || coalesce((select count(*)::text || ':' || coalesce(sum(amount), 0)::text from public.payments where order_id in (select id from o)), '')
  )
$$;

revoke all on function public.orders_signature() from public, anon;
grant execute on function public.orders_signature() to authenticated;

-- Vérification : doit renvoyer une chaîne de 32 caractères
select public.orders_signature() as empreinte;

-- ----------------------------------------------------------------------------
-- §12 — 12_reparer_droits.sql
-- ----------------------------------------------------------------------------
-- ============================================================================
-- CAFÉ DUGOUT — 12. Réparation des droits d'écriture de l'admin
-- Symptôme : « permission denied for table menu_items » en enregistrant un plat.
-- Cause : le schéma retirait tous les droits aux tables, puis ne redonnait que la LECTURE
--         du menu, des catégories, des réglages et des tables.
-- Ces droits ne contournent pas la sécurité : les règles RLS (menu_admin, categories_admin,
-- settings_admin, tables_admin) n'autorisent l'écriture qu'au rôle ADMIN.
-- ============================================================================
grant usage on schema public to authenticated;

grant insert, update, delete on public.menu_items  to authenticated;   -- plats (admin)
grant insert, update, delete on public.categories  to authenticated;   -- rubriques (admin)
grant insert, update, delete on public.settings    to authenticated;   -- réglages du restaurant (admin)
grant insert, update, delete on public.resto_tables to authenticated;  -- tables (admin)

-- Vérification : tout doit afficher true
select has_table_privilege('authenticated', 'public.menu_items', 'insert')  as plats_ecriture,
       has_table_privilege('authenticated', 'public.menu_items', 'update')  as plats_modif,
       has_table_privilege('authenticated', 'public.categories', 'update')  as rubriques,
       has_table_privilege('authenticated', 'public.settings',   'update')  as reglages;

-- ============================================================================
--  PHASE 0 / v2 — EXTENSIONS (idempotent)
--  - Salle 3D : position des tables (zone, pos_x, pos_z)
--  - Idempotence hors-ligne : orders.client_ref + index unique (déjà en §4,
--    rappelé ici pour les bases installées avant la migration 4)
--  - Bucket public « menu » (déjà en §1, rappelé ici)
--  - Seed STRUCTUREL minimal : les 5 rubriques + les 21 tables (UUID fixes =
--    QR imprimés). AUCUN PLAT n'est seedé ici : le catalogue est vierge.
--    Les plats de démo vivent dans supabase/seed_demo_optionnel.sql.
-- ============================================================================

alter table public.resto_tables add column if not exists zone  text         not null default 'SALLE';
alter table public.resto_tables add column if not exists pos_x numeric(8,2) not null default 0;
alter table public.resto_tables add column if not exists pos_z numeric(8,2) not null default 0;

comment on column public.resto_tables.zone  is 'Zone de la salle 3D (ex. SALLE, Z1, Z2, Z3).';
comment on column public.resto_tables.pos_x is 'Position X de la table dans la salle 3D.';
comment on column public.resto_tables.pos_z is 'Position Z de la table dans la salle 3D.';

alter table public.orders add column if not exists client_ref uuid;
create unique index if not exists orders_client_ref_uniq
  on public.orders (client_ref) where client_ref is not null;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('menu', 'menu', true, 2097152, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update
  set public = true,
      file_size_limit = 2097152,
      allowed_mime_types = array['image/jpeg','image/png','image/webp'];

-- Rubriques (structure seulement, sans plat) : sans elles, la FK
-- menu_items.category_slug empêcherait l'admin de créer son premier plat.
-- Catégories
insert into public.categories (slug, label, sort_order) values
  ('petit-dejeuner', 'Petit déjeuner', 1),
  ('cascroute', 'Cascroute', 2),
  ('snack', 'Snack', 3),
  ('sucre', 'Salle sucrée', 4),
  ('boissons', 'Boissons', 5)
on conflict (slug) do update set label = excluded.label, sort_order = excluded.sort_order;

-- Tables du restaurant (code + jeton du QR code)
insert into public.resto_tables (id, code, label, seats, qr_token) values
  ('c59aa7cd-81a3-56a8-8029-e1e61533d4f4', 'T01', 'Table 1', 4, '36e4e230-0f6f-5459-951c-fd5d9653bfa1'),
  ('ace4361a-ac43-5230-b5a8-3c99ca85f530', 'T02', 'Table 2', 4, '86c5cd34-5fd4-5982-894b-c4b244357864'),
  ('1c5a9444-c86a-5a04-856c-61430fe4c24c', 'T03', 'Table 3', 4, '3b3f4644-b6a3-5a67-980c-bbfd6a23fb29'),
  ('bda1232c-3175-5d78-8638-d821597c8b9a', 'T04', 'Table 4', 4, 'ad75f82d-079f-52e4-95e2-888198320c91'),
  ('55ccb6d7-1b10-54e6-b7ea-0291e4cb61d3', 'T05', 'Table 5', 4, '165132f8-8628-5d6a-bc7c-2b8481ddbd41'),
  ('71471961-80ed-553f-b5f3-59ef2582021d', 'T06', 'Table 6', 4, 'd804773c-1949-557b-85a2-14545a49a7c1'),
  ('47a40427-7d14-535d-8d87-c7f8e4b2bbc7', 'T07', 'Table 7', 4, '4fddbb27-5c26-52ab-9f8b-e71d7ceed931'),
  ('d1c2d5fb-fa57-5068-a23c-4f65a91dcc58', 'T08', 'Table 8', 4, '096feb79-167b-5eba-91fc-b19b532007d3'),
  ('7b978d95-7f24-5d39-994a-cfb28366257c', 'T09', 'Table 9', 4, '5a610b77-32b7-5e21-99d1-6461ab733183'),
  ('c6644b74-0eae-5be0-bd3e-5c3989cde85c', 'T10', 'Table 10', 4, 'bd02f018-4d82-5a94-a91e-15b92b699d52'),
  ('fcd8b373-26ed-5bf4-bcd0-b6456fc81de8', 'T11', 'Table 11', 4, '38a66c7e-8f92-5415-a7d6-25db3aa1e0dd'),
  ('8374f486-6046-55af-8cf2-704d16b052a7', 'T12', 'Table 12', 4, 'd91bd517-8e47-5ba2-b22d-710dde387db5'),
  ('d4151ec8-e6f8-522c-84c8-61a9bc68994d', 'T13', 'Table 13', 4, '5f04bf3c-05bc-5294-9d3f-1fa9b0466946'),
  ('fd8b578f-1352-5eb8-b032-61e418d39f22', 'T14', 'Table 14', 4, 'f4d831ff-8a3d-5c6a-b822-5e126e4ecbaa'),
  ('c23d78c0-56f7-55e8-bb3d-d464f7cde82f', 'T15', 'Table 15', 4, 'cf613e43-74f0-5d82-a563-db9b4811ea25'),
  ('9f7cba87-57ff-5e6e-851d-5d25f0334cb3', 'T16', 'Table 16', 4, '62129dd2-6d1e-5c91-ad40-866917624ce5'),
  ('979a6891-30b1-5866-98ec-ecd34317cecc', 'T17', 'Table 17', 4, '5561da6a-09d6-5e8a-86e7-f3757c1d3f18'),
  ('ef7a0ac4-92f5-5b66-9307-11c6f9dba42e', 'T18', 'Table 18', 4, 'feaa27b1-40ca-58fc-9010-2215f54646b3'),
  ('82ba1cd1-46d3-54f3-8e83-eea85d590f94', 'T19', 'Table 19', 4, '8a5441bd-ea41-5be0-ad01-ab21671cfc52'),
  ('1be080f5-c569-529a-8034-07178b46d15b', 'T20', 'Table 20', 4, '8cb01948-9713-5850-b209-5eabf7e21428'),
  ('b5a696e3-4be0-555a-aa43-2be86a4286f1', 'EMP', 'À emporter', 1, '0847e496-abe0-5bb4-a074-f707f706f469')
on conflict (code) do update set label = excluded.label, seats = excluded.seats;


-- ----------------------------------------------------------------------------

-- --- Plan de salle modifiable par restaurant (Pilier 5, v2.1) ----------------
-- RPC security definer, réservées admin/gérant (is_manager). Elles écrivent
-- dans le Supabase DU restaurant : chaque restaurant a donc son propre plan.
create or replace function public.staff_save_layout(p_layout jsonb)
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_key text; v_val jsonb; v_n int := 0; v_x numeric; v_z numeric; v_zone text;
begin
  if not public.is_manager() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  if p_layout is null or jsonb_typeof(p_layout) <> 'object' then raise exception 'Plan invalide'; end if;
  for v_key, v_val in select key, value from jsonb_each(p_layout) loop
    if v_key !~ '^[A-Z0-9]{2,8}$' then continue; end if;
    v_x := coalesce((v_val->>'x')::numeric, 0);
    v_z := coalesce((v_val->>'z')::numeric, 0);
    v_zone := coalesce(nullif(v_val->>'zone', ''), 'SALLE');
    if v_zone not in ('Z1', 'Z2', 'Z3', 'SALLE') then v_zone := 'SALLE'; end if;
    v_x := greatest(-18, least(21, v_x));
    v_z := greatest(-11, least(11, v_z));
    update public.resto_tables set pos_x = v_x, pos_z = v_z, zone = v_zone where code = v_key;
    if found then v_n := v_n + 1; end if;
  end loop;
  update public.settings set layout_json = p_layout where id = 1;
  return v_n;
end $$;
grant execute on function public.staff_save_layout(jsonb) to authenticated;

create or replace function public.staff_add_table(p_code text, p_label text, p_seats int, p_zone text, p_x numeric, p_z numeric)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if not public.is_manager() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  p_code := upper(btrim(p_code));
  if p_code !~ '^[A-Z0-9]{2,8}$' then raise exception 'Code invalide (2 à 8 caractères, lettres/chiffres)'; end if;
  if p_seats is null or p_seats < 1 or p_seats > 50 then raise exception 'Places invalides (1 à 50)'; end if;
  if p_zone not in ('Z1', 'Z2', 'Z3', 'SALLE') then p_zone := 'SALLE'; end if;
  if exists (select 1 from public.resto_tables where code = p_code) then raise exception 'Code déjà utilisé'; end if;
  insert into public.resto_tables (code, label, seats, zone, pos_x, pos_z)
  values (p_code, coalesce(nullif(btrim(p_label), ''), p_code), p_seats, p_zone, greatest(-18, least(21, coalesce(p_x, 0))), greatest(-11, least(11, coalesce(p_z, 0))))
  returning id into v_id;
  return v_id;
end $$;
grant execute on function public.staff_add_table(text, text, int, text, numeric, numeric) to authenticated;

create or replace function public.staff_rename_table(p_old text, p_code text, p_label text, p_seats int, p_zone text)
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_manager() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  p_old := upper(btrim(p_old)); p_code := upper(btrim(p_code));
  if p_code !~ '^[A-Z0-9]{2,8}$' then raise exception 'Code invalide (2 à 8 caractères, lettres/chiffres)'; end if;
  if p_seats is null or p_seats < 1 or p_seats > 50 then raise exception 'Places invalides (1 à 50)'; end if;
  if p_zone not in ('Z1', 'Z2', 'Z3', 'SALLE') then p_zone := 'SALLE'; end if;
  if p_code <> p_old and exists (select 1 from public.resto_tables where code = p_code) then raise exception 'Code déjà utilisé'; end if;
  update public.resto_tables set code = p_code, label = coalesce(nullif(btrim(p_label), ''), p_code), seats = p_seats, zone = p_zone where code = p_old;
  if not found then raise exception 'Table introuvable'; end if;
  return true;
end $$;
grant execute on function public.staff_rename_table(text, text, text, int, text) to authenticated;

create or replace function public.staff_delete_table(p_code text)
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if not public.is_manager() then raise exception 'Non autorisé' using errcode = '42501'; end if;
  p_code := upper(btrim(p_code));
  select id into v_id from public.resto_tables where code = p_code;
  if v_id is null then raise exception 'Table introuvable'; end if;
  if exists (select 1 from public.orders where table_id = v_id and closed_at is null and status <> 'annule') then
    raise exception 'Table occupée : encaissez ou annulez sa commande avant de la supprimer';
  end if;
  delete from public.resto_tables where id = v_id;
  return true;
end $$;
grant execute on function public.staff_delete_table(text) to authenticated;

-- VÉRIFICATION FINALE (attendue sur une base neuve : 5 rubriques, 21 tables,
-- 0 plat, 1 bucket, 4 comptes équipe)
-- ----------------------------------------------------------------------------
select (select count(*) from public.categories)   as nb_rubriques,
       (select count(*) from public.resto_tables) as nb_tables,
       (select count(*) from public.menu_items)   as nb_produits,
       (select count(*) from storage.buckets where id = 'menu') as bucket_menu,
       (select count(*) from public.staff)        as nb_comptes_equipe;
