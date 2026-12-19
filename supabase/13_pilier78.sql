-- ============================================================================
-- CAFÉ DUGOUT — 13. Piliers 7 (Mauritanie) & 8 (Comptabilité & fiches techniques)
-- À exécuter une fois dans le SQL Editor Supabase (après 1..12).
-- Idempotent : relançable sans casser les données (CREATE IF NOT EXISTS,
-- ADD COLUMN IF NOT EXISTS, DROP POLICY IF EXISTS, CREATE OR REPLACE).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. TABLES
-- ----------------------------------------------------------------------------

-- 1.1 Ingrédients des fiches techniques (catalogue distinct du stock magasin :
--     quantités en g / ml / pcs, prix d'achat ramené à l'unité).
create table if not exists public.ingredients (
  id                uuid primary key default gen_random_uuid(),
  name              text not null check (char_length(btrim(name)) between 1 and 80),
  unit              text not null default 'g' check (unit in ('g', 'ml', 'pcs')),
  stock_qty         numeric(12,3) not null default 0 check (stock_qty >= 0),
  min_threshold     numeric(12,3) not null default 0 check (min_threshold >= 0),
  purchase_price    numeric(10,2) check (purchase_price is null or purchase_price >= 0),
  purchase_unit_qty numeric(12,3) not null default 1 check (purchase_unit_qty > 0),
  purchase_unit     text not null default 'g' check (purchase_unit in ('g', 'ml', 'pcs')),
  created_at        timestamptz not null default now()
);
create unique index if not exists ingredients_name_uq on public.ingredients (lower(btrim(name)));

-- 1.2 Recettes : un plat consomme N (qty, unit) de chaque ingrédient.
create table if not exists public.recipes (
  id            uuid primary key default gen_random_uuid(),
  menu_item_id  uuid not null references public.menu_items (id) on delete cascade,
  ingredient_id uuid not null references public.ingredients (id) on delete restrict,
  qty           numeric(12,3) not null check (qty > 0),
  unit          text not null default 'g' check (unit in ('g', 'ml', 'pcs')),
  created_at    timestamptz not null default now(),
  constraint recipes_one_ingredient_per_dish unique (menu_item_id, ingredient_id)
);

-- 1.3 Variantes / options d'un plat (ex. « Boisson incluse » d'une formule).
--     required = true : déduite à chaque vente du plat ; false : au choix.
create table if not exists public.recipe_options (
  id            uuid primary key default gen_random_uuid(),
  menu_item_id  uuid not null references public.menu_items (id) on delete cascade,
  label         text not null check (char_length(btrim(label)) between 1 and 80),
  ingredient_id uuid not null references public.ingredients (id) on delete restrict,
  qty           numeric(12,3) not null check (qty > 0),
  required      boolean not null default false,
  created_at    timestamptz not null default now()
);
create index if not exists recipe_options_dish_idx on public.recipe_options (menu_item_id);

-- 1.4 Charges fixes (loyer, salaires, abonnements…).
create table if not exists public.fixed_charges (
  id         uuid primary key default gen_random_uuid(),
  label      text not null check (char_length(btrim(label)) between 1 and 120),
  amount     numeric(10,2) not null check (amount > 0),
  frequency  text not null default 'mensuel' check (frequency in ('mensuel', 'annuel', 'journalier')),
  created_at timestamptz not null default now()
);

-- 1.5 Pertes (périmé / casse / offert) — en ingrédients ou en plats.
create table if not exists public.losses (
  id            uuid primary key default gen_random_uuid(),
  ingredient_id uuid references public.ingredients (id) on delete set null,
  menu_item_id  uuid references public.menu_items (id) on delete set null,
  qty           numeric(12,3) not null check (qty > 0),
  reason        text not null check (reason in ('perime', 'casse', 'offert')),
  note          text check (char_length(note) <= 300),
  created_by    uuid references public.staff (id) on delete set null,
  created_at    timestamptz not null default now(),
  constraint losses_one_target check (
    (ingredient_id is not null and menu_item_id is null)
    or (ingredient_id is null and menu_item_id is not null)
  )
);

-- 1.6 Clients à crédit.
create table if not exists public.credit_customers (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(btrim(name)) between 1 and 80),
  phone      text unique check (phone is null or phone ~ '^[0-9+ ]{6,20}$'),
  balance    numeric(10,2) not null default 0 check (balance >= 0),
  created_at timestamptz not null default now()
);

-- 1.7 Mouvements de crédit : 'credit' = mise sur crédit (+solde),
--     'payment' = remboursement (−solde).
create table if not exists public.credit_transactions (
  id          uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.credit_customers (id) on delete cascade,
  order_id    uuid references public.orders (id) on delete set null,
  amount      numeric(10,2) not null check (amount > 0),
  type        text not null check (type in ('payment', 'credit')),
  note        text check (char_length(note) <= 300),
  created_at  timestamptz not null default now()
);
create index if not exists credit_transactions_customer_idx on public.credit_transactions (customer_id, created_at desc);

-- 1.8 Clôtures de caisse journalières.
create table if not exists public.cash_closures (
  id         uuid primary key default gen_random_uuid(),
  expected   numeric(10,2) not null check (expected >= 0),
  counted    numeric(10,2) not null check (counted >= 0),
  difference numeric(10,2) not null default 0,
  by_staff   text check (by_staff is null or char_length(by_staff) <= 80),
  note       text check (char_length(note) <= 300),
  created_at timestamptz not null default now()
);
create index if not exists cash_closures_created_idx on public.cash_closures (created_at desc);

-- 1.9 Zones de livraison (quartiers + tarif).
create table if not exists public.delivery_zones (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(btrim(name)) between 1 and 80),
  fee        numeric(10,2) not null default 0 check (fee >= 0),
  created_at timestamptz not null default now()
);
create unique index if not exists delivery_zones_name_uq on public.delivery_zones (lower(btrim(name)));

-- 1.10 Livreurs.
create table if not exists public.couriers (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(btrim(name)) between 1 and 80),
  phone      text check (phone is null or phone ~ '^[0-9+ ]{6,20}$'),
  is_active  boolean not null default true,
  created_at timestamptz not null default now()
);

-- 1.11 Attribution livreur (+ zone) à une commande — une seule par commande.
create table if not exists public.order_courier (
  order_id    uuid primary key references public.orders (id) on delete cascade,
  courier_id  uuid not null references public.couriers (id) on delete restrict,
  zone_id     uuid references public.delivery_zones (id) on delete set null,
  assigned_at timestamptz not null default now()
);

-- 1.12 Dépenses : catégorie libre (ex. « gaz », « loyer », « salaire »).
alter table public.expenses add column if not exists category text;

-- ----------------------------------------------------------------------------
-- 2. DÉSTOCKAGE AUTOMATIQUE PAR RECETTE
--    staff_deduct_recipe(p_order) : déduit du stock « ingredients » les
--    quantités des recettes (et des options OBLIGATOIRES) de chaque ligne de
--    la commande, et retourne les alertes sous seuil :
--      [{"ingredient": "Riz", "remaining": 120, "threshold": 500, "unit": "g"}]
--    La déduction est bornée à 0 (jamais de stock négatif) et n'échoue pas si
--    une fiche manque : la commande reste enregistrée, l'alerte est retournée.
-- ----------------------------------------------------------------------------
create or replace function public.staff_deduct_recipe(p_order uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_item record;
  v_need numeric;
  v_alerts jsonb := '[]'::jsonb;
  v_ing public.ingredients;
begin
  if not public.is_team() then
    raise exception 'Non autorisé' using errcode = '42501';
  end if;
  if p_order is null or not exists (select 1 from public.orders o where o.id = p_order) then
    raise exception 'Commande inconnue' using errcode = '22023';
  end if;

  -- Pour chaque ligne de commande, pour chaque ingrédient de sa recette
  -- (+ options obligatoires), on cumule la quantité à déduire.
  for v_item in
    select r.ingredient_id, sum(r.qty * i.qty) as need
      from public.order_items i
      join public.recipes r on r.menu_item_id = i.menu_item_id
     where i.order_id = p_order
     group by r.ingredient_id
    union all
    select o.ingredient_id, sum(o.qty * i.qty) as need
      from public.order_items i
      join public.recipe_options o on o.menu_item_id = i.menu_item_id and o.required
     where i.order_id = p_order
     group by o.ingredient_id
  loop
    v_need := v_item.need;
    -- Déduction bornée à 0, avec verrou de ligne anti-concurrence.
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
  end loop;

  return v_alerts;
end $$;

-- ----------------------------------------------------------------------------
-- 3. RLS + DROITS
--    Lecture équipe (admin/gérant/serveur/cuisine selon la table), écriture
--    manager (admin/gérant) — la cuisine ne modifie ni le crédit, ni les
--    charges, ni les recettes. Le navigateur n'écrit jamais directement dans
--    orders/payments : inchangé.
-- ----------------------------------------------------------------------------
alter table public.ingredients         enable row level security;
alter table public.recipes             enable row level security;
alter table public.recipe_options      enable row level security;
alter table public.fixed_charges       enable row level security;
alter table public.losses              enable row level security;
alter table public.credit_customers    enable row level security;
alter table public.credit_transactions enable row level security;
alter table public.cash_closures       enable row level security;
alter table public.delivery_zones      enable row level security;
alter table public.couriers            enable row level security;
alter table public.order_courier       enable row level security;

revoke all on public.ingredients, public.recipes, public.recipe_options,
  public.fixed_charges, public.losses, public.credit_customers,
  public.credit_transactions, public.cash_closures, public.delivery_zones,
  public.couriers, public.order_courier from anon, authenticated;

grant select, insert, update, delete on public.ingredients, public.recipes,
  public.recipe_options, public.fixed_charges, public.losses,
  public.credit_customers, public.credit_transactions, public.cash_closures,
  public.delivery_zones, public.couriers, public.order_courier to authenticated;

-- Ingrédients / recettes / options : lecture équipe, écriture manager.
drop policy if exists ingredients_read on public.ingredients;
create policy ingredients_read on public.ingredients for select to authenticated using (public.is_team());
drop policy if exists ingredients_write on public.ingredients;
create policy ingredients_write on public.ingredients for all to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists recipes_read on public.recipes;
create policy recipes_read on public.recipes for select to authenticated using (public.is_team());
drop policy if exists recipes_write on public.recipes;
create policy recipes_write on public.recipes for all to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists recipe_options_read on public.recipe_options;
create policy recipe_options_read on public.recipe_options for select to authenticated using (public.is_team());
drop policy if exists recipe_options_write on public.recipe_options;
create policy recipe_options_write on public.recipe_options for all to authenticated using (public.is_manager()) with check (public.is_manager());

-- Charges fixes / pertes / crédit / clôtures : manager uniquement.
drop policy if exists fixed_charges_manager on public.fixed_charges;
create policy fixed_charges_manager on public.fixed_charges for all to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists losses_manager on public.losses;
create policy losses_manager on public.losses for all to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists credit_customers_manager on public.credit_customers;
create policy credit_customers_manager on public.credit_customers for all to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists credit_transactions_manager on public.credit_transactions;
create policy credit_transactions_manager on public.credit_transactions for all to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists cash_closures_manager on public.cash_closures;
create policy cash_closures_manager on public.cash_closures for all to authenticated using (public.is_manager()) with check (public.is_manager());

-- Zones / livreurs / attributions : lecture équipe, écriture manager.
drop policy if exists delivery_zones_read on public.delivery_zones;
create policy delivery_zones_read on public.delivery_zones for select to authenticated using (public.is_team());
drop policy if exists delivery_zones_write on public.delivery_zones;
create policy delivery_zones_write on public.delivery_zones for all to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists couriers_read on public.couriers;
create policy couriers_read on public.couriers for select to authenticated using (public.is_team());
drop policy if exists couriers_write on public.couriers;
create policy couriers_write on public.couriers for all to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists order_courier_read on public.order_courier;
create policy order_courier_read on public.order_courier for select to authenticated using (public.is_team());
drop policy if exists order_courier_write on public.order_courier;
create policy order_courier_write on public.order_courier for all to authenticated using (public.is_manager()) with check (public.is_manager());

-- Fonction de déstockage : équipe authentifiée (la fonction vérifie is_team()).
revoke all on function public.staff_deduct_recipe(uuid) from public;
grant execute on function public.staff_deduct_recipe(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. SEED MINIMAL (zones de Nouakchott — modifiables dans l'onglet Livreurs)
-- ----------------------------------------------------------------------------
insert into public.delivery_zones (name, fee) values
  ('Tevragh-Zeina', 200),
  ('Ksar', 150),
  ('Sebkha', 150),
  ('Toujounine', 300),
  ('Dar Naïm', 300),
  ('Arafat', 250),
  ('El Mina', 200),
  ('Riyad', 250)
on conflict (lower(btrim(name))) do nothing;
