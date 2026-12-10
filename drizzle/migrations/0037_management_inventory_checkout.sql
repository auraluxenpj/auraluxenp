-- Replace BizSathi-specific checkout gates with the Management reservation proof.
-- This migration does not change the live authority switch, product stock,
-- orders, order items, payment state, customer data, or legacy identity columns.
-- Apply only after the Management schema/RPC migration has been reviewed and
-- deployed, the website binding is configured, and staging tests pass.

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
  v_legacy_variant_block text := $legacy_variant$
    -- Capture a verified BizSathi variant identity at the point of sale.
    -- A mapped product with zero or multiple size/colour matches is rejected;
    -- it must never create an ambiguous stock event.
    v_bizsathi_product_id := v_product.bizsathi_product_id;
    v_bizsathi_variant_id := null;
    v_bizsathi_sku := null;
    IF v_bizsathi_product_id IS NOT NULL THEN
      SELECT count(*) INTO v_mapped_variant_count
        FROM public.product_variants pv
       WHERE pv.product_id = v_product.id
         AND pv.bizsathi_variant_id IS NOT NULL
         AND pv.size IS NOT DISTINCT FROM nullif(coalesce(v_item->>'size', ''), '')
         AND pv.color IS NOT DISTINCT FROM nullif(coalesce(v_item->>'color', ''), '');
      IF v_mapped_variant_count <> 1 THEN
        RAISE EXCEPTION 'Inventory mapping is missing or ambiguous for %; please contact the store', v_product.name;
      END IF;
      SELECT pv.bizsathi_variant_id, pv.sku
        INTO v_bizsathi_variant_id, v_bizsathi_sku
        FROM public.product_variants pv
       WHERE pv.product_id = v_product.id
         AND pv.bizsathi_variant_id IS NOT NULL
         AND pv.size IS NOT DISTINCT FROM nullif(coalesce(v_item->>'size', ''), '')
         AND pv.color IS NOT DISTINCT FROM nullif(coalesce(v_item->>'color', ''), '');
    END IF;
$legacy_variant$;
  v_management_variant_block text := $management_variant$
    -- Capture the exact storefront variant SKU used by the Management
    -- reservation. Legacy BizSathi identity columns remain in the order schema
    -- for historical records but are left NULL on new orders.
    v_source_sku := null;
    SELECT count(*) INTO v_mapped_variant_count
      FROM public.product_variants pv
     WHERE pv.product_id = v_product.id
       AND nullif(btrim(pv.sku),'') IS NOT NULL
       AND pv.size IS NOT DISTINCT FROM nullif(coalesce(v_item->>'size', ''), '')
       AND pv.color IS NOT DISTINCT FROM nullif(coalesce(v_item->>'color', ''), '');
    IF v_mapped_variant_count = 0 THEN
      SELECT count(*) INTO v_mapped_variant_count
        FROM public.product_variants pv
       WHERE pv.product_id = v_product.id
         AND nullif(btrim(pv.sku),'') IS NOT NULL
         AND pv.size IS NULL AND pv.color IS NULL;
    END IF;
    IF v_mapped_variant_count <> 1 THEN
      RAISE EXCEPTION 'Variant SKU is missing or ambiguous for %; please contact the store', v_product.name;
    END IF;
    SELECT pv.sku INTO v_source_sku
      FROM public.product_variants pv
     WHERE pv.product_id = v_product.id
       AND nullif(btrim(pv.sku),'') IS NOT NULL
       AND (
         (pv.size IS NOT DISTINCT FROM nullif(coalesce(v_item->>'size', ''), '')
          AND pv.color IS NOT DISTINCT FROM nullif(coalesce(v_item->>'color', ''), ''))
         OR (pv.size IS NULL AND pv.color IS NULL)
       )
     ORDER BY CASE WHEN pv.size IS NOT DISTINCT FROM nullif(coalesce(v_item->>'size', ''), '')
                       AND pv.color IS NOT DISTINCT FROM nullif(coalesce(v_item->>'color', ''), '')
                   THEN 0 ELSE 1 END
     LIMIT 1;
$management_variant$;
  v_legacy_identity_assignments text := $legacy_identity$
    v_bizsathi_product_id := v_product.bizsathi_product_id;
    v_bizsathi_variant_id := null;
    v_bizsathi_sku := null;
$legacy_identity$;
  v_legacy_variant_block_pooled text := $legacy_pooled$
    IF v_bizsathi_product_id IS NOT NULL THEN
      SELECT count(*) INTO v_mapped_variant_count
        FROM public.product_variants pv
       WHERE pv.product_id = v_product.id
         AND pv.bizsathi_variant_id IS NOT NULL
         AND pv.size IS NOT DISTINCT FROM nullif(coalesce(v_item->>'size', ''), '')
         AND pv.color IS NOT DISTINCT FROM nullif(coalesce(v_item->>'color', ''), '');
      IF v_mapped_variant_count = 0 THEN
        SELECT count(*) INTO v_mapped_variant_count
          FROM public.product_variants pv
         WHERE pv.product_id = v_product.id
           AND pv.bizsathi_variant_id IS NOT NULL
           AND pv.size IS NULL AND pv.color IS NULL;
      END IF;
      IF v_mapped_variant_count <> 1 THEN
        RAISE EXCEPTION 'Inventory mapping is missing or ambiguous for %; please contact the store', v_product.name;
      END IF;
      SELECT pv.bizsathi_variant_id, pv.sku
        INTO v_bizsathi_variant_id, v_bizsathi_sku
        FROM public.product_variants pv
       WHERE pv.product_id = v_product.id
         AND pv.bizsathi_variant_id IS NOT NULL
         AND (
           (pv.size IS NOT DISTINCT FROM nullif(coalesce(v_item->>'size', ''), '')
            AND pv.color IS NOT DISTINCT FROM nullif(coalesce(v_item->>'color', ''), ''))
           OR (pv.size IS NULL AND pv.color IS NULL)
         )
       ORDER BY CASE WHEN pv.size IS NOT DISTINCT FROM nullif(coalesce(v_item->>'size', ''), '')
                       AND pv.color IS NOT DISTINCT FROM nullif(coalesce(v_item->>'color', ''), '')
                     THEN 0 ELSE 1 END
       LIMIT 1;
    END IF;
$legacy_pooled$;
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

  -- Replace the complete legacy variant identity block in one operation.
  -- Do not strip its assignment prefix first: doing so prevents the exact
  -- legacy-block safety check below from matching the checkout function.

  if position(v_legacy_variant_block in v_definition)>0 then
    v_definition:=replace(v_definition,v_legacy_variant_block,v_management_variant_block);
  elsif position(v_legacy_variant_block_pooled in v_definition)>0 then
    -- Earlier repository migrations install a pooled-size fallback. Preserve
    -- the same exact-match-first / single-generic-fallback semantics in the
    -- Management SKU lookup. Never patch a function with an unknown body.
    v_definition:=replace(v_definition,v_legacy_variant_block_pooled,v_management_variant_block);
  else
    raise exception 'Expected one of the verified legacy variant identity blocks was not found; refusing an unsafe checkout patch';
  end if;

  -- The pooled-size patch from migration 0027 replaces only the IF block;
  -- its three legacy identity assignments remain immediately before that block.
  -- Remove them only after the complete supported block has been matched/replaced.
  v_definition:=replace(v_definition,v_legacy_identity_assignments,'');

  -- pg_get_functiondef may emit tabs or spaces in declaration indentation.
  -- Remove the three obsolete declarations by anchored line pattern, then add
  -- the Management SKU variable beside the retained mapping-count declaration.
  v_definition:=regexp_replace(v_definition,
    E'(?m)^[ \\t]*v_bizsathi_product_id uuid;[ \\t]*\\n','', 'g');
  v_definition:=regexp_replace(v_definition,
    E'(?m)^[ \\t]*v_bizsathi_variant_id uuid;[ \\t]*\\n','', 'g');
  v_definition:=regexp_replace(v_definition,
    E'(?m)^[ \\t]*v_bizsathi_sku text;[ \\t]*\\n','', 'g');
  if position('v_mapped_variant_count integer;' in v_definition)=0 then
    raise exception 'Expected checkout mapping-count declaration was not found; refusing an unsafe checkout patch';
  end if;
  if position('v_source_sku text;' in v_definition)=0 then
    v_definition:=replace(v_definition,'v_mapped_variant_count integer;',
      'v_source_sku text;' || chr(10) || '  v_mapped_variant_count integer;');
  end if;
  -- Normalize any remaining legacy identity references individually.
  -- The combined tuple replacement above handles the expected baseline; these
  -- guarded replacements also cover formatting variants in older function
  -- definitions without retaining undeclared legacy PL/pgSQL variables.
  v_definition:=replace(v_definition,'v_bizsathi_product_id','NULL');
  v_definition:=replace(v_definition,'v_bizsathi_variant_id','NULL');
  v_definition:=replace(v_definition,'v_bizsathi_sku','v_source_sku');

  if position('v_bizsathi_product_id' in v_definition)>0
     or position('v_bizsathi_variant_id' in v_definition)>0
     or position('v_bizsathi_sku' in v_definition)>0 then
    raise exception 'Legacy BizSathi checkout variable reference remains; refusing an unsafe checkout patch';
  end if;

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
drop trigger if exists auraluxe_bizsathi_publication_outbox on public.products;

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
  if current_setting('app.stock_sync_origin',true)='management' then
    return new;
  end if;
  if tg_op='INSERT' and coalesce(new.stock,0)=0 then return new; end if;
  if tg_op='UPDATE' and new.stock is not distinct from old.stock then return new; end if;
  raise exception 'Auraluxe Management is the sole stock authority; edit stock in Management.';
end
$stock_guard$;

comment on table public.website_inventory_authority is
  'Singleton stock-authority switch. When enabled, Auraluxe Management owns stock; storefront checkout requires a server-registered Management reservation proof.';

-- Scheduled reconciliation: once a Management reservation expires, cancel only
-- its matching still-pending storefront order. Do not touch paid/confirmed orders
-- or POS sales. Unmatched/ambiguous operations remain available for manual review.
create or replace function public.reconcile_expired_management_checkout_orders(
  p_limit integer default 500
) returns jsonb
language plpgsql
security definer
set search_path='public','auraluxe_mgmt'
as $reconcile$
declare
  v_processed integer:=0;
  v_cancelled integer:=0;
begin
  if coalesce(auth.role(),'')<>'service_role' then
    raise exception 'Service role required' using errcode='42501';
  end if;
  if p_limit is null or p_limit not between 1 and 2000 then
    raise exception 'Invalid reconciliation batch size' using errcode='22023';
  end if;

  with due as materialized (
    select r.business_id,r.id,r.external_reference
      from auraluxe_mgmt.website_inventory_reservations r
     where r.status='expired'
       and r.expiry_reconciled_at is null
       and exists (
         select 1 from public.orders o
          where o.inventory_operation_id=r.id
            and o.checkout_key=r.external_reference
       )
     order by r.finalized_at nulls first,r.id
     limit p_limit
     for update of r skip locked
  ),
  cancelled as (
    update public.orders o
       set status='cancelled'
      from due d
     where o.inventory_operation_id=d.id
       and o.checkout_key=d.external_reference
       and o.status='pending'
    returning o.id
  ),
  marked as (
    update auraluxe_mgmt.website_inventory_reservations r
       set expiry_reconciled_at=now()
      from due d
     where r.business_id=d.business_id and r.id=d.id
    returning r.id
  )
  select (select count(*) from marked)::integer,
         (select count(*) from cancelled)::integer
    into v_processed,v_cancelled;

  return jsonb_build_object('processed',v_processed,'cancelledPendingOrders',v_cancelled);
end;
$reconcile$;

revoke all on function public.reconcile_expired_management_checkout_orders(integer)
  from public,anon,authenticated;
grant execute on function public.reconcile_expired_management_checkout_orders(integer)
  to service_role;

