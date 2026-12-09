-- Replace BizSathi-specific checkout gates with the Management reservation proof.
-- This migration does not change the live authority switch, product stock,
-- orders, order items, payment state, customer data, or legacy identity columns.
-- Apply only after the Management schema/RPC migration has been reviewed and
-- deployed, the website binding is configured, and staging tests pass.

begin;

do $management_checkout$
declare
  v_definition text;
  v_legacy_product_gate text := $legacy_gate$
    IF v_product.bizsathi_product_id IS NOT NULL AND NOT v_bizsathi_checkout_enabled THEN
      RAISE EXCEPTION 'Online checkout for this product is paused until BizSathi stock reservations are activated';
    END IF;
$legacy_gate$;
  v_legacy_config_gate text := $legacy_config$
  IF EXISTS (SELECT 1 FROM public.bizsathi_checkout_reservation_config WHERE id = 1 AND enabled) THEN
    v_bizsathi_checkout_enabled := true;
  END IF;
$legacy_config$;
begin
  if to_regprocedure('public.place_order(text,text,jsonb,jsonb,text,uuid)') is null then
    raise exception 'Expected six-argument place_order RPC was not found; refusing an unsafe checkout patch';
  end if;

  select pg_get_functiondef('public.place_order(text,text,jsonb,jsonb,text,uuid)'::regprocedure)
    into v_definition;

  if position(v_legacy_product_gate in v_definition)=0 then
    raise exception 'Expected BizSathi product checkout guard was not found; refusing an unsafe checkout patch';
  end if;
  v_definition:=replace(v_definition,v_legacy_product_gate,'');

  if position(v_legacy_config_gate in v_definition)>0 then
    v_definition:=replace(v_definition,v_legacy_config_gate,'');
  end if;

  v_definition:=replace(v_definition,
    '  v_bizsathi_checkout_enabled boolean := false;',
    '');
  v_definition:=replace(v_definition,
    'Valid BizSathi reservation proof is required',
    'Valid Auraluxe Management inventory reservation proof is required');
  v_definition:=replace(v_definition,
    'Inventory reservation supplied while BizSathi authority is disabled',
    'Inventory reservation supplied while Management inventory authority is disabled');

  execute v_definition;
end
$management_checkout$;

-- Management commits/cancels stock directly. Stop emitting legacy BizSathi
-- outbox events for newly created order items and order state transitions.
drop trigger if exists order_items_enqueue_bizsathi_event on public.order_items;
drop trigger if exists orders_enqueue_bizsathi_state_event on public.orders;

-- Retain the stock-write guards, but make their ownership/error text accurate.
-- Direct website stock edits remain blocked while the Management authority
-- switch is enabled. The Management adapter never writes public.products stock.
create or replace function public.guard_bizsathi_inventory_authority_stock()
returns trigger
language plpgsql
security definer
set search_path='public'
as $stock_guard$
begin
  if coalesce((select enabled from public.website_inventory_authority where id=1),false)
     and coalesce(auth.role(),'')<>'service_role' then
    raise exception 'Auraluxe Management is the inventory authority. Make stock changes in Management.';
  end if;
  return new;
end
$stock_guard$;

create or replace function public.guard_bizsathi_stock_authority()
returns trigger
language plpgsql
set search_path='public'
as $stock_guard$
begin
  if current_setting('app.stock_sync_origin',true)='bizsathi' then
    raise exception 'The retired BizSathi stock writer is disabled.';
  end if;
  if tg_op='INSERT' and coalesce(new.stock,0)=0 then return new; end if;
  if tg_op='UPDATE' and new.stock is not distinct from old.stock then return new; end if;
  raise exception 'Auraluxe Management is the sole stock authority; edit stock in Management.';
end
$stock_guard$;

comment on table public.website_inventory_authority is
  'Singleton stock-authority switch. When enabled, Auraluxe Management owns stock; storefront checkout requires a server-registered Management reservation proof.';

commit;
