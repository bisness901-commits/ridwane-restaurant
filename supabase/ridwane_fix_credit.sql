-- Ridwane : crédit retiré (Eod, 19/12). sync_order_credit référençait
-- credit_customer_id / credit_transactions supprimés : staff_place_order
-- échouait, les commandes POS restaient en file hors-ligne, invisibles
-- dans Liste paiement. Fonction neutralisée (20/12).
create or replace function public.sync_order_credit(p_order uuid)
returns void language plpgsql security definer set search_path to 'public','pg_temp'
as $function$ begin return; end $function$;
