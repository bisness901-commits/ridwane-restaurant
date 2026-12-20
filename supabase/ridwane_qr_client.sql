-- QR client unique Ridwane (Eod, 19/12/2026) : menu public seul,
-- aucun accès POS/serveuse/admin. Autorise l'envoi de commande client.
grant execute on function public.client_place_order_secure(text,text,jsonb,text,uuid) to anon, authenticated;
grant execute on function public.client_open_order_by_table(text) to anon, authenticated;
grant execute on function public.client_open_order(uuid) to anon, authenticated;
