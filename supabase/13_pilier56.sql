-- ============================================================================
--  CAFÉ DUGOUT — PILIERS 5 (Salle 3D) + 6 (Hors-ligne hybride) — partie 13/13
--  À coller dans Supabase > SQL Editor APRÈS 1_schema.sql (et les suivantes).
--  Idempotent : relançable sans erreur ni doublon.
--
--  Ce que ça ajoute :
--    resto_tables.zone  : 'Z1' | 'Z2' | 'Z3' | 'SALLE' (zone du plan 3D)
--    resto_tables.pos_x : abscisse sur le plan (mètres, repère lib/plan3d.js)
--    resto_tables.pos_z : ordonnée sur le plan (mètres)
--    settings.layout_json : plan complet en JSON (alternative partagée au
--      localStorage quand le gérant veut le même plan sur tous les postes)
--
--  RLS : aucune nouvelle politique nécessaire — les politiques existantes
--  `tables_read` (lecture) et `tables_admin` (écriture admin, 1_schema.sql
--  §7) couvrent déjà ces colonnes ; `settings_admin` couvre layout_json.
-- ============================================================================

-- --- Pilier 5 : position des tables ---------------------------------------
alter table public.resto_tables add column if not exists zone  text;
alter table public.resto_tables add column if not exists pos_x numeric(6, 2);
alter table public.resto_tables add column if not exists pos_z numeric(6, 2);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'resto_tables_zone_check') then
    alter table public.resto_tables
      add constraint resto_tables_zone_check
      check (zone is null or zone in ('Z1', 'Z2', 'Z3', 'SALLE'));
  end if;
end $$;

comment on column public.resto_tables.zone  is 'Zone du plan 3D : Z1, Z2, Z3 ou SALLE (NULL = position par défaut, lib/plan3d.js defaultPos).';
comment on column public.resto_tables.pos_x is 'Abscisse sur le plan 3D (mètres, repère lib/plan3d.js).';
comment on column public.resto_tables.pos_z is 'Ordonnée sur le plan 3D (mètres, repère lib/plan3d.js).';

-- --- Pilier 6 : plan partagé (alternative au localStorage) ------------------
alter table public.settings add column if not exists layout_json jsonb;

comment on column public.settings.layout_json is 'Plan de salle complet en JSON : { "CODE": { "x": n, "z": n, "zone": "Z1" } }. Écrit par le bouton « Sauvegarder positions » de FloorPlan3D quand saveLayout est branché sur Supabase ; sinon le plan reste en localStorage (clé dugout-layout-v1).';

-- ============================================================================
--  SEED OPTIONNEL (commenté) — tables du plan 3D : Z1T1..Z1T9, Z2T1..Z2T9,
--  Z3T1..Z3T4, S1..S6, avec leurs positions par défaut (lib/plan3d.js).
--  À décommenter SEULEMENT si le restaurant adopte ces codes à la place de
--  T01..T20 : les QR codes actuels (T01..T20, EMP) restent valables, ces
--  nouvelles tables s'ajoutent à côté (qr_token généré automatiquement).
--  Ne pas décommenter sans avoir renommé / réimprimé les QR correspondants.
-- ============================================================================
-- insert into public.resto_tables (code, label, seats, zone, pos_x, pos_z) values
--   ('Z1T1', 'Zone 1 · Table 1', 4, 'Z1',  1.20, -6.20),
--   ('Z1T2', 'Zone 1 · Table 2', 4, 'Z1',  4.00, -6.20),
--   ('Z1T3', 'Zone 1 · Table 3', 4, 'Z1',  6.80, -6.20),
--   ('Z1T4', 'Zone 1 · Table 4', 4, 'Z1',  1.20, -4.30),
--   ('Z1T5', 'Zone 1 · Table 5', 4, 'Z1',  4.00, -4.30),
--   ('Z1T6', 'Zone 1 · Table 6', 4, 'Z1',  6.80, -4.30),
--   ('Z1T7', 'Zone 1 · Table 7', 4, 'Z1',  1.20, -2.40),
--   ('Z1T8', 'Zone 1 · Table 8', 4, 'Z1',  4.00, -2.40),
--   ('Z1T9', 'Zone 1 · Table 9', 4, 'Z1',  6.80, -2.40),
--   ('Z2T1', 'Zone 2 · Table 1', 4, 'Z2',  1.20,  2.20),
--   ('Z2T2', 'Zone 2 · Table 2', 4, 'Z2',  4.00,  2.20),
--   ('Z2T3', 'Zone 2 · Table 3', 4, 'Z2',  6.80,  2.20),
--   ('Z2T4', 'Zone 2 · Table 4', 4, 'Z2',  1.20,  4.10),
--   ('Z2T5', 'Zone 2 · Table 5', 4, 'Z2',  4.00,  4.10),
--   ('Z2T6', 'Zone 2 · Table 6', 4, 'Z2',  6.80,  4.10),
--   ('Z2T7', 'Zone 2 · Table 7', 4, 'Z2',  1.20,  6.00),
--   ('Z2T8', 'Zone 2 · Table 8', 4, 'Z2',  4.00,  6.00),
--   ('Z2T9', 'Zone 2 · Table 9', 4, 'Z2',  6.80,  6.00),
--   ('Z3T1', 'Zone 3 · Table 1', 4, 'Z3', 11.60, -4.80),
--   ('Z3T2', 'Zone 3 · Table 2', 4, 'Z3', 11.60, -1.60),
--   ('Z3T3', 'Zone 3 · Table 3', 4, 'Z3', 11.60,  1.60),
--   ('Z3T4', 'Zone 3 · Table 4', 4, 'Z3', 11.60,  4.80),
--   ('S1', 'Salle · Table 1', 4, 'SALLE', -11.60, -2.60),
--   ('S2', 'Salle · Table 2', 4, 'SALLE',  -8.00, -2.60),
--   ('S3', 'Salle · Table 3', 4, 'SALLE',  -4.40, -2.60),
--   ('S4', 'Salle · Table 4', 4, 'SALLE', -11.60,  2.60),
--   ('S5', 'Salle · Table 5', 4, 'SALLE',  -8.00,  2.60),
--   ('S6', 'Salle · Table 6', 4, 'SALLE',  -4.40,  2.60)
-- on conflict (code) do update set
--   label = excluded.label, seats = excluded.seats, zone = excluded.zone,
--   pos_x = excluded.pos_x, pos_z = excluded.pos_z;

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
