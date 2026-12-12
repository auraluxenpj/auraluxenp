-- Additive staging patch for the Management identity contract.
-- The first receiver migration used legacy BizSathi product/variant IDs. The
-- Management catalogue has distinct product IDs and no separate variant entity
-- (one Management product maps to one Website variant). This patch changes the
-- source identity to management_product_id. Do not apply to production.
--
-- This patch refuses to proceed if a baseline or event has already been
-- registered; the current staging audit showed both tables empty.

BEGIN;

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.bizsathi_stock_baselines)
     OR EXISTS (SELECT 1 FROM public.bizsathi_stock_events) THEN
    RAISE EXCEPTION 'Baseline/event tables are not empty; perform a reviewed data migration instead';
  END IF;
END
$guard$;

ALTER TABLE public.bizsathi_stock_baselines
  DROP CONSTRAINT bizsathi_stock_baselines_pkey,
  DROP COLUMN bizsathi_product_id,
  DROP COLUMN bizsathi_variant_id,
  ADD COLUMN management_product_id uuid NOT NULL,
  ADD CONSTRAINT bizsathi_stock_baselines_pkey PRIMARY KEY (management_product_id);

ALTER TABLE public.bizsathi_stock_baselines
  RENAME COLUMN bizsathi_ledger_quantity TO management_ledger_quantity;

ALTER TABLE public.bizsathi_stock_events
  DROP CONSTRAINT bizsathi_stock_events_bizsathi_variant_id_sku_version_key,
  DROP COLUMN bizsathi_product_id,
  DROP COLUMN bizsathi_variant_id,
  ADD COLUMN management_product_id uuid NOT NULL,
  ADD CONSTRAINT bizsathi_stock_events_management_product_id_sku_version_key
    UNIQUE (management_product_id, sku_version);

DROP FUNCTION public.register_bizsathi_stock_baseline(uuid,uuid,uuid,uuid,text,integer,integer,bigint,text);
CREATE OR REPLACE FUNCTION public.register_bizsathi_stock_baseline(
  _management_product_id uuid,
  _auraluxe_product_id uuid,
  _auraluxe_variant_id uuid,
  _sku text,
  _quantity integer,
  _management_ledger_quantity integer,
  _last_version bigint,
  _verification_reference text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog, public
AS $$
DECLARE
  p public.products;
  v public.product_variants;
  existing public.bizsathi_stock_baselines;
  normalized_sku text := lower(btrim(_sku));
BEGIN
  IF auth.uid() IS NULL OR NOT public.has_role(auth.uid(),'admin'::public.app_role) THEN
    RAISE EXCEPTION 'Auraluxe administrator access required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.bizsathi_sync_control
     WHERE id=1 AND source_business_id IS NOT NULL AND source_branch_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Approved Management business and branch identity must be configured before baseline registration';
  END IF;
  IF _management_product_id IS NULL OR _quantity IS NULL OR _quantity < 0
     OR _management_ledger_quantity IS DISTINCT FROM _quantity
     OR _last_version IS NULL OR _last_version < 0
     OR coalesce(length(btrim(_verification_reference)),0) NOT BETWEEN 1 AND 200
     OR coalesce(length(normalized_sku),0) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Matching verified count, Management ledger quantity and count reference are required';
  END IF;
  IF coalesce((SELECT stock_enabled FROM public.bizsathi_sync_control WHERE id=1),false) THEN
    RAISE EXCEPTION 'Disable stock event delivery before registering a baseline';
  END IF;

  SELECT * INTO v
    FROM public.product_variants
   WHERE id=_auraluxe_variant_id
     AND product_id=_auraluxe_product_id
     AND lower(btrim(sku))=normalized_sku
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Approved Website variant and SKU mapping is required'; END IF;
  IF v.stock IS DISTINCT FROM _quantity THEN
    RAISE EXCEPTION 'Auraluxe variant stock does not match the verified count; reconcile before baseline registration';
  END IF;

  SELECT * INTO p FROM public.products
   WHERE id=_auraluxe_product_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Approved Auraluxe product mapping is required'; END IF;
  IF p.stock IS DISTINCT FROM _quantity THEN
    RAISE EXCEPTION 'Auraluxe product stock does not match the verified SKU count; reconcile before baseline registration';
  END IF;

  SELECT * INTO existing FROM public.bizsathi_stock_baselines
   WHERE management_product_id=_management_product_id FOR UPDATE;
  IF FOUND THEN
    IF existing.auraluxe_product_id=_auraluxe_product_id
       AND existing.auraluxe_variant_id=_auraluxe_variant_id
       AND existing.sku=normalized_sku
       AND existing.baseline_quantity=_quantity
       AND existing.last_version=_last_version
       AND existing.verification_reference=btrim(_verification_reference) THEN
      RETURN jsonb_build_object('ok',true,'duplicate',true,'baselineQuantity',existing.baseline_quantity);
    END IF;
    RAISE EXCEPTION 'A baseline already exists; a separately reviewed recount workflow is required';
  END IF;

  INSERT INTO public.bizsathi_stock_baselines(
    management_product_id,auraluxe_product_id,auraluxe_variant_id,
    sku,baseline_quantity,management_ledger_quantity,last_version,verification_reference,verified_by
  ) VALUES (
    _management_product_id,_auraluxe_product_id,_auraluxe_variant_id,
    normalized_sku,_quantity,_management_ledger_quantity,_last_version,
    btrim(_verification_reference),auth.uid()
  );
  RETURN jsonb_build_object('ok',true,'duplicate',false,'baselineQuantity',_quantity);
END;
$$;
REVOKE ALL ON FUNCTION public.register_bizsathi_stock_baseline(uuid,uuid,uuid,text,integer,integer,bigint,text)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_bizsathi_stock_baseline(uuid,uuid,uuid,text,integer,integer,bigint,text)
TO authenticated;

DROP FUNCTION public.apply_bizsathi_stock_event(uuid,text,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,integer,timestamptz);
CREATE OR REPLACE FUNCTION public.apply_bizsathi_stock_event(
  _event_id uuid,
  _source_table text,
  _source_id uuid,
  _business_id uuid,
  _branch_id uuid,
  _management_product_id uuid,
  _auraluxe_product_id uuid,
  _auraluxe_variant_id uuid,
  _sku text,
  _sku_version bigint,
  _delta integer,
  _occurred_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog, public
AS $$
DECLARE
  baseline public.bizsathi_stock_baselines;
  prior public.bizsathi_stock_events;
  control_row public.bizsathi_sync_control;
  p public.products;
  v public.product_variants;
  normalized_sku text := lower(btrim(_sku));
BEGIN
  IF coalesce(auth.role(),'') <> 'service_role' THEN
    RAISE EXCEPTION 'Service authorization required';
  END IF;
  SELECT * INTO control_row FROM public.bizsathi_sync_control WHERE id=1 FOR UPDATE;
  IF NOT coalesce(control_row.stock_enabled,false)
     OR control_row.source_business_id IS DISTINCT FROM _business_id
     OR control_row.source_branch_id IS DISTINCT FROM _branch_id
     OR NOT public.website_inventory_authority_enabled() THEN
    RAISE EXCEPTION 'Transactional Management stock event sync or approved source branch is not enabled';
  END IF;
  IF _event_id IS NULL OR _source_id IS NULL OR _business_id IS NULL OR _branch_id IS NULL
     OR _management_product_id IS NULL
     OR _source_table IS NULL OR _source_table NOT IN (
       'stock_movements','commerce_stock_movements',
       'website_inventory_movements','website_inventory_return_movements'
     )
     OR _sku_version IS NULL OR _sku_version < 1
     OR _delta IS NULL OR _delta=0 OR _occurred_at IS NULL
     OR coalesce(length(normalized_sku),0) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid Management stock event';
  END IF;

  SELECT * INTO prior FROM public.bizsathi_stock_events
   WHERE event_id=_event_id OR (source_table=_source_table AND source_id=_source_id)
   FOR UPDATE;
  IF FOUND THEN
    IF prior.event_id=_event_id AND prior.source_table=_source_table AND prior.source_id=_source_id
       AND prior.source_business_id=_business_id
       AND prior.source_branch_id=_branch_id
       AND prior.management_product_id=_management_product_id
       AND prior.auraluxe_product_id=_auraluxe_product_id
       AND prior.auraluxe_variant_id=_auraluxe_variant_id
       AND prior.sku=normalized_sku AND prior.sku_version=_sku_version
       AND prior.delta=_delta AND prior.occurred_at=_occurred_at THEN
      RETURN jsonb_build_object('ok',true,'duplicate',true,'sku',prior.sku,'delta',prior.delta);
    END IF;
    RAISE EXCEPTION 'Stock event identifier was reused with different content';
  END IF;

  SELECT * INTO baseline FROM public.bizsathi_stock_baselines
   WHERE management_product_id=_management_product_id
     AND auraluxe_product_id=_auraluxe_product_id
     AND auraluxe_variant_id=_auraluxe_variant_id
     AND sku=normalized_sku
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Verified physical stock baseline and approved Management mapping are required'; END IF;
  IF _sku_version <> baseline.last_version+1 THEN
    RAISE EXCEPTION 'Out-of-order stock event: expected version %, received %',baseline.last_version+1,_sku_version;
  END IF;

  SELECT * INTO v FROM public.product_variants
   WHERE id=_auraluxe_variant_id AND product_id=_auraluxe_product_id
     AND lower(btrim(sku))=normalized_sku
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Mapped Auraluxe variant no longer exists'; END IF;
  SELECT * INTO p FROM public.products
   WHERE id=_auraluxe_product_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Mapped Auraluxe product no longer exists'; END IF;
  IF p.stock::bigint+_delta < 0 OR p.stock::bigint+_delta > 2147483647
     OR v.stock::bigint+_delta < 0 OR v.stock::bigint+_delta > 2147483647 THEN
    RAISE EXCEPTION 'Stock event would make Auraluxe stock invalid';
  END IF;

  PERFORM set_config('app.stock_sync_origin','bizsathi',true);
  UPDATE public.products SET stock=stock+_delta,updated_at=now() WHERE id=_auraluxe_product_id;
  UPDATE public.product_variants SET stock=stock+_delta WHERE id=_auraluxe_variant_id;
  INSERT INTO public.bizsathi_stock_events(
    event_id,source_business_id,source_branch_id,source_table,source_id,
    management_product_id,auraluxe_product_id,auraluxe_variant_id,
    sku,sku_version,delta,occurred_at
  ) VALUES (
    _event_id,_business_id,_branch_id,_source_table,_source_id,
    _management_product_id,_auraluxe_product_id,_auraluxe_variant_id,
    normalized_sku,_sku_version,_delta,_occurred_at
  );
  UPDATE public.bizsathi_stock_baselines
     SET last_version=_sku_version,updated_at=now()
   WHERE management_product_id=_management_product_id;
  RETURN jsonb_build_object(
    'ok',true,'duplicate',false,'sku',normalized_sku,'delta',_delta,'version',_sku_version
  );
END;
$$;
REVOKE ALL ON FUNCTION public.apply_bizsathi_stock_event(uuid,text,uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,integer,timestamptz)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_bizsathi_stock_event(uuid,text,uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,integer,timestamptz)
TO service_role;

COMMENT ON TABLE public.bizsathi_stock_baselines IS
  'Admin-verified Management product to Website SKU baseline. Registration verifies existing stock and never changes inventory.';
COMMENT ON TABLE public.bizsathi_stock_events IS
  'Immutable, idempotent Management stock movement events applied to Auraluxe SKU-level stock.';

COMMIT;
