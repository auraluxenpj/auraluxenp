-- STAGING-ONLY: controlled Management-verified Website stock baseline reconciliation.
-- Additive to the Management identity contract patch. Do not apply to production.
-- This is NOT a sync enablement migration. Stock event delivery must remain disabled.
--
-- The caller is BizSathi's authenticated server function. It verifies the active
-- Management user has inventory.adjust_stock permission and reads the live
-- Management ledger before sending this request with the shared server secret.
-- The receiver compares both Website stock values against caller-supplied
-- expected values, then atomically corrects both and records a version-0 baseline.

BEGIN;

ALTER TABLE public.bizsathi_stock_baselines
  ALTER COLUMN verified_by DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS verified_by_management_user_id uuid;

CREATE OR REPLACE FUNCTION public.reconcile_bizsathi_stock_baseline(
  _business_id uuid,
  _branch_id uuid,
  _management_product_id uuid,
  _auraluxe_product_id uuid,
  _auraluxe_variant_id uuid,
  _sku text,
  _quantity integer,
  _management_ledger_quantity integer,
  _expected_product_quantity integer,
  _expected_variant_quantity integer,
  _verification_reference text,
  _management_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog, public
AS $$
DECLARE
  control_row public.bizsathi_sync_control;
  p public.products;
  v public.product_variants;
  existing public.bizsathi_stock_baselines;
  normalized_sku text := lower(btrim(_sku));
BEGIN
  IF coalesce(auth.role(),'') <> 'service_role' THEN
    RAISE EXCEPTION 'Service authorization required';
  END IF;

  SELECT * INTO control_row FROM public.bizsathi_sync_control WHERE id=1 FOR UPDATE;
  IF NOT FOUND
     OR control_row.source_business_id IS DISTINCT FROM _business_id
     OR control_row.source_branch_id IS DISTINCT FROM _branch_id THEN
    RAISE EXCEPTION 'The exact approved Management staging business and branch are not configured';
  END IF;
  IF coalesce(control_row.stock_enabled,true) THEN
    RAISE EXCEPTION 'Stock event delivery must remain disabled during baseline reconciliation';
  END IF;
  IF NOT public.website_inventory_authority_enabled() THEN
    RAISE EXCEPTION 'Management inventory authority must remain enabled';
  END IF;
  IF _business_id IS DISTINCT FROM 'c0f0ed15-97e4-4859-ac8f-a2d4e81f5b01'::uuid
     OR _branch_id IS DISTINCT FROM 'e54cc561-313a-44d9-8777-7ef6cd183021'::uuid THEN
    RAISE EXCEPTION 'Unapproved staging source identity';
  END IF;
  IF _management_product_id IS NULL OR _management_actor_id IS NULL
     OR _quantity IS NULL OR _quantity < 0
     OR _management_ledger_quantity IS DISTINCT FROM _quantity
     OR _expected_product_quantity IS NULL OR _expected_product_quantity < 0
     OR _expected_variant_quantity IS NULL OR _expected_variant_quantity < 0
     OR coalesce(length(normalized_sku),0) NOT BETWEEN 1 AND 80
     OR coalesce(length(btrim(_verification_reference)),0) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Verified physical quantity, matching Management ledger and count reference are required';
  END IF;

  SELECT * INTO v FROM public.product_variants
   WHERE id=_auraluxe_variant_id
     AND product_id=_auraluxe_product_id
     AND lower(btrim(sku))=normalized_sku
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Exact Website variant and SKU mapping is required'; END IF;

  SELECT * INTO p FROM public.products
   WHERE id=_auraluxe_product_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Exact Website product mapping is required'; END IF;

  IF p.stock IS DISTINCT FROM _expected_product_quantity
     OR v.stock IS DISTINCT FROM _expected_variant_quantity THEN
    RAISE EXCEPTION 'Website stock changed since review; refresh the reconciliation before retrying';
  END IF;

  SELECT * INTO existing FROM public.bizsathi_stock_baselines
   WHERE management_product_id=_management_product_id FOR UPDATE;
  IF FOUND THEN
    IF existing.auraluxe_product_id=_auraluxe_product_id
       AND existing.auraluxe_variant_id=_auraluxe_variant_id
       AND existing.sku=normalized_sku
       AND existing.baseline_quantity=_quantity
       AND existing.management_ledger_quantity=_management_ledger_quantity
       AND existing.last_version=0
       AND existing.verification_reference=btrim(_verification_reference)
       AND existing.verified_by_management_user_id=_management_actor_id THEN
      RETURN jsonb_build_object('ok',true,'duplicate',true,'baselineQuantity',existing.baseline_quantity);
    END IF;
    RAISE EXCEPTION 'A baseline already exists; use a separately reviewed recount workflow';
  END IF;

  IF EXISTS (SELECT 1 FROM public.bizsathi_stock_events
              WHERE management_product_id=_management_product_id) THEN
    RAISE EXCEPTION 'Stock events already exist for this Management product; baseline cannot be rewritten';
  END IF;

  -- Service-role-only transactional correction. The authority trigger remains enabled.
  UPDATE public.products SET stock=_quantity,updated_at=now()
   WHERE id=_auraluxe_product_id;
  UPDATE public.product_variants SET stock=_quantity
   WHERE id=_auraluxe_variant_id;

  INSERT INTO public.bizsathi_stock_baselines(
    management_product_id,auraluxe_product_id,auraluxe_variant_id,
    sku,baseline_quantity,management_ledger_quantity,last_version,
    verification_reference,verified_by,verified_by_management_user_id
  ) VALUES (
    _management_product_id,_auraluxe_product_id,_auraluxe_variant_id,
    normalized_sku,_quantity,_management_ledger_quantity,0,
    btrim(_verification_reference),NULL,_management_actor_id
  );

  RETURN jsonb_build_object(
    'ok',true,'duplicate',false,'baselineQuantity',_quantity,
    'productStock',_quantity,'variantStock',_quantity,'lastVersion',0
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_bizsathi_stock_baseline(uuid,uuid,uuid,uuid,uuid,text,integer,integer,integer,integer,text,uuid)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_bizsathi_stock_baseline(uuid,uuid,uuid,uuid,uuid,text,integer,integer,integer,integer,text,uuid)
TO service_role;

COMMENT ON FUNCTION public.reconcile_bizsathi_stock_baseline(uuid,uuid,uuid,uuid,uuid,text,integer,integer,integer,integer,text,uuid)
IS 'Service-role-only, compare-and-set Website stock correction plus Management-verified version-zero baseline. Staging source identity is hard-coded.';

COMMIT;
