-- RIDWANE RESTAURANT — suite d'installation (SQL 14 à 36 utiles)
-- À exécuter APRÈS 13_install_complet + 13_pilier34/56/78, AVANT ridwane_seed.sql.
-- Exclus volontairement : 16_wipe, 17_clear_stock, 19/30/31/32/33 (spécifiques Café du Goût),
-- seed démo. Clients crédit du Café du Goût retirés du SQL 22.


-- ===== 14_serveuse_par_commande.sql =====
-- 16 — Corriger staff_place_order : deux bugs introduits par le SQL 14.
--
-- BUG 1 (GRAVE) : le SQL 14 a créé une deuxième version de
-- staff_place_order (4 arguments) en laissant l'ancienne (3 arguments).
-- Quand une commande est lancée sans serveuse choisie (appel à 3
-- arguments), PostgREST ne sait plus quelle version appeler et refuse
-- avec l'erreur PGRST203 « Could not choose the best candidate function ».
-- => LA PRISE DE COMMANDE ÉTAIT CASSÉE depuis le SQL 14.
-- Correctif : supprimer l'ancienne version 3 arguments. La version
-- 4 arguments a p_by avec une valeur par défaut : les appels à 3
-- arguments continuent de fonctionner (p_by = null = soi-même).
--
-- BUG 2 : le SQL 14 n'autorisait que l'admin et le gérant à attribuer
-- une commande à une serveuse. Le compte partagé « Serveur » (celui qui
-- saisit les commandes des deux serveuses au comptoir) était refusé avec
-- « Non autorisé : seul l'admin ou le gérant peut attribuer une commande
-- à une autre serveuse » (c'est l'erreur rouge sur la capture d'Eod).
-- Correctif : le compte partagé « Serveur » peut aussi attribuer.
-- Les serveuses, sur leur propre compte, restent refusées.
--
-- Exécution : coller ce fichier dans l'éditeur SQL de Supabase
-- (projet restaurant PROJET_RIDWANE) puis « Run ».
-- Aucune donnée n'est modifiée.

-- 1. Supprimer l'ancienne version 3 arguments (source de l'ambiguïté).
drop function if exists public.staff_place_order(text, jsonb, text);

-- 2. Version 4 arguments corrigée (p_by : compte partagé Serveur autorisé).
create or replace function public.staff_place_order(p_table_code text, p_items jsonb, p_note text default null, p_by uuid default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid; v_lines jsonb; v_by text; v_role text; v_staff uuid;
begin
  if not public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    raise exception 'Non autorisé : seuls les serveurs, le gérant et l''admin prennent les commandes' using errcode = '42501';
  end if;

  -- Serveuse attributaire : soi-même par défaut ; l'admin, le gérant et
  -- le compte partagé « Serveur » peuvent attribuer la commande à une
  -- serveuse (serveuse) quand ils la saisissent à sa place.
  v_staff := (select auth.uid());
  if p_by is not null then
    if not (
      public.has_role(array['admin', 'gerant']::public.staff_role[])
      or (
        public.has_role(array['serveur']::public.staff_role[])
        and exists (select 1 from public.staff s where s.id = auth.uid() and s.full_name = 'Serveur')
      )
    ) then
      raise exception 'Non autorisé : seul l''admin, le gérant ou le compte Serveur peut attribuer une commande à une autre serveuse' using errcode = '42501';
    end if;
    if not exists (select 1 from public.staff s where s.id = p_by and s.is_active and s.role = 'serveur') then
      raise exception 'Serveuse inconnue ou inactive' using errcode = '22023';
    end if;
    v_staff := p_by;
  end if;

  select * into t from public.resto_tables where code = upper(p_table_code);
  if t.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;

  v_order := public.place_order_core(t.id, p_items, p_note, 'serveur', v_staff);

  select coalesce(jsonb_agg(jsonb_build_object(
           'name', m.name,
           'qty',  greatest(1, least(99, coalesce((e->>'qty')::int, 1))),
           'note', nullif(btrim(coalesce(e->>'note', '')), '')) order by m.name), '[]'::jsonb)
    into v_lines
    from jsonb_array_elements(p_items) e
    join public.menu_items m on m.id = (e->>'menu_item_id')::uuid;

  select s.full_name, s.role::text into v_by, v_role from public.staff s where s.id = v_staff;

  insert into public.order_tickets (order_id, order_no, table_label, by_name, by_role, lines, note)
  values (v_order, (select o.order_no from public.orders o where o.id = v_order), t.label,
          v_by, v_role, v_lines, nullif(btrim(coalesce(p_note, '')), ''));
  return v_order;
end $$;

revoke all on function public.staff_place_order(text, jsonb, text, uuid) from public;
grant execute on function public.staff_place_order(text, jsonb, text, uuid) to authenticated;


-- ===== 15_reassign_serveuse.sql =====
-- 15 — Changer la serveuse d'une commande déjà lancée.
--
-- Contexte : une commande a été lancée pour la mauvaise serveuse (ou la
-- serveuse change en cours de service). Depuis la fenêtre « Modifier »
-- d'une commande, on choisit la serveuse à qui elle appartient désormais.
-- La commande, ses bons (bon cuisine, ticket client) et la vue
-- « Par serveuse » portent alors son nom. Les paiements déjà enregistrés
-- ne sont pas modifiés (ils restent attribués à celui qui les a encaissés).
--
-- Qui peut réassigner : l'admin, le gérant, et le compte partagé « Serveur »
-- (celui qui saisit les commandes des deux serveuses). Les serveuses, sur
-- leur propre compte, ne peuvent pas réassigner.
--
-- Exécution : coller ce fichier dans l'éditeur SQL de Supabase
-- (projet restaurant PROJET_RIDWANE) puis « Run ».
-- Aucune donnée n'est modifiée par l'exécution elle-même.

-- Réassigner une commande à une serveuse.
create or replace function public.staff_reassign_order(p_order uuid, p_by uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_name text; v_role text;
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

  if not exists (select 1 from public.orders o where o.id = p_order and o.status <> 'annule') then
    raise exception 'Commande inconnue ou annulée' using errcode = '22023';
  end if;

  select s.full_name, s.role::text into v_name, v_role from public.staff s where s.id = p_by;

  update public.orders set created_by = p_by where id = p_order;
  update public.order_tickets set by_name = v_name, by_role = v_role where order_id = p_order;
end $$;

revoke all on function public.staff_reassign_order(uuid, uuid) from public;
grant execute on function public.staff_reassign_order(uuid, uuid) to authenticated;


-- ===== 16_corriger_place_order.sql =====
-- 16 — Corriger staff_place_order : deux bugs introduits par le SQL 14.
--
-- BUG 1 (GRAVE) : le SQL 14 a créé une deuxième version de
-- staff_place_order (4 arguments) en laissant l'ancienne (3 arguments).
-- Quand une commande est lancée sans serveuse choisie (appel à 3
-- arguments), PostgREST ne sait plus quelle version appeler et refuse
-- avec l'erreur PGRST203 « Could not choose the best candidate function ».
-- => LA PRISE DE COMMANDE ÉTAIT CASSÉE depuis le SQL 14.
-- Correctif : supprimer l'ancienne version 3 arguments. La version
-- 4 arguments a p_by avec une valeur par défaut : les appels à 3
-- arguments continuent de fonctionner (p_by = null = soi-même).
--
-- BUG 2 : le SQL 14 n'autorisait que l'admin et le gérant à attribuer
-- une commande à une serveuse. Le compte partagé « Serveur » (celui qui
-- saisit les commandes des deux serveuses au comptoir) était refusé avec
-- « Non autorisé : seul l'admin ou le gérant peut attribuer une commande
-- à une autre serveuse » (c'est l'erreur rouge sur la capture d'Eod).
-- Correctif : le compte partagé « Serveur » peut aussi attribuer.
-- Les serveuses, sur leur propre compte, restent refusées.
--
-- Exécution : coller ce fichier dans l'éditeur SQL de Supabase
-- (projet restaurant PROJET_RIDWANE) puis « Run ».
-- Aucune donnée n'est modifiée.

-- 1. Supprimer l'ancienne version 3 arguments (source de l'ambiguïté).
drop function if exists public.staff_place_order(text, jsonb, text);

-- 2. Version 4 arguments corrigée (p_by : compte partagé Serveur autorisé).
create or replace function public.staff_place_order(p_table_code text, p_items jsonb, p_note text default null, p_by uuid default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid; v_lines jsonb; v_by text; v_role text; v_staff uuid;
begin
  if not public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    raise exception 'Non autorisé : seuls les serveurs, le gérant et l''admin prennent les commandes' using errcode = '42501';
  end if;

  -- Serveuse attributaire : soi-même par défaut ; l'admin, le gérant et
  -- le compte partagé « Serveur » peuvent attribuer la commande à une
  -- serveuse (serveuse) quand ils la saisissent à sa place.
  v_staff := (select auth.uid());
  if p_by is not null then
    if not (
      public.has_role(array['admin', 'gerant']::public.staff_role[])
      or (
        public.has_role(array['serveur']::public.staff_role[])
        and exists (select 1 from public.staff s where s.id = auth.uid() and s.full_name = 'Serveur')
      )
    ) then
      raise exception 'Non autorisé : seul l''admin, le gérant ou le compte Serveur peut attribuer une commande à une autre serveuse' using errcode = '42501';
    end if;
    if not exists (select 1 from public.staff s where s.id = p_by and s.is_active and s.role = 'serveur') then
      raise exception 'Serveuse inconnue ou inactive' using errcode = '22023';
    end if;
    v_staff := p_by;
  end if;

  select * into t from public.resto_tables where code = upper(p_table_code);
  if t.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;

  v_order := public.place_order_core(t.id, p_items, p_note, 'serveur', v_staff);

  select coalesce(jsonb_agg(jsonb_build_object(
           'name', m.name,
           'qty',  greatest(1, least(99, coalesce((e->>'qty')::int, 1))),
           'note', nullif(btrim(coalesce(e->>'note', '')), '')) order by m.name), '[]'::jsonb)
    into v_lines
    from jsonb_array_elements(p_items) e
    join public.menu_items m on m.id = (e->>'menu_item_id')::uuid;

  select s.full_name, s.role::text into v_by, v_role from public.staff s where s.id = v_staff;

  insert into public.order_tickets (order_id, order_no, table_label, by_name, by_role, lines, note)
  values (v_order, (select o.order_no from public.orders o where o.id = v_order), t.label,
          v_by, v_role, v_lines, nullif(btrim(coalesce(p_note, '')), ''));
  return v_order;
end $$;

revoke all on function public.staff_place_order(text, jsonb, text, uuid) from public;
grant execute on function public.staff_place_order(text, jsonb, text, uuid) to authenticated;


-- ===== 17_paiement_par_produit.sql =====
-- 17 — Paiement par produit : payer seulement certains produits d'une
-- commande, le reste reste ouvert. Chaque personne d'une table paie
-- ses produits séparément (ex. Hawa paie son Kenza cola, le NSNS de
-- reste à payer).
--
-- 1. order_items.paid_qty : quantité déjà payée sur la ligne (0 par défaut).
-- 2. v_orders_full : expose paid_qty dans le JSON des produits.
-- 3. staff_pay_items(p_order, p_items, p_payments) : encaisse un paiement
--    lié à des produits précis (plusieurs moyens possibles : Bankily,
--    Masrvi, Sedad, Click, Espèces), marque les quantités payées, et
--    laisse la commande OUVERTE tant que tout n'est pas payé. Le trigger
--    payments_close_order ferme la commande quand le total est atteint.
--
-- Aucune donnée existante n'est modifiée (paid_qty = 0 partout, les
-- paiements déjà enregistrés restent tels quels).
-- Exécution : coller ce fichier dans l'éditeur SQL de Supabase
-- (projet restaurant PROJET_RIDWANE) puis « Run ».

-- 1. Quantité payée par ligne de commande.
alter table public.order_items
  add column if not exists paid_qty integer not null default 0;

-- 2. Vue : définition actuelle exacte (13_pilier34.sql : livraison +
--    commandes en ligne, left join), + 'paid_qty' dans les produits.
--    (drop + create : « create or replace » échoue si une colonne est
--    insérée au milieu — erreur 42P16. Le drop supprime aussi les
--    droits : le grant juste après la vue les restaure.)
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
                    'price', i.unit_price, 'qty', i.qty, 'paid_qty', i.paid_qty, 'note', i.note) order by i.name_snapshot)
                 from public.order_items i where i.order_id = o.id), '[]'::jsonb) as items,
       coalesce((select sum(p.amount) from public.payments p where p.order_id = o.id), 0) as paid,
       coalesce((select jsonb_agg(jsonb_build_object(
                    'amt', p.amount, 'op', p.method, 'ph', p.phone, 't', p.paid_at,
                    'by', (select s.full_name from public.staff s where s.id = p.received_by)) order by p.paid_at)
                 from public.payments p where p.order_id = o.id), '[]'::jsonb) as pays
  from public.orders o
  left join public.resto_tables t on t.id = o.table_id;

grant select on public.v_orders_full to authenticated;

-- 3. Paiement lié à des produits précis.
--    p_items    : [{ "item_id": "<uuid order_items.id>", "qty": 1 }, ...]
--    p_payments : [{ "method": "especes", "amount": 50, "phone": null }, ...]
--    La somme des moyens doit être égale au total des produits choisis.
create or replace function public.staff_pay_items(p_order uuid, p_items jsonb, p_payments jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_total numeric; v_paid numeric; v_left numeric;
  v_items_total numeric := 0;
  e jsonb; p jsonb; v_price numeric; v_qty int; v_paid_qty int; v_pay numeric;
begin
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

  -- Valider les produits et calculer leur total.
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

  -- Encaisser (un paiement par moyen ; reçu par celui qui est connecté).
  for p in select * from jsonb_array_elements(p_payments) loop
    insert into public.payments (order_id, amount, method, phone, received_by)
    values (p_order, round((p->>'amount')::numeric, 2), (p->>'method')::public.payment_method,
            nullif(btrim(coalesce(p->>'phone', '')), ''), (select auth.uid()));
  end loop;

  -- Marquer les quantités payées.
  for e in select * from jsonb_array_elements(p_items) loop
    update public.order_items set paid_qty = paid_qty + (e->>'qty')::int
      where id = (e->>'item_id')::uuid;
  end loop;

  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.order_id = p_order;
  v_left := v_total - v_paid;
  return jsonb_build_object('paid', v_paid, 'left', round(greatest(v_left, 0), 2));
end $$;

revoke all on function public.staff_pay_items(uuid, jsonb, jsonb) from public;
grant execute on function public.staff_pay_items(uuid, jsonb, jsonb) to authenticated;


-- ===== 18_moyen_par_produit_paye.sql =====
-- 18 — Moyen de paiement par produit payé : chaque unité payée garde
-- le moyen qui l'a payée (especes / bankily / masrivi / sedad / click),
-- pour la couleur du bouton dans la Liste paiement : vert = espèces,
-- jaune = mobile money, rouge = pas encore payé.
--
-- 1. order_items.paid_methods : un code de moyen par unité payée,
--    dans l'ordre des paiements (ex. ['especes','bankily']).
-- 2. v_orders_full : expose paid_methods dans le JSON des produits.
-- 3. staff_pay_items : répartit les moyens choisis sur les unités
--    payées (dans l'ordre : chaque unité prend le moyen du premier
--    paiement qui couvre encore son prix).
--
-- Aucune donnée existante n'est modifiée (paid_methods = {} partout ;
-- les unités déjà payées avant cette migration n'ont pas de moyen
-- enregistré — l'interface les affiche en vert par défaut, ou en jaune
-- si tous les paiements de la commande sont en mobile money).
-- Exécution : coller ce fichier dans l'éditeur SQL de Supabase
-- (projet restaurant PROJET_RIDWANE) puis « Run ».

-- 1. Moyen de chaque unité payée.
alter table public.order_items
  add column if not exists paid_methods text[] not null default '{}';

-- 2. Vue : définition actuelle exacte (17_paiement_par_produit.sql),
--    + 'paid_methods' dans les produits.
--    (drop + create : « create or replace » échoue si une colonne est
--    insérée au milieu — erreur 42P16. Le drop supprime aussi les
--    droits : le grant juste après la vue les restaure.)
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
                    'price', i.unit_price, 'qty', i.qty, 'paid_qty', i.paid_qty,
                    'paid_methods', i.paid_methods, 'note', i.note) order by i.name_snapshot)
                 from public.order_items i where i.order_id = o.id), '[]'::jsonb) as items,
       coalesce((select sum(p.amount) from public.payments p where p.order_id = o.id), 0) as paid,
       coalesce((select jsonb_agg(jsonb_build_object(
                    'amt', p.amount, 'op', p.method, 'ph', p.phone, 't', p.paid_at,
                    'by', (select s.full_name from public.staff s where s.id = p.received_by)) order by p.paid_at)
                 from public.payments p where p.order_id = o.id), '[]'::jsonb) as pays
  from public.orders o
  left join public.resto_tables t on t.id = o.table_id;

grant select on public.v_orders_full to authenticated;

-- 3. Paiement lié à des produits précis (avec le moyen par unité).
--    p_items    : [{ "item_id": "<uuid order_items.id>", "qty": 1 }, ...]
--    p_payments : [{ "method": "especes", "amount": 50, "phone": null }, ...]
--    La somme des moyens doit être égale au total des produits choisis.
create or replace function public.staff_pay_items(p_order uuid, p_items jsonb, p_payments jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_total numeric; v_paid numeric; v_left numeric;
  v_items_total numeric := 0;
  e jsonb; p jsonb; v_price numeric; v_qty int; v_paid_qty int; v_pay numeric;
  v_pay_methods text[]; v_pay_remaining numeric[]; v_m text; v_k int; v_u int; v_methods text[];
begin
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

  -- Valider les produits et calculer leur total.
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
            nullif(btrim(coalesce(p->>'phone', '')), ''), (select auth.uid()));
  end loop;

  -- Marquer les quantités payées + le moyen de chaque unité payée.
  -- (Chaque unité prend le moyen du premier paiement qui couvre encore
  -- son prix — dans l'ordre des moyens choisis.)
  for e in select * from jsonb_array_elements(p_items) loop
    select i.unit_price into v_price
      from public.order_items i where i.id = (e->>'item_id')::uuid;
    v_methods := array[]::text[];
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
    end loop;
    update public.order_items
       set paid_qty = paid_qty + (e->>'qty')::int,
           paid_methods = paid_methods || v_methods
     where id = (e->>'item_id')::uuid;
  end loop;

  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.order_id = p_order;
  v_left := v_total - v_paid;
  return jsonb_build_object('paid', v_paid, 'left', round(greatest(v_left, 0), 2));
end $$;

revoke all on function public.staff_pay_items(uuid, jsonb, jsonb) from public;
grant execute on function public.staff_pay_items(uuid, jsonb, jsonb) to authenticated;


-- ===== 20_note_commande_admin.sql =====
-- 20 — Description d'une commande quand c'est l'admin qui la prend.
--
-- Contexte (Eod, 24/11, photo de la fenêtre « Modifier » d'une commande) :
-- quand il clique sur « Admin » comme serveuse, il veut pouvoir écrire une
-- petite description pour la commande — seulement dans ce cas-là.
--
-- 1. v_orders_full : expose orders.note (la description de la commande,
--    ≤ 300 caractères, déjà remplie à la création depuis « Note pour toute
--    la commande »). La note était déjà en base mais invisible dans l'appli.
-- 2. staff_set_order_note(p_order, p_note) : changer la description d'une
--    commande (admin, gérant ou compte partagé Serveur). Une description
--    vide efface celle qui existe.
--
-- Aucune donnée existante n'est modifiée (les notes existantes restent).
-- Exécution : coller ce fichier dans l'éditeur SQL de Supabase
-- (projet restaurant PROJET_RIDWANE) puis « Run ».

-- 1. Vue : définition actuelle exacte (19_produit_importe_60.sql),
--    + o.note (description de la commande).
--    (drop + create : « create or replace » échoue si une colonne est
--    insérée au milieu — erreur 42P16. Le drop supprime aussi les
--    droits : le grant juste après la vue les restaure.)
drop view if exists public.v_orders_full;
create view public.v_orders_full with (security_invoker = true) as
select o.id,
       o.order_no,
       o.status,
       o.channel,
       o.subtotal,
       o.note,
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
                    'price', i.unit_price, 'qty', i.qty, 'paid_qty', i.paid_qty,
                    'paid_methods', i.paid_methods, 'takeaway_flags', i.takeaway_flags,
                    'note', i.note) order by i.name_snapshot)
                 from public.order_items i where i.order_id = o.id), '[]'::jsonb) as items,
       coalesce((select sum(p.amount) from public.payments p where p.order_id = o.id), 0) as paid,
       coalesce((select jsonb_agg(jsonb_build_object(
                    'amt', p.amount, 'op', p.method, 'ph', p.phone, 't', p.paid_at,
                    'by', (select s.full_name from public.staff s where s.id = p.received_by)) order by p.paid_at)
                 from public.payments p where p.order_id = o.id), '[]'::jsonb) as pays
  from public.orders o
  left join public.resto_tables t on t.id = o.table_id;

grant select on public.v_orders_full to authenticated;

-- 2. Changer la description d'une commande.
create or replace function public.staff_set_order_note(p_order uuid, p_note text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_note text;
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

  if not exists (select 1 from public.orders o where o.id = p_order and o.status <> 'annule') then
    raise exception 'Commande inconnue ou annulée' using errcode = '22023';
  end if;

  v_note := nullif(btrim(coalesce(p_note, '')), '');
  if v_note is not null and char_length(v_note) > 300 then
    raise exception 'Description trop longue (300 caractères maximum)' using errcode = '22023';
  end if;

  update public.orders set note = v_note where id = p_order;
end $$;

revoke all on function public.staff_set_order_note(uuid, text) from public;
grant execute on function public.staff_set_order_note(uuid, text) to authenticated;


-- ===== 21_alerte_stock_cuisine.sql =====
-- 21 — Alerte stock cuisine visible sur TOUS les profils.
--
-- Contexte (Eod, 24/11) : quand un article de cuisine atteint son seuil
-- (min_cuisine, réglable dans l'onglet Stock Cuisine, bouton
-- « Seuil d'alerte »), un message d'alerte rouge s'affiche en haut de
-- l'appli, sur TOUS les profils (admin, gérant, cuisine, serveuses).
--
-- La lecture directe de v_stock est bloquée pour les serveuses et la
-- cuisine par la RLS (stock_items / stock_movements : is_manager() =
-- admin/gérant seulement), donc une fonction SECURITY DEFINER expose
-- juste la liste des articles bas — lecture seule, rien d'autre.
-- Seuil = 0 veut dire « pas d'alerte » (comme dans l'onglet Stock Cuisine).
--
-- Exécution : coller ce fichier dans l'éditeur SQL de Supabase
-- (projet restaurant PROJET_RIDWANE) puis « Run ».

create or replace function public.stock_low_cuisine()
returns table (name text, unit text, qty numeric, min_qty numeric)
language sql security definer set search_path = public, pg_temp as $$
  select i.name, i.unit,
         coalesce(sum(m.qty) filter (where m.location = 'cuisine'), 0)::numeric(12,3) as qty,
         i.min_cuisine as min_qty
    from public.stock_items i
    left join public.stock_movements m on m.item_id = i.id
   where i.is_active and i.min_cuisine > 0
   group by i.id
  having coalesce(sum(m.qty) filter (where m.location = 'cuisine'), 0) <= i.min_cuisine
   order by i.name;
$$;

revoke all on function public.stock_low_cuisine() from public;
grant execute on function public.stock_low_cuisine() to authenticated;


-- ===== 22_clients_mensuels_credit.sql =====
-- 22 — Clients mensuels à crédit : Moc (Mochtar), Vh (Vehmi), Br (Brahim).
--
-- Contexte (Eod, 24/11) : ce sont des clients qui paient chaque fin de mois.
-- Dans « Nouvelle commande », on choisit soit le numéro de table, soit le
-- nom du client (clients crédit) — les noms s'ajoutent à côté des tables.
-- La commande part DIRECTEMENT sur le crédit du client : chaque jour, quand
-- il prend, le montant s'ajoute à ce qu'il avait déjà pris (le solde
-- s'accumule tout le mois). Fin du mois, il paie dans l'onglet Crédit
-- (nom complet : clients du mois) et on clôture sa commande.
--
-- Règle d'affichage : côté table le code court (clients crédit), côté Crédit
-- le nom complet. Une commande à crédit ne se paie PAS à la caisse
-- (pas de bouton « Payer » dessus) : elle se paie uniquement dans
-- l'onglet Crédit, sinon le montant serait compté deux fois.
--
-- Exécution : coller ce fichier dans l'éditeur SQL de Supabase
-- (projet restaurant PROJET_RIDWANE) puis « Run ».
-- Aucune donnée existante n'est modifiée (les clients et les tables sont
-- créés seulement s'ils n'existent pas déjà).

-- 1. Lien table -> client à crédit (une table « client » = un client).
alter table public.resto_tables
  add column if not exists credit_customer_id uuid
  references public.credit_customers (id) on delete set null;

-- 2-3. (Ridwane : aucun client crédit par défaut, à créer dans l'app si besoin)
-- 4. Synchronisation du crédit d'une commande : le montant de la commande
--    qui n'est pas encore sur le crédit s'ajoute au solde du client.
--    Appelée après chaque prise de commande (création ET ajout de produits,
--    qui fusionnent dans la commande ouverte de la table) : seul le delta
--    est ajouté, jamais deux fois le même montant.
create or replace function public.sync_order_credit(p_order uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_customer uuid; v_total numeric; v_credited numeric; v_delta numeric; v_no bigint;
begin
  select t.credit_customer_id, o.subtotal, o.order_no
    into v_customer, v_total, v_no
    from public.orders o
    join public.resto_tables t on t.id = o.table_id
   where o.id = p_order;
  if v_customer is null then return; end if; -- table normale : rien à faire
  select coalesce(sum(ct.amount), 0) into v_credited
    from public.credit_transactions ct
   where ct.order_id = p_order and ct.type = 'credit';
  v_delta := coalesce(v_total, 0) - v_credited;
  if v_delta <= 0 then return; end if; -- rien de nouveau (ou produits retirés)
  insert into public.credit_transactions (customer_id, order_id, amount, type, note)
  values (v_customer, p_order, v_delta, 'credit', 'Commande CD-' || v_no);
  update public.credit_customers set balance = balance + v_delta where id = v_customer;
end $$;

revoke all on function public.sync_order_credit(uuid) from public;
grant execute on function public.sync_order_credit(uuid) to authenticated;

-- 5. Prise de commande : même version que le SQL 16, + la synchronisation
--    du crédit juste après la création / fusion de la commande.
--    (Copie exacte de supabase/14_serveuse_par_commande.sql, une ligne ajoutée.)
create or replace function public.staff_place_order(p_table_code text, p_items jsonb, p_note text default null, p_by uuid default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid; v_lines jsonb; v_by text; v_role text; v_staff uuid;
begin
  if not public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    raise exception 'Non autorisé : seuls les serveurs, le gérant et l''admin prennent les commandes' using errcode = '42501';
  end if;

  v_staff := (select auth.uid());
  if p_by is not null then
    if not (
      public.has_role(array['admin', 'gerant']::public.staff_role[])
      or (
        public.has_role(array['serveur']::public.staff_role[])
        and exists (select 1 from public.staff s where s.id = auth.uid() and s.full_name = 'Serveur')
      )
    ) then
      raise exception 'Non autorisé : seul l''admin, le gérant ou le compte Serveur peut attribuer une commande à une autre serveuse' using errcode = '42501';
    end if;
    if not exists (select 1 from public.staff s where s.id = p_by and s.is_active and s.role = 'serveur') then
      raise exception 'Serveuse inconnue ou inactive' using errcode = '22023';
    end if;
    v_staff := p_by;
  end if;

  select * into t from public.resto_tables where code = upper(p_table_code);
  if t.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;

  v_order := public.place_order_core(t.id, p_items, p_note, 'serveur', v_staff);

  -- Crédit mensuel (SQL 22) : si la table est liée à un client à crédit,
  -- le montant non encore crédité s'ajoute à son solde.
  perform public.sync_order_credit(v_order);

  select coalesce(jsonb_agg(jsonb_build_object(
           'name', m.name,
           'qty',  greatest(1, least(99, coalesce((e->>'qty')::int, 1))),
           'note', nullif(btrim(coalesce(e->>'note', '')), '')) order by m.name), '[]'::jsonb)
    into v_lines
    from jsonb_array_elements(p_items) e
    join public.menu_items m on m.id = (e->>'menu_item_id')::uuid;

  select s.full_name, s.role::text into v_by, v_role from public.staff s where s.id = v_staff;

  insert into public.order_tickets (order_id, order_no, table_label, by_name, by_role, lines, note)
  values (v_order, (select o.order_no from public.orders o where o.id = v_order), t.label,
          v_by, v_role, v_lines, nullif(btrim(coalesce(p_note, '')), ''));
  return v_order;
end $$;

revoke all on function public.staff_place_order(text, jsonb, text, uuid) from public;
grant execute on function public.staff_place_order(text, jsonb, text, uuid) to authenticated;

-- 6. Clôturer la commande d'un client mensuel après son paiement de fin de
--    mois (admin / gérant seulement ; la commande reste ouverte tout le mois
--    sinon, elle se remplit à chaque commande du client).
create or replace function public.staff_close_order(p_order uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_credit uuid;
begin
  if not public.has_role(array['admin', 'gerant']::public.staff_role[]) then
    raise exception 'Non autorisé : seul l''admin ou le gérant peut clôturer une commande à crédit' using errcode = '42501';
  end if;
  select t.credit_customer_id into v_credit
    from public.orders o join public.resto_tables t on t.id = o.table_id
   where o.id = p_order;
  if v_credit is null then
    raise exception 'Seule une commande à crédit peut être clôturée ainsi' using errcode = '22023';
  end if;
  update public.orders set closed_at = now()
   where id = p_order and status <> 'annule' and closed_at is null;
end $$;

revoke all on function public.staff_close_order(uuid) from public;
grant execute on function public.staff_close_order(uuid) to authenticated;


-- ===== 23_stocks_relies.sql =====
-- ============================================================================
-- CAFÉ DUGOUT — 23. Stocks reliés : commande → stock, rupture au menu
-- À exécuter une fois dans le SQL Editor (après 22).
--
-- Le problème : les fiches techniques (recipes) déduisaient les quantités
-- de la table « ingredients » (onglet Recettes), JAMAIS du stock compté
-- (stock_items : magasin / cuisine). Et un plat en rupture restait
-- commandable. Ici les deux stocks sont reliés :
--
--  1. ingredients.stock_item_id : chaque ingrédient peut être lié à son
--     article de stock (même nom, ou choisi dans l'assistant). Sans lien,
--     la déduction et la rupture ne peuvent pas le suivre.
--  2. staff_deduct_recipe (recréée) : à chaque commande, en plus de la
--     déduction des ingrédients, elle déduit les mêmes quantités du STOCK
--     CUISINE SEULEMENT. Le magasin ne bouge JAMAIS ici : il ne diminue
--     que quand on y prend quelque chose pour l'envoyer en cuisine
--     (stockOut / « Envoie X en cuisine »). Conversion d'unités (g/kg,
--     ml/L, pcs/unité). Chaque prise est un mouvement « sortie » avec la
--     note « Commande CD-XXX » : on voit dans l'historique du stock ce
--     qui est parti pour quelle commande. La déduction stock ne bloque
--     JAMAIS une commande (erreur avalée par ingrédient).
--  3. menu_stock_status() : pour chaque plat qui a une fiche, dit s'il est
--     en rupture (un ingrédient lié n'a plus assez de stock pour UN plat)
--     et quels ingrédients manquent. SECURITY DEFINER : lisible par toute
--     l'équipe, même les serveuses (qui ne voient pas v_stock).
-- ============================================================================

-- 1. Lien ingrédient -> article de stock --------------------------------------
alter table public.ingredients
  add column if not exists stock_item_id uuid references public.stock_items (id) on delete set null;
create index if not exists ingredients_stock_item_idx on public.ingredients (stock_item_id);

-- Normalisation d'un nom pour comparer ingrédient et article de stock
-- (minuscules, sans accents, « œufs » = « oeufs »).
create or replace function public.stock_norm(p text) returns text
language sql immutable as $$
  select lower(btrim(translate(
    replace(replace(coalesce(p, ''), 'œ', 'oe'), 'æ', 'ae'),
    'àâäéèêëîïôöùûüç', 'aaaeeeeiioouuuc')));
$$;

-- Conversion d'une quantité d'une unité à l'autre (null si impossible).
create or replace function public.stock_convert(p_qty numeric, p_from text, p_to text) returns numeric
language sql immutable as $$
  select case
    when p_qty is null or p_from is null or p_to is null then null
    when p_from = p_to then p_qty
    when p_from in ('pcs', 'unité') and p_to in ('pcs', 'unité') then p_qty
    when p_from = 'g'  and p_to = 'kg' then p_qty / 1000
    when p_from = 'kg' and p_to = 'g'  then p_qty * 1000
    when p_from = 'ml' and p_to = 'L'  then p_qty / 1000
    when p_from = 'L'  and p_to = 'ml' then p_qty * 1000
    else null
  end;
$$;

-- 2. Déduction à la commande : ingrédients + stock lié ------------------------
drop function if exists public.staff_deduct_recipe(uuid);
create or replace function public.staff_deduct_recipe(p_order uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_item record;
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
    select r.ingredient_id, sum(r.qty * i.qty) as need, r.unit as unit
      from public.order_items i
      join public.recipes r on r.menu_item_id = i.menu_item_id
     where i.order_id = p_order
     group by r.ingredient_id, r.unit
    union all
    select o.ingredient_id, sum(o.qty * i.qty) as need, g.unit as unit
      from public.order_items i
      join public.recipe_options o on o.menu_item_id = i.menu_item_id and o.required
      join public.ingredients g on g.id = o.ingredient_id
     where i.order_id = p_order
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

  return v_alerts;
end $$;

-- 3. Rupture au menu : plats dont un ingrédient lié manque pour UN plat -----
create or replace function public.menu_stock_status()
returns table (menu_item_id uuid, missing text)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_dish record;
  v_ing record;
  v_stock_item uuid;
  v_stock_unit text;
  v_need numeric;
  v_avail numeric;
  v_name text;
  v_missing text[];
begin
  for v_dish in
    select distinct m.id from public.menu_items m
     where exists (select 1 from public.recipes r where r.menu_item_id = m.id)
        or exists (select 1 from public.recipe_options o where o.menu_item_id = m.id and o.required)
  loop
    v_missing := '{}';
    for v_ing in
      select r.ingredient_id, r.qty as need, r.unit as unit
        from public.recipes r where r.menu_item_id = v_dish.id
      union all
      select o.ingredient_id, o.qty as need, g.unit as unit
        from public.recipe_options o
        join public.ingredients g on g.id = o.ingredient_id
       where o.menu_item_id = v_dish.id and o.required
    loop
      select g.stock_item_id into v_stock_item from public.ingredients g where g.id = v_ing.ingredient_id;
      if v_stock_item is null then
        select s.id into v_stock_item from public.stock_items s
         where s.is_active
           and public.stock_norm(s.name) = (select public.stock_norm(g2.name) from public.ingredients g2 where g2.id = v_ing.ingredient_id)
         order by s.name limit 1;
      end if;
      if v_stock_item is not null then
        select s.unit into v_stock_unit from public.stock_items s where s.id = v_stock_item;
        v_need := public.stock_convert(v_ing.need, v_ing.unit, v_stock_unit);
        if v_need is not null and v_need > 0 then
          -- Rupture = stock CUISINE insuffisant (le magasin ne compte pas :
          -- il faut d'abord l'envoyer en cuisine).
          select coalesce(sum(qty), 0) into v_avail from public.stock_movements
           where item_id = v_stock_item and location = 'cuisine';
          if v_avail < v_need then
            select g.name into v_name from public.ingredients g where g.id = v_ing.ingredient_id;
            v_missing := v_missing || v_name;
          end if;
        end if;
      end if;
    end loop;
    if array_length(v_missing, 1) > 0 then
      menu_item_id := v_dish.id;
      missing := array_to_string(v_missing, ', ');
      return next;
    end if;
  end loop;
end $$;

revoke all on function public.menu_stock_status() from public, anon;
grant execute on function public.menu_stock_status() to authenticated;
revoke all on function public.staff_deduct_recipe(uuid) from public, anon;
grant execute on function public.staff_deduct_recipe(uuid) to authenticated;
revoke all on function public.stock_norm(text) from public, anon;
grant execute on function public.stock_norm(text) to authenticated;
revoke all on function public.stock_convert(numeric, text, text) from public, anon;
grant execute on function public.stock_convert(numeric, text, text) to authenticated;


-- ===== 24_badge_stock_serveuse.sql =====
-- ============================================================================
-- CAFÉ DUGOUT — 24. Badge de stock sur la grille serveuse (téléphones)
-- À exécuter une fois dans le SQL Editor (après 23).
--
-- Eod (24/11, photo d'un TPE) veut la prise de commande des serveuses
-- comme sur sa photo : une grille de tuiles (photos gardées), le nombre
-- de stock en haut à droite de chaque tuile, un clic = +1 dans la
-- commande en bas. Le stock des plats préparés (zrig, NSNS, cafés…)
-- sera ajouté par l'admin côté Stock : dès que l'article existe sous le
-- même nom que le plat, le badge apparaît.
--
--  1. menu_stock_counts() : pour chaque plat dispo, le stock CUISINE de
--     l'article du même nom (nom normalisé, comme SQL 23) + son unité.
--     SECURITY DEFINER : les serveuses ne voient pas v_stock (RLS
--     is_manager), mais le badge doit s'afficher sur leur téléphone.
--     Pas d'article du même nom → pas de ligne → pas de badge.
--  2. menu_stock_status() recréée (définition SQL 23 + une 2e boucle) :
--     un plat est aussi en rupture quand l'article de stock du même nom
--     est à 0 en cuisine (on ne peut plus le vendre). Le magasin ne
--     compte pas. Un plat déjà signalé par les fiches n'est pas doublé.
-- ============================================================================

-- 1. Compteurs de stock par plat (badge) --------------------------------------
create or replace function public.menu_stock_counts()
returns table (menu_item_id uuid, qty numeric, unit text)
language sql security definer set search_path = public, pg_temp as $$
  select m.id,
         coalesce((select sum(mv.qty)
                     from public.stock_movements mv
                    where mv.item_id = s.id and mv.location = 'cuisine'), 0),
         s.unit
    from public.menu_items m
    join lateral (
      select si.id, si.unit
        from public.stock_items si
       where si.is_active
         and public.stock_norm(si.name) = public.stock_norm(m.name)
       order by si.name
       limit 1
    ) s on true
   where m.is_available;
$$;

revoke all on function public.menu_stock_counts() from public, anon;
grant execute on function public.menu_stock_counts() to authenticated;

-- 2. Rupture au menu : fiches (SQL 23) + article du même nom à 0 ------------
create or replace function public.menu_stock_status()
returns table (menu_item_id uuid, missing text)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_dish record;
  v_ing record;
  v_stock_item uuid;
  v_stock_unit text;
  v_need numeric;
  v_avail numeric;
  v_name text;
  v_missing text[];
  v_done uuid[] := '{}';
begin
  -- Boucle 1 : fiches techniques (SQL 23, inchangée) — un ingrédient lié
  -- n'a plus assez de stock CUISINE pour UN plat.
  for v_dish in
    select distinct m.id from public.menu_items m
     where exists (select 1 from public.recipes r where r.menu_item_id = m.id)
        or exists (select 1 from public.recipe_options o where o.menu_item_id = m.id and o.required)
  loop
    v_missing := '{}';
    for v_ing in
      select r.ingredient_id, r.qty as need, r.unit as unit
        from public.recipes r where r.menu_item_id = v_dish.id
      union all
      select o.ingredient_id, o.qty as need, g.unit as unit
        from public.recipe_options o
        join public.ingredients g on g.id = o.ingredient_id
       where o.menu_item_id = v_dish.id and o.required
    loop
      select g.stock_item_id into v_stock_item from public.ingredients g where g.id = v_ing.ingredient_id;
      if v_stock_item is null then
        select s.id into v_stock_item from public.stock_items s
         where s.is_active
           and public.stock_norm(s.name) = (select public.stock_norm(g2.name) from public.ingredients g2 where g2.id = v_ing.ingredient_id)
         order by s.name limit 1;
      end if;
      if v_stock_item is not null then
        select s.unit into v_stock_unit from public.stock_items s where s.id = v_stock_item;
        v_need := public.stock_convert(v_ing.need, v_ing.unit, v_stock_unit);
        if v_need is not null and v_need > 0 then
          -- Rupture = stock CUISINE insuffisant (le magasin ne compte pas :
          -- il faut d'abord l'envoyer en cuisine).
          select coalesce(sum(qty), 0) into v_avail from public.stock_movements
           where item_id = v_stock_item and location = 'cuisine';
          if v_avail < v_need then
            select g.name into v_name from public.ingredients g where g.id = v_ing.ingredient_id;
            v_missing := v_missing || v_name;
          end if;
        end if;
      end if;
    end loop;
    if array_length(v_missing, 1) > 0 then
      menu_item_id := v_dish.id;
      missing := array_to_string(v_missing, ', ');
      return next;
      v_done := v_done || v_dish.id;
    end if;
  end loop;

  -- Boucle 2 : article de stock du même nom, cuisine à 0 — on ne peut plus
  -- vendre UN plat (ex. Coca-Cola épuisé en cuisine). Un plat déjà signalé
  -- par la boucle des fiches n'est pas doublé.
  for v_dish in
    select m.id from public.menu_items m where m.is_available
  loop
    if v_dish.id = any(v_done) then continue; end if;
    select s.id, s.name into v_stock_item, v_name
      from public.stock_items s
     where s.is_active
       and public.stock_norm(s.name) = (select public.stock_norm(m2.name) from public.menu_items m2 where m2.id = v_dish.id)
     order by s.name limit 1;
    if v_stock_item is not null then
      select coalesce(sum(qty), 0) into v_avail from public.stock_movements
       where item_id = v_stock_item and location = 'cuisine';
      if v_avail < 1 then
        menu_item_id := v_dish.id;
        missing := v_name;
        return next;
      end if;
    end if;
  end loop;
end $$;

revoke all on function public.menu_stock_status() from public, anon;
grant execute on function public.menu_stock_status() to authenticated;


-- ===== 25_deduction_article_meme_nom.sql =====
-- ============================================================================
-- CAFÉ DUGOUT — 25. Déduction de l'article du même nom + plafond stock
-- À exécuter une fois dans le SQL Editor (après 24).
--
-- Règle d'Eod (24/11, photo Coca-Cola) : « si le stock est 1, on peut
-- commander que 1, pas plus ». Deux moitiés :
--
--  1. staff_deduct_recipe (recréée, définition SQL 23 + boucle (c)) : un
--     plat SANS fiche technique qui EST un article de stock (ex. Coca-Cola)
--     déduit 1 unité par plat commandé du stock CUISINE (jamais le magasin).
--     Sans ça, le badge de stock ne bouge jamais quand on commande et la
--     règle « pas plus que le stock » ne tient pas d'une commande à
--     l'autre. Borné à ce qu'il y a (jamais négatif), une erreur n'empêche
--     jamais la commande. Un plat AVEC fiche ne passe pas ici (sa déduction
--     passe par ses ingrédients) : pas de double déduction.
--     Limite connue (préexistante, SQL 23) : la déduction porte sur TOUTES
--     les lignes de la commande ; si on fusionne dans une commande ouverte,
--     les anciennes lignes sont re-déduites — mais la prise est bornée à
--     ce qu'il reste, donc jamais de stock négatif ni de double prise quand
--     le stock est épuisé. (addItems ne déduit toujours pas : écart connu.)
--  2. Le PLAFOND lui-même est côté appli (NewOrderTab / AddItemsDialog) :
--     la quantité commandée (panier + commande ouverte de la table) ne peut
--     pas dépasser le stock cuisine du plat.
-- ============================================================================

drop function if exists public.staff_deduct_recipe(uuid);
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
    select r.ingredient_id, sum(r.qty * i.qty) as need, r.unit as unit
      from public.order_items i
      join public.recipes r on r.menu_item_id = i.menu_item_id
     where i.order_id = p_order
     group by r.ingredient_id, r.unit
    union all
    select o.ingredient_id, sum(o.qty * i.qty) as need, g.unit as unit
      from public.order_items i
      join public.recipe_options o on o.menu_item_id = i.menu_item_id and o.required
      join public.ingredients g on g.id = o.ingredient_id
     where i.order_id = p_order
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
    select i.menu_item_id, sum(i.qty) as qty
      from public.order_items i
     where i.order_id = p_order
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

  return v_alerts;
end $$;

revoke all on function public.staff_deduct_recipe(uuid) from public, anon;
grant execute on function public.staff_deduct_recipe(uuid) to authenticated;


-- ===== 26_corriger_deduction_recette.sql =====
-- ============================================================================
-- CAFÉ DUGOUT — 26. Corriger staff_deduct_recipe (déduction recettes)
-- À exécuter une fois dans le SQL Editor (après 25).
--
-- Problème trouvé le 24/11 ~16:27 : l'appel de staff_deduct_recipe sur une
-- commande contenant un plat AVEC fiche technique (ex. exe, Zrig) échoue :
--   42703 record "v_ing" has no field "threshold"
-- La version en base semble être un brouillon qui référence v_ing.threshold
-- (champ inexistant ; la colonne s'appelle min_threshold). Conséquence :
-- tant que ce n'est pas corrigé, AUCUNE déduction ne se fait sur les
-- commandes avec fiche (la fonction s'arrête en erreur — les boucles (b)
-- et (c) ne tournent pas non plus pour cette commande). Les commandes
-- elles-mêmes ne sont pas bloquées (l'appli ignore l'erreur), mais le
-- stock ne bouge pas.
--
-- Correctif : réappliquer la définition complète et corrigée (identique à
-- celle du fichier 25, avec v_ing.min_threshold partout). Aucun autre
-- changement de comportement.
-- ============================================================================

drop function if exists public.staff_deduct_recipe(uuid);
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
    select r.ingredient_id, sum(r.qty * i.qty) as need, r.unit as unit
      from public.order_items i
      join public.recipes r on r.menu_item_id = i.menu_item_id
     where i.order_id = p_order
     group by r.ingredient_id, r.unit
    union all
    select o.ingredient_id, sum(o.qty * i.qty) as need, g.unit as unit
      from public.order_items i
      join public.recipe_options o on o.menu_item_id = i.menu_item_id and o.required
      join public.ingredients g on g.id = o.ingredient_id
     where i.order_id = p_order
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
    select i.menu_item_id, sum(i.qty) as qty
      from public.order_items i
     where i.order_id = p_order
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

  return v_alerts;
end $$;

revoke all on function public.staff_deduct_recipe(uuid) from public, anon;
grant execute on function public.staff_deduct_recipe(uuid) to authenticated;


-- ===== 27_carton_convertible.sql =====
-- ============================================================================
-- CAFÉ DUGOUT — 27. Carton convertible 1:1 avec pièce / unité
-- À exécuter une fois dans le SQL Editor (après 26).
--
-- Pourquoi : 1 carton de lait zrig fait 3 zrig, donc 1 zrig consomme
-- 1/3 de carton. La fiche du Zrig exprime cette quantité en « pcs »
-- (les fiches n'acceptent que g / ml / pcs), mais le stock du lait zrig
-- est compté en « carton » — et stock_convert retournait NULL pour
-- pcs <-> carton, donc la déduction du lait zrig ne se faisait jamais.
-- Un carton est un contenant comptable comme une pièce : 1 carton = 1 pcs
-- = 1 unité pour la conversion. Même règle pour le lait café (carton).
-- Aucun autre comportement ne change (g/kg et ml/L inchangés).
-- ============================================================================

create or replace function public.stock_convert(p_qty numeric, p_from text, p_to text) returns numeric
language sql immutable as $$
  select case
    when p_qty is null or p_from is null or p_to is null then null
    when p_from = p_to then p_qty
    when p_from in ('pcs', 'unité', 'carton') and p_to in ('pcs', 'unité', 'carton') then p_qty
    when p_from = 'g'  and p_to = 'kg' then p_qty / 1000
    when p_from = 'kg' and p_to = 'g'  then p_qty * 1000
    when p_from = 'ml' and p_to = 'L'  then p_qty / 1000
    when p_from = 'L'  and p_to = 'ml' then p_qty * 1000
    else null
  end;
$$;


-- ===== 28_supprimer_plafond_100.sql =====
-- SQL 28 — Supprimer le plafond « 100 articles » (Eod, 27/11)
-- La commande d'une table fusionne toute la journee (tant qu'elle n'est
-- pas entierement payee) : une table qui commande beaucoup depassait
-- 100 articles et le client voyait « Commande trop volumineuse :
-- appelez le serveur ». Le plafond est supprime ; restent la limite
-- de 40 articles differents par envoi et le plafond de 99 par ligne.
-- A appliquer dans le SQL Editor Supabase (projet PROJET_RIDWANE).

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


-- ===== 29_separer_matin_soir.sql =====
-- SQL 29 — Séparer Matin / Soir par table (Eod, 30/11)
-- Matin et soir séparés.
-- avant 15h UTC) et une commande du soir (ouverte à 15h+ UTC) sur la MÊME
-- table sont DEUX commandes séparées, jamais fusionnées. Avant, la commande
-- d'une table fusionnait toute la journée ; désormais la fusion ne se fait
-- que dans la même période (Matin < 15h, Soir >= 15h, heure UTC = Nouakchott).
-- À appliquer dans le SQL Editor Supabase (projet PROJET_RIDWANE).
-- Les commandes déjà ouvertes restent telles quelles (la S1 du matin,
-- CD-0579, contient déjà des articles du soir fusionnés — on ne les sépare
-- pas rétroactivement) ; la séparation s'applique aux NOUVELLES commandes.
-- Tout est dans une transaction : si une instruction échoue, rien n'est appliqué.
begin;

-- 1. Colonne period : 'matin' si ouverte avant 15h (UTC), 'soir' sinon.
alter table public.orders add column if not exists period text not null default 'matin';
-- Remplir les commandes existantes d'après opened_at (heure UTC).
update public.orders set period = case when extract(hour from opened_at at time zone 'UTC') < 15 then 'matin' else 'soir' end;
-- Contrainte de validité.
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'orders_period_check') then
    alter table public.orders add constraint orders_period_check check (period in ('matin','soir'));
  end if;
end $$;

-- 2. Unicité : une commande ouverte par table ET par période.
drop index if exists public.orders_one_open_per_table;
create unique index if not exists orders_one_open_per_table_period
  on public.orders (table_id, period)
  where (status <> 'annule' and closed_at is null);

-- 3. place_order_core : la période est celle du moment (heure UTC) ; la
-- fusion ne se fait que dans la même période. Une commande du matin et une
-- commande du soir sur la même table ne fusionnent plus.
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
  v_period text;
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

  -- Période du moment (heure UTC = Nouakchott) : Matin < 15h, Soir >= 15h.
  v_period := case when extract(hour from now() at time zone 'UTC') < 15 then 'matin' else 'soir' end;

  insert into public.orders (table_id, status, channel, note, created_by, period)
  values (p_table_id, 'attente', p_channel, nullif(btrim(coalesce(p_note, '')), ''), p_staff, v_period)
  on conflict (table_id, period) where (status <> 'annule' and closed_at is null) do nothing
  returning id into v_order;

  if v_order is null then
    select o.id into v_order
      from public.orders o
     where o.table_id = p_table_id and o.period = v_period and o.status <> 'annule' and o.closed_at is null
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

-- 4. QR client (parqué pour ce client, mais correct) : quand une table a deux
-- commandes ouvertes (matin + soir), renvoyer la plus récente (= la période
-- en cours), pas une au hasard.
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
     order by o.opened_at desc
     limit 1
  ) x;
  return v;
end $$;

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
     order by o.opened_at desc
     limit 1
  ) x
$$;

commit;


-- ===== 34_commande_hors_ligne_client_ref.sql =====
-- SQL 34 — Commande hors-ligne : client_ref anti-doublon (Eod, 04/12).
-- « Même si le wifi est éteint je veut les commandes passe » : la
-- serveuse tape sa commande, elle part en file locale (IndexedDB) et
-- s'envoie seule au retour du réseau. Si l'envoi a réussi mais que la
-- réponse s'est perdue (wifi lent), le renvoi ne doit JAMAIS créer de
-- doublon — ni une deuxième commande, ni les articles deux fois.
--
-- Mécanisme (le même que client_place_order_secure, SQL 13, mais pour
-- la prise de commande de l'équipe, y compris la FUSION dans une
-- commande déjà ouverte) :
--   1. Nouvelle table public.offline_idempotency (client_ref → order_id) :
--      une ligne par opération envoyée. La déduplication se fait sur
--      l'OPÉRATION, pas sur la commande : une fusion (ajout de produits
--      dans une commande ouverte) avec le même client_ref ne re-fusionne
--      pas — sinon les articles seraient ajoutés deux fois. (Se baser
--      sur orders.client_ref seul ne suffirait pas : après une fusion,
--      la commande garde le client_ref de sa création, et le renvoi de
--      la fusion n'aurait rien trouvé à dédupliquer.)
--   2. place_order_core(..., p_client_ref) : si le client_ref a déjà
--      produit une commande, renvoie son id sans rien toucher ; sinon
--      crée/fusionne normalement, enregistre l'opération, et pose le
--      client_ref sur la commande quand elle vient d'être créée.
--   3. staff_place_order(..., p_client_ref, p_ticket_printed) : même
--      déduplication en tête (sans recréer ni bon ni ticket) ; et si le
--      ticket a déjà été imprimé en local sur le Primax avant la synchro
--      (p_ticket_printed = true), le bon est créé déjà marqué imprimé
--      (printed_at = now()) pour ne pas être réimprimé — staff_claim_
--      tickets ne prend que les bons où printed_at is null. La
--      réimpression manuelle (bouton « Bon ») reste possible : la ligne
--      existe. Sans p_ticket_printed (défaut), rien ne change.
-- Les appels existants (3 ou 4 arguments) continuent de fonctionner :
-- les deux nouveaux paramètres ont une valeur par défaut. On supprime
-- les anciennes versions avant de recréer (CREATE OR REPLACE ne peut
-- pas changer une signature) ; il ne reste qu'UNE version de chaque
-- fonction, donc pas d'ambiguïté PGRST203 (leçon du SQL 16).
-- Aucune donnée existante n'est modifiée.
begin;

-- 1. Table d'idempotence des opérations hors-ligne.
create table if not exists public.offline_idempotency (
  client_ref uuid primary key,
  order_id uuid not null references public.orders (id) on delete cascade,
  kind text not null default 'order',
  created_at timestamptz not null default now()
);
alter table public.offline_idempotency enable row level security;
revoke all on public.offline_idempotency from anon, authenticated;

-- 2. place_order_core + p_client_ref (copie du SQL 29 + déduplication).
drop function if exists public.place_order_core(uuid, jsonb, text, text, uuid);
create or replace function public.place_order_core(
  p_table_id uuid,
  p_items    jsonb,
  p_note     text,
  p_channel  text,
  p_staff    uuid,
  p_client_ref uuid default null
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order uuid;
  v_item  jsonb;
  v_menu  public.menu_items;
  v_qty   smallint;
  v_note  text;
  v_period text;
  v_existing uuid;
  v_created boolean;
begin
  -- Déduplication : cette opération a déjà été appliquée — renvoyer la
  -- commande sans rien re-fusionner.
  if p_client_ref is not null then
    select oi.order_id into v_existing from public.offline_idempotency oi where oi.client_ref = p_client_ref;
    if v_existing is not null then
      return v_existing;
    end if;
  end if;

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

  -- Période du moment (heure UTC = Nouakchott) : Matin < 15h, Soir >= 15h.
  v_period := case when extract(hour from now() at time zone 'UTC') < 15 then 'matin' else 'soir' end;

  insert into public.orders (table_id, status, channel, note, created_by, period)
  values (p_table_id, 'attente', p_channel, nullif(btrim(coalesce(p_note, '')), ''), p_staff, v_period)
  on conflict (table_id, period) where (status <> 'annule' and closed_at is null) do nothing
  returning id into v_order;

  v_created := v_order is not null;
  if v_order is null then
    select o.id into v_order
      from public.orders o
     where o.table_id = p_table_id and o.period = v_period and o.status <> 'annule' and o.closed_at is null
     limit 1;
    update public.orders set status = 'attente' where id = v_order and status = 'servi';
  end if;

  -- Enregistrer l'opération AVANT la fusion (garde anti-course : si deux
  -- envois du même client_ref arrivent en même temps, un seul insère ;
  -- l'autre renvoie la commande déjà enregistrée sans re-fusionner).
  -- Si la fusion échoue ensuite, toute la transaction est annulée, y
  -- compris cet enregistrement : le renvoi pourra donc réessayer.
  if p_client_ref is not null then
    insert into public.offline_idempotency (client_ref, order_id, kind)
    values (p_client_ref, v_order, 'order')
    on conflict (client_ref) do nothing
    returning order_id into v_existing;
    if v_existing is null then
      select oi.order_id into v_existing from public.offline_idempotency oi where oi.client_ref = p_client_ref;
      return v_existing;
    end if;
    if v_created then
      update public.orders set client_ref = p_client_ref where id = v_order and client_ref is null;
    end if;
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

-- place_order_core reste interne (non appelable depuis l'API).
revoke all on function public.place_order_core(uuid, jsonb, text, text, uuid, uuid) from anon, authenticated;

-- 3. staff_place_order + p_client_ref + p_ticket_printed
--    (copie du SQL 22 + déduplication + bon pré-marqué imprimé).
drop function if exists public.staff_place_order(text, jsonb, text, uuid);
create or replace function public.staff_place_order(p_table_code text, p_items jsonb, p_note text default null, p_by uuid default null, p_client_ref uuid default null, p_ticket_printed boolean default false)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.resto_tables; v_order uuid; v_lines jsonb; v_by text; v_role text; v_staff uuid; v_existing uuid;
begin
  if not public.has_role(array['admin', 'gerant', 'serveur']::public.staff_role[]) then
    raise exception 'Non autorisé : seuls les serveurs, le gérant et l''admin prennent les commandes' using errcode = '42501';
  end if;

  -- Déduplication hors-ligne (AVANT la validation du p_by : si la
  -- serveuse attribuée a été désactivée entre l'envoi et le renvoi, on
  -- renvoie quand même la commande déjà créée sans recréer ni bon ni
  -- ticket ; la synchro du crédit a déjà eu lieu au premier envoi).
  if p_client_ref is not null then
    select oi.order_id into v_existing from public.offline_idempotency oi where oi.client_ref = p_client_ref;
    if v_existing is not null then
      return v_existing;
    end if;
  end if;

  v_staff := (select auth.uid());
  if p_by is not null then
    if not (
      public.has_role(array['admin', 'gerant']::public.staff_role[])
      or (
        public.has_role(array['serveur']::public.staff_role[])
        and exists (select 1 from public.staff s where s.id = auth.uid() and s.full_name = 'Serveur')
      )
    ) then
      raise exception 'Non autorisé : seul l''admin, le gérant ou le compte Serveur peut attribuer une commande à une autre serveuse' using errcode = '42501';
    end if;
    if not exists (select 1 from public.staff s where s.id = p_by and s.is_active and s.role = 'serveur') then
      raise exception 'Serveuse inconnue ou inactive' using errcode = '22023';
    end if;
    v_staff := p_by;
  end if;

  select * into t from public.resto_tables where code = upper(p_table_code);
  if t.id is null then
    raise exception 'Table inconnue: %', p_table_code using errcode = '22023';
  end if;

  v_order := public.place_order_core(t.id, p_items, p_note, 'serveur', v_staff, p_client_ref);

  -- Crédit mensuel (SQL 22) : si la table est liée à un client à crédit,
  -- le montant non encore crédité s'ajoute à son solde.
  perform public.sync_order_credit(v_order);

  select coalesce(jsonb_agg(jsonb_build_object(
           'name', m.name,
           'qty',  greatest(1, least(99, coalesce((e->>'qty')::int, 1))),
           'note', nullif(btrim(coalesce(e->>'note', '')), '')) order by m.name), '[]'::jsonb)
    into v_lines
    from jsonb_array_elements(p_items) e
    join public.menu_items m on m.id = (e->>'menu_item_id')::uuid;

  select s.full_name, s.role::text into v_by, v_role from public.staff s where s.id = v_staff;

  -- Bon cuisine : si le ticket a déjà été imprimé en local (commande
  -- hors-ligne imprimée sur le Primax avant la synchro), on le crée
  -- déjà marqué imprimé pour ne pas le réimprimer.
  insert into public.order_tickets (order_id, order_no, table_label, by_name, by_role, lines, note, printed_at)
  values (v_order, (select o.order_no from public.orders o where o.id = v_order), t.label,
          v_by, v_role, v_lines, nullif(btrim(coalesce(p_note, '')), ''), case when p_ticket_printed then now() else null end);
  return v_order;
end $$;

revoke all on function public.staff_place_order(text, jsonb, text, uuid, uuid, boolean) from public;
grant execute on function public.staff_place_order(text, jsonb, text, uuid, uuid, boolean) to authenticated;

commit;


-- ===== 35_paiement_hors_ligne_client_ref.sql =====
-- SQL 35 — Paiement hors-ligne : client_ref anti-doublon (Eod, 05/12).
-- « Tout hors-ligne » (phase 1 : les paiements) : le paiement est écrit
-- en file locale (IndexedDB) avant l'envoi, comme la commande (SQL 34),
-- et part seul au retour du réseau. Si l'envoi a réussi mais que la
-- réponse s'est perdue (wifi lent), le renvoi ne doit JAMAIS encaisser
-- deux fois — ni deux lignes de paiement, ni paid_qty deux fois.
--
-- Mécanisme (le même que SQL 34, mais pour les paiements) :
--   1. Nouvelle table public.offline_payment_idempotency
--      (client_ref → order_id, payment_ids, result {paid, left}) : une
--      ligne par opération de paiement envoyée.
--   2. staff_pay_items(..., p_client_ref) : la vérification de
--      déduplication est EN PREMIER, avant TOUTE validation — sinon un
--      renvoi après une réponse perdue heurterait « Produit déjà payé
--      (quantité dépassée) » au lieu de renvoyer le résultat déjà
--      enregistré. Si le client_ref a déjà été appliqué, on renvoie le
--      résultat stocké sans rien ré-appliquer. Sinon on applique
--      normalement (copie exacte du SQL 19 : 60 MRU l'unité importée,
--      répartition des moyens par unité), puis on enregistre le mapping.
--      Un verrou consultatif (pg_advisory_xact_lock) sur le client_ref
--      sérialise deux envois concurrents du même paiement (envoi
--      immédiat + synchro auto toutes les 30 s) : le second attend la
--      fin du premier, puis trouve la ligne et renvoie le résultat.
--   3. staff_record_payment(..., p_client_ref) : même traitement.
--      La fonction n'est aujourd'hui appelée par personne dans l'appli
--      (PosProvider.pay est exposé mais jamais appelé ; queries.js
--      recordPayment n'a pas d'appelant) — on l'équipe quand même, pour
--      qu'un futur usage (ou un appel direct) ne puisse pas doubler un
--      encaissement global après une réponse perdue.
-- Les appels existants sans client_ref continuent de fonctionner : le
-- nouveau paramètre a une valeur par défaut. On supprime les anciennes
-- versions avant de recréer (CREATE OR REPLACE ne peut pas changer une
-- signature) ; il ne reste qu'UNE version de chaque fonction, donc pas
-- d'ambiguïté PGRST203 (leçon du SQL 16).
-- Aucune donnée existante n'est modifiée.
begin;

-- 1. Table d'idempotence des opérations de paiement hors-ligne.
create table if not exists public.offline_payment_idempotency (
  client_ref uuid primary key,
  order_id uuid not null references public.orders (id) on delete cascade,
  payment_ids uuid[] not null default '{}',
  result jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table public.offline_payment_idempotency enable row level security;
revoke all on public.offline_payment_idempotency from anon, authenticated;

-- 2. staff_pay_items + p_client_ref (copie du SQL 19 + déduplication).
drop function if exists public.staff_pay_items(uuid, jsonb, jsonb);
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
    if coalesce((e->>'takeaway')::boolean, false) then
      v_price := 60;
    end if;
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
    v_is_tw := coalesce((e->>'takeaway')::boolean, false);
    if v_is_tw then
      v_price := 60;
    end if;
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

revoke all on function public.staff_pay_items(uuid, jsonb, jsonb, uuid) from public;
grant execute on function public.staff_pay_items(uuid, jsonb, jsonb, uuid) to authenticated;

-- 3. staff_record_payment + p_client_ref (copie du SQL 1 §5.7 +
--    déduplication). Même remarque : la déduplication passe en premier,
--    et le verrou consultatif sérialise les envois concurrents.
drop function if exists public.staff_record_payment(uuid, numeric, public.payment_method, text);
create or replace function public.staff_record_payment(p_order uuid, p_amount numeric, p_method public.payment_method, p_phone text default null, p_client_ref uuid default null)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_total numeric; v_paid numeric; v_left numeric; v_existing_result jsonb; v_pid uuid; v_result jsonb;
begin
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
  values (p_order, round(p_amount, 2), p_method, nullif(btrim(coalesce(p_phone, '')), ''), (select auth.uid()))
  returning id into v_pid;

  v_result := jsonb_build_object('paid', v_paid + round(p_amount, 2),
                                 'left', round(greatest(v_left - p_amount, 0), 2));
  if p_client_ref is not null then
    insert into public.offline_payment_idempotency (client_ref, order_id, payment_ids, result)
    values (p_client_ref, p_order, array[v_pid], v_result)
    on conflict (client_ref) do nothing;
  end if;

  return v_result;
end $$;

revoke all on function public.staff_record_payment(uuid, numeric, public.payment_method, text, uuid) from public;
grant execute on function public.staff_record_payment(uuid, numeric, public.payment_method, text, uuid) to authenticated;

commit;


-- ===== 36_mutations_hors_ligne_client_ref.sql =====
-- SQL 36 — Mutations hors-ligne : client_ref anti-doublon (Phase 3, Eod 05/12).
-- « Tout hors-ligne » : quand le wifi est coupé, une dépense ou un plat
-- saisi sur le Primax part en file locale (IndexedDB) et s'envoie seul au
-- retour du réseau. Si l'envoi a réussi mais que la réponse s'est perdue
-- (wifi lent), le renvoi ne doit JAMAIS créer de doublon.
--
-- Mécanisme (le même que SQL 34 pour les commandes, mais côté client) :
-- l'envoi fait un UPSERT sur client_ref (lib/offline/mutation-send.js) :
--   insert ... on conflict (client_ref) do update
-- Le renvoi retrouve la ligne déjà créée au lieu d'en créer une deuxième.
-- Il faut donc une contrainte UNIQUE sur client_ref — c'est TOUT ce que
-- ce SQL ajoute : 2 colonnes + 2 index uniques, aucune fonction touchée,
-- aucune donnée existante modifiée (les lignes existantes gardent
-- client_ref = NULL ; un index unique accepte plusieurs NULL).
--
-- JUSTIFICATION, colonne par colonne :
--   1. expenses.client_ref — l'insert de dépense (addExpense, StatsTab)
--      est le seul insert « simple » de la Phase 3 sans clé naturelle :
--      deux dépenses de même libellé / montant sont légitimes, on ne peut
--      pas dédupliquer sur (label, amount). Sans client_ref, une réponse
--      perdue créerait la dépense deux fois (caisse fausse).
--   2. menu_items.client_ref — l'insert de plat (saveDish, nouveau plat)
--      a le même problème : deux plats de même nom / prix sont possibles
--      (ex. deux jus différents au même prix). Sans client_ref, une
--      réponse perdue créerait le plat deux fois au menu.
--   RIEN pour les autres kinds : les RPC posent des valeurs ABSOLUES
--   (statut, quantité, note, disponibilité, serveuse, table) ou des
--   deletes par id — le rejeu est un no-op sans SQL. RIEN pour
--   staff_record_payment : pay_whole n'est pas implémenté (api.pay est
--   du code mort — aucun appelant, vérifié 05/12 ; Lia et l'UI
--   encaissent par payItems, Phase 2). RIEN pour le stock : les
--   mouvements ne sont PAS idempotents, ils restent en ligne.
--
-- Application : SQL Editor Supabase, UNE fois (idempotent : IF NOT EXISTS).
begin;

alter table public.expenses
  add column if not exists client_ref uuid;

create unique index if not exists expenses_client_ref_uidx
  on public.expenses (client_ref);

alter table public.menu_items
  add column if not exists client_ref uuid;

create unique index if not exists menu_items_client_ref_uidx
  on public.menu_items (client_ref);

commit;
