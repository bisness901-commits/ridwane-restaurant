-- Ridwane — index vitesse (21/12/2026, consignes performance).
-- Idempotent, aucun changement de données ni de droits.
create index if not exists orders_order_no_idx on public.orders (order_no);
create index if not exists orders_open_opened_idx on public.orders (opened_at desc) where closed_at is null;
create index if not exists stock_movements_location_moved_idx on public.stock_movements (location, moved_at desc);
create index if not exists order_items_menu_item_idx on public.order_items (menu_item_id);
create index if not exists recipes_ingredient_idx on public.recipes (ingredient_id);
create index if not exists losses_created_idx on public.losses (created_at desc);
create index if not exists order_courier_assigned_idx on public.order_courier (assigned_at desc);
create index if not exists order_courier_courier_idx on public.order_courier (courier_id);
