-- ============================================================================
-- RIDWANE RESTAURANT — seed à exécuter EN DERNIER, dans le Supabase DU CLIENT
-- (projet séparé, BYOD — jamais dans la base Café du Goût).
-- Ordre : 13_install_complet.sql → 13_pilier34.sql → 13_pilier56.sql
--         → 13_pilier78.sql → ridwane_install_suite.sql → CE FICHIER.
--
-- ⚠️ AVANT DE LANCER : remplace les deux codes PIN ci-dessous
--    (PIN_ADMIN_A_CHANGER / PIN_SERVEUSE_A_CHANGER) par les codes choisis
--    par Eod / le client. Ne réutilise pas les codes du Café du Goût.
-- Idempotent : relançable sans doublon.
-- ============================================================================

-- 1. Rubrique Formules (seule rubrique avec des plats)
insert into public.categories (slug, label, sort_order) values
  ('formules', 'Formules', 0)
on conflict (slug) do update set label = excluded.label, sort_order = excluded.sort_order;

-- 2. Menu : uniquement les 2 formules vendues par Ridwane
insert into public.menu_items (name, description, category_slug, price, is_available, sort_order)
select 'Menu Basic',
       'Café au choix, crêpe chocolat, jus d''orange ou Zrig, pain chocolat, croissant, pain normal, omelette, miel, petit beurre, petit confiture.',
       'formules', 180, true, 1
where not exists (select 1 from public.menu_items where name = 'Menu Basic');

insert into public.menu_items (name, description, category_slug, price, is_available, sort_order)
select 'Menu Premium',
       'Café au choix, croissant, pain au chocolat, pain raisin, pain normal, jus au choix (orange, avocat, mangue, banane, zrig), omelette au choix, fondant au chocolat, crêpe au choix, datte, miel, petit confiture, petit beurre, yaourt, salade de fruit, oeuf.',
       'formules', 350, true, 2
where not exists (select 1 from public.menu_items where name = 'Menu Premium');

-- Prix toujours alignés sur les affiches si on relance le seed
update public.menu_items set price = 180, category_slug = 'formules', is_available = true where name = 'Menu Basic';
update public.menu_items set price = 350, category_slug = 'formules', is_available = true where name = 'Menu Premium';

-- 3. Tables par défaut : 10 tables + À emporter (modifiables dans l'app).
--    L'installation crée T01–T20 + EMP : on désactive T11–T20 pour démarrer simple.
update public.resto_tables set is_active = false
 where code in ('T11','T12','T13','T14','T15','T16','T17','T18','T19','T20');
update public.resto_tables set is_active = true
 where code in ('T01','T02','T03','T04','T05','T06','T07','T08','T09','T10','EMP');

-- 4. Profils : Admin + Serveuse 1 uniquement.
--    Les comptes génériques créés par l'installation (gérant/serveur/cuisine
--    @dugout.mr) sont désactivés côté staff.
do $$
declare r record; v_id uuid;
begin
  perform set_config('search_path', 'public, extensions, auth, pg_temp', true);
  for r in
    select * from (values
      ('admin@ridwane.mr',     'PIN_ADMIN_A_CHANGER',    'admin',   'Admin'),
      ('serveuse1@ridwane.mr', 'PIN_SERVEUSE_A_CHANGER', 'serveur', 'Serveuse 1')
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
end $$;

update public.staff set is_active = false
 where id in (select id from auth.users where email like '%@dugout.mr');

-- 5. Vérification
select u.email, s.role, s.full_name, s.is_active
  from auth.users u join public.staff s on s.id = u.id
 where u.email like '%@ridwane.mr' order by s.role;
select name, price, category_slug from public.menu_items order by sort_order;
select code, label, is_active from public.resto_tables order by code;
