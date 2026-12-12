-- STAGING-ONLY proposal: BizSathi stock-event projection contract.
-- Deliberately stored outside drizzle/migrations so it cannot be auto-applied.
-- Apply manually ONLY to isolated Auraluxe staging after code review and approval.
--
-- Safety properties:
--   * Both sync switches are created/defaulted to FALSE.
--   * Baseline registration verifies existing variant stock; it NEVER writes stock.
--   * Event application is service_role-only, idempotent and version ordered.
--   * No checkout, catalogue-import, size/variant or order function is replaced.
--   * No existing stock, order, reservation or publication data is rewritten.
--
-- This is a staging-compatible contract for the current staging schema:
-- products.bizsathi_product_id, product_variants.bizsathi_variant_id,
-- product_variants.id as the Auraluxe variant ID, and product_variants.sku.

BEGIN;

DO $preflight$
BEGIN
  IF to_regprocedure('public.website_inventory_authority_enabled()') IS NULL THEN
    RAISE EXCEPTION 'Missing website_inventory_authority_enabled(); stop without applying';
  END IF;
  IF to_regprocedure('public.has_role(uuid,public.app_role)') IS NULL THEN
    RAISE EXCEPTION 'Missing has_role(uuid, app_role); stop without applying';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='products'
      AND column_name IN ('bizsathi_product_id','stock')
    GROUP BY table_name HAVING count(*)=2
  ) THEN RAISE EXCEPTION 'Staging products mapping/stock columns do not match'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='product_variants'
      AND column_name IN ('bizsathi_variant_id','product_id','sku','stock')
    GROUP BY table_name HAVING count(*)=4
  ) THEN RAISE EXCEPTION 'Staging product_variants mapping/stock columns do not match'; END IF;
  IF to_regprocedure('public.place_order(text,text,jsonb,jsonb,text,uuid)') IS NULL THEN
    RAISE EXCEPTION 'Unexpected staging place_order signature; do not adapt checkout in this migration';
  END IF;
END
$preflight$;

CREATE TABLE public.bizsathi_sync_control (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id=1),
  catalogue_enabled boolean NOT NULL DEFAULT false,
  stock_enabled boolean NOT NULL DEFAULT false,
  source_business_id uuid,
  source_branch_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.bizsathi_sync_control(id,catalogue_enabled,stock_enabled)
VALUES (1,false,false)
ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.bizsathi_sync_control ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bizsathi_sync_control FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.bizsathi_sync_control TO service_role;

CREATE TABLE public.bizsathi_stock_baselines (
  bizsathi_variant_id uuid PRIMARY KEY,
  bizsathi_product_id uuid NOT NULL,
  auraluxe_product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  auraluxe_variant_id uuid NOT NULL UNIQUE REFERENCES public.product_variants(id) ON DELETE RESTRICT,
  sku text NOT NULL UNIQUE CHECK (length(btrim(sku)) BETWEEN 1 AND 80),
  baseline_quantity integer NOT NULL CHECK (baseline_quantity >= 0),
  bizsathi_ledger_quantity integer NOT NULL CHECK (
    bizsathi_ledger_quantity >= 0 AND bizsathi_ledger_quantity = baseline_quantity
  ),
  last_version bigint NOT NULL DEFAULT 0 CHECK (last_version >= 0),
  verification_reference text NOT NULL CHECK (length(btrim(verification_reference)) BETWEEN 1 AND 200),
  verified_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  verified_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.bizsathi_stock_baselines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bizsathi_stock_baselines FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.bizsathi_stock_baselines TO service_role;

CREATE TABLE public.bizsathi_stock_events (
  event_id uuid PRIMARY KEY,
  source_business_id uuid NOT NULL,
  source_branch_id uuid NOT NULL,
  source_table text NOT NULL CHECK (source_table IN (
    'stock_movements','commerce_stock_movements',
    'website_inventory_movements','website_inventory_return_movements'
  )),
  source_id uuid NOT NULL,
  bizsathi_product_id uuid NOT NULL,
  bizsathi_variant_id uuid NOT NULL,
  auraluxe_product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  auraluxe_variant_id uuid NOT NULL REFERENCES public.product_variants(id) ON DELETE RESTRICT,
  sku text NOT NULL CHECK (length(btrim(sku)) BETWEEN 1 AND 80),
  sku_version bigint NOT NULL CHECK (sku_version >= 1),
  delta integer NOT NULL CHECK (delta <> 0),
  occurred_at timestamptz NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_table, source_id),
  UNIQUE (bizsathi_variant_id, sku_version)
);
ALTER TABLE public.bizsathi_stock_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bizsathi_stock_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.bizsathi_stock_events TO service_role;

CREATE OR REPLACE FUNCTION public.block_bizsathi_stock_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'BizSathi stock events are immutable';
END;
$$;
REVOKE ALL ON FUNCTION public.block_bizsathi_stock_event_mutation() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER bizsathi_stock_events_immutable
BEFORE UPDATE OR DELETE ON public.bizsathi_stock_events
FOR EACH ROW EXECUTE FUNCTION public.block_bizsathi_stock_event_mutation();

-- Admin records a verified count only when it already matches both the
-- BizSathi ledger and Auraluxe's mapped product/variant projection. This
-- function intentionally performs no UPDATE on products or product_variants.
-- _last_version must be the BizSathi auraluxe_stock_sync_versions.last_version
-- captured at the count cutover. Before registering, reconcile/drain all older
-- outbox events for this SKU; never baseline across an undelivered prior event.
CREATE OR REPLACE FUNCTION public.register_bizsathi_stock_baseline(
  _bizsathi_product_id uuid,
  _bizsathi_variant_id uuid,
  _auraluxe_product_id uuid,
  _auraluxe_variant_id uuid,
  _sku text,
  _quantity integer,
  _bizsathi_ledger_quantity integer,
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
    RAISE EXCEPTION 'Approved BizSathi business and branch identity must be configured before baseline registration';
  END IF;
  IF _quantity IS NULL OR _quantity < 0
     OR _bizsathi_ledger_quantity IS DISTINCT FROM _quantity
     OR _last_version IS NULL OR _last_version < 0
     OR coalesce(length(btrim(_verification_reference)),0) NOT BETWEEN 1 AND 200
     OR coalesce(length(normalized_sku),0) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Matching verified count, BizSathi ledger quantity and count reference are required';
  END IF;
  IF coalesce((SELECT stock_enabled FROM public.bizsathi_sync_control WHERE id=1),false) THEN
    RAISE EXCEPTION 'Disable stock event delivery before registering a baseline';
  END IF;

  SELECT * INTO v
    FROM public.product_variants
   WHERE id=_auraluxe_variant_id
     AND product_id=_auraluxe_product_id
     AND bizsathi_variant_id=_bizsathi_variant_id
     AND lower(btrim(sku))=normalized_sku
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Approved SKU and BizSathi variant mapping is required'; END IF;
  IF v.stock IS DISTINCT FROM _quantity THEN
    RAISE EXCEPTION 'Auraluxe variant stock does not match the verified count; reconcile before baseline registration';
  END IF;

  SELECT * INTO p FROM public.products
   WHERE id=_auraluxe_product_id
     AND bizsathi_product_id=_bizsathi_product_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Approved Auraluxe/BizSathi product mapping is required'; END IF;
  IF p.stock IS DISTINCT FROM _quantity THEN
    RAISE EXCEPTION 'Auraluxe product stock does not match the verified SKU count; reconcile before baseline registration';
  END IF;

  SELECT * INTO existing FROM public.bizsathi_stock_baselines
   WHERE bizsathi_variant_id=_bizsathi_variant_id FOR UPDATE;
  IF FOUND THEN
    IF existing.bizsathi_product_id=_bizsathi_product_id
       AND existing.auraluxe_product_id=_auraluxe_product_id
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
    bizsathi_product_id,bizsathi_variant_id,auraluxe_product_id,auraluxe_variant_id,
    sku,baseline_quantity,bizsathi_ledger_quantity,last_version,verification_reference,verified_by
  ) VALUES (
    _bizsathi_product_id,_bizsathi_variant_id,_auraluxe_product_id,_auraluxe_variant_id,
    normalized_sku,_quantity,_bizsathi_ledger_quantity,_last_version,btrim(_verification_reference),auth.uid()
  );
  RETURN jsonb_build_object('ok',true,'duplicate',false,'baselineQuantity',_quantity);
END;
$$;
REVOKE ALL ON FUNCTION public.register_bizsathi_stock_baseline(uuid,uuid,uuid,uuid,text,integer,integer,bigint,text)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_bizsathi_stock_baseline(uuid,uuid,uuid,uuid,text,integer,integer,bigint,text)
TO authenticated;

CREATE OR REPLACE FUNCTION public.apply_bizsathi_stock_event(
  _event_id uuid,
  _source_table text,
  _source_id uuid,
  _business_id uuid,
  _branch_id uuid,
  _bizsathi_product_id uuid,
  _bizsathi_variant_id uuid,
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
     OR control_row.source_business_id IS NULL
     OR control_row.source_branch_id IS NULL
     OR control_row.source_business_id IS DISTINCT FROM _business_id
     OR control_row.source_branch_id IS DISTINCT FROM _branch_id
     OR NOT public.website_inventory_authority_enabled() THEN
    RAISE EXCEPTION 'Transactional BizSathi stock event sync or approved source branch is not enabled';
  END IF;
  IF _event_id IS NULL OR _source_id IS NULL OR _business_id IS NULL OR _branch_id IS NULL OR _source_table IS NULL
     OR _source_table NOT IN (
       'stock_movements','commerce_stock_movements',
       'website_inventory_movements','website_inventory_return_movements'
     )
     OR _sku_version IS NULL OR _sku_version < 1
     OR _delta IS NULL OR _delta=0 OR _occurred_at IS NULL
     OR coalesce(length(normalized_sku),0) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid BizSathi stock event';
  END IF;

  SELECT * INTO prior FROM public.bizsathi_stock_events
   WHERE event_id=_event_id OR (source_table=_source_table AND source_id=_source_id)
   FOR UPDATE;
  IF FOUND THEN
    IF prior.event_id=_event_id AND prior.source_table=_source_table AND prior.source_id=_source_id
       AND prior.source_business_id=_business_id
       AND prior.source_branch_id=_branch_id
       AND prior.bizsathi_product_id=_bizsathi_product_id
       AND prior.bizsathi_variant_id=_bizsathi_variant_id
       AND prior.auraluxe_product_id=_auraluxe_product_id
       AND prior.auraluxe_variant_id=_auraluxe_variant_id
       AND prior.sku=normalized_sku AND prior.sku_version=_sku_version
       AND prior.delta=_delta AND prior.occurred_at=_occurred_at THEN
      RETURN jsonb_build_object('ok',true,'duplicate',true,'sku',prior.sku,'delta',prior.delta);
    END IF;
    RAISE EXCEPTION 'Stock event identifier was reused with different content';
  END IF;

  SELECT * INTO baseline FROM public.bizsathi_stock_baselines
   WHERE bizsathi_variant_id=_bizsathi_variant_id
     AND bizsathi_product_id=_bizsathi_product_id
     AND auraluxe_product_id=_auraluxe_product_id
     AND auraluxe_variant_id=_auraluxe_variant_id
     AND sku=normalized_sku
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Verified physical stock baseline and approved mapping are required'; END IF;
  IF _sku_version <> baseline.last_version+1 THEN
    RAISE EXCEPTION 'Out-of-order stock event: expected version %, received %',baseline.last_version+1,_sku_version;
  END IF;

  SELECT * INTO v FROM public.product_variants
   WHERE id=_auraluxe_variant_id AND product_id=_auraluxe_product_id
     AND bizsathi_variant_id=_bizsathi_variant_id
     AND lower(btrim(sku))=normalized_sku
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Mapped Auraluxe variant no longer exists'; END IF;
  SELECT * INTO p FROM public.products
   WHERE id=_auraluxe_product_id AND bizsathi_product_id=_bizsathi_product_id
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
    bizsathi_product_id,bizsathi_variant_id,auraluxe_product_id,auraluxe_variant_id,
    sku,sku_version,delta,occurred_at
  ) VALUES (
    _event_id,_business_id,_branch_id,_source_table,_source_id,
    _bizsathi_product_id,_bizsathi_variant_id,
    _auraluxe_product_id,_auraluxe_variant_id,normalized_sku,_sku_version,_delta,_occurred_at
  );
  UPDATE public.bizsathi_stock_baselines
     SET last_version=_sku_version,updated_at=now()
   WHERE bizsathi_variant_id=_bizsathi_variant_id;
  RETURN jsonb_build_object(
    'ok',true,'duplicate',false,'sku',normalized_sku,'delta',_delta,'version',_sku_version
  );
END;
$$;
REVOKE ALL ON FUNCTION public.apply_bizsathi_stock_event(uuid,text,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,integer,timestamptz)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_bizsathi_stock_event(uuid,text,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,integer,timestamptz)
TO service_role;

COMMENT ON TABLE public.bizsathi_stock_baselines IS
  'Admin-verified SKU-level baseline. Registration verifies existing variant stock and never changes inventory.';
COMMENT ON TABLE public.bizsathi_stock_events IS
  'Immutable, idempotent BizSathi stock movement events applied to Auraluxe SKU-level stock.';
COMMENT ON TABLE public.bizsathi_sync_control IS
  'Fail-closed sync switches. Catalogue and stock sync remain disabled until separately approved.';

COMMIT;
