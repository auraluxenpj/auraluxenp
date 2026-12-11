-- Keep the existing Auraluxe -> BizSathi publication-only sync.
-- Management now owns stock and order movements, but publication state remains
-- a separate two-way catalogue contract and must continue to reach BizSathi.
-- This migration also repairs environments where 0037 may already have run.
--
-- Define the trigger function here as well: the isolated Drizzle baseline does
-- not apply the legacy Supabase migration that originally installed it.
-- A product is eligible only when its product mapping and every variant
-- mapping/SKU exist; never emit partial publication events.

CREATE OR REPLACE FUNCTION public.enqueue_bizsathi_publication_from_product()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v record;
BEGIN
  IF current_setting('app.catalogue_sync_origin',true) = 'bizsathi' THEN
    RETURN NEW;
  END IF;

  IF TG_OP <> 'UPDATE'
     OR NEW.is_published IS NOT DISTINCT FROM OLD.is_published THEN
    RETURN NEW;
  END IF;

  IF NEW.bizsathi_product_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.product_variants pv WHERE pv.product_id = NEW.id
     )
     OR EXISTS (
       SELECT 1
         FROM public.product_variants pv
        WHERE pv.product_id = NEW.id
          AND (pv.bizsathi_variant_id IS NULL OR nullif(btrim(pv.sku), '') IS NULL)
     ) THEN
    RETURN NEW;
  END IF;

  FOR v IN
    SELECT pv.id AS variant_id, pv.sku, pv.bizsathi_variant_id
      FROM public.product_variants pv
     WHERE pv.product_id = NEW.id
     ORDER BY pv.id
  LOOP
    INSERT INTO public.bizsathi_catalogue_outbox(sku, payload)
    VALUES (v.sku, jsonb_build_object(
      'publication_only', true,
      'auraluxe_product_id', NEW.id,
      'auraluxe_variant_id', v.variant_id,
      'bizsathi_product_id', NEW.bizsathi_product_id,
      'bizsathi_variant_id', v.bizsathi_variant_id,
      'sku', v.sku,
      'published', NEW.is_published
    ));
  END LOOP;

  RETURN NEW;
END;
$function$;

DO $restore_publication_sync$
DECLARE
  v_definition text;
BEGIN
  IF to_regclass('public.bizsathi_catalogue_outbox') IS NULL THEN
    RAISE EXCEPTION
      'BizSathi catalogue outbox table is missing; refusing to continue without preserving publication sync';
  END IF;

  SELECT pg_get_functiondef('public.enqueue_bizsathi_publication_from_product()'::regprocedure)
    INTO v_definition;
  IF position('NEW.bizsathi_product_id IS NULL' IN v_definition) = 0
     OR position('pv.bizsathi_variant_id IS NULL' IN v_definition) = 0
     OR position('nullif(btrim(pv.sku)' IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Publication trigger does not enforce complete product/variant mapping';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_trigger t
     WHERE t.tgrelid = 'public.products'::regclass
       AND t.tgname = 'auraluxe_bizsathi_publication_outbox'
       AND NOT t.tgisinternal
  ) THEN
    CREATE TRIGGER auraluxe_bizsathi_publication_outbox
      AFTER UPDATE OF is_published ON public.products
      FOR EACH ROW
      EXECUTE FUNCTION public.enqueue_bizsathi_publication_from_product();
  END IF;
END
$restore_publication_sync$;

COMMENT ON TRIGGER auraluxe_bizsathi_publication_outbox ON public.products IS
  'Publication-only Auraluxe to BizSathi sync. Inventory and order stock events are handled by Auraluxe Management.';

REVOKE ALL ON FUNCTION public.enqueue_bizsathi_publication_from_product()
  FROM PUBLIC, anon, authenticated;


-- Reverse publication-only application from BizSathi to Auraluxe. This is
-- deliberately separate from the full catalogue receiver, but remains service-only.
CREATE OR REPLACE FUNCTION public.apply_bizsathi_publication(
  _bizsathi_product_id uuid,
  _bizsathi_variant_id uuid,
  _sku text,
  _published boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=''
AS $function$
DECLARE
  v_product_id uuid;
BEGIN
  IF coalesce(auth.role(),'') <> 'service_role'
     OR auth.uid() IS NOT NULL
     OR _bizsathi_product_id IS NULL
     OR _bizsathi_variant_id IS NULL
     OR nullif(btrim(_sku),'') IS NULL
     OR _published IS NULL THEN
    RAISE EXCEPTION 'Authorized publication event required';
  END IF;

  SELECT p.id INTO v_product_id
    FROM public.products p
    JOIN public.product_variants pv ON pv.product_id=p.id
   WHERE p.bizsathi_product_id=_bizsathi_product_id
     AND pv.bizsathi_variant_id=_bizsathi_variant_id
     AND lower(btrim(pv.sku))=lower(btrim(_sku))
   FOR UPDATE OF p;

  IF v_product_id IS NULL THEN
    RAISE EXCEPTION 'Publication event SKU or cross-system mapping does not match';
  END IF;

  IF _published AND (
    NOT EXISTS (
      SELECT 1 FROM public.product_variants pv
       WHERE pv.product_id=v_product_id AND pv.bizsathi_variant_id IS NOT NULL
    )
    OR EXISTS (
      SELECT 1 FROM public.product_variants pv
       WHERE pv.product_id=v_product_id AND pv.bizsathi_variant_id IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'Only products fully mapped to BizSathi may be published';
  END IF;

  PERFORM set_config('app.catalogue_sync_origin','bizsathi',true);
  UPDATE public.products SET is_published=_published,updated_at=now()
   WHERE id=v_product_id;
  RETURN FOUND;
END
$function$;

REVOKE ALL ON FUNCTION public.apply_bizsathi_publication(uuid,uuid,text,boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_bizsathi_publication(uuid,uuid,text,boolean)
  TO service_role;
