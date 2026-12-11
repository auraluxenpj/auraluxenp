-- Prevent partial publication events when a product has incomplete cross-system mapping.
-- A product is eligible only when its product mapping and every variant mapping/SKU exist.
CREATE OR REPLACE FUNCTION public.enqueue_bizsathi_publication_from_product()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE v record;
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
$$;

-- Regression assertions: the trigger function must reject incomplete product and variant mappings.
DO $$
DECLARE v_definition text;
BEGIN
  SELECT pg_get_functiondef('public.enqueue_bizsathi_publication_from_product()'::regprocedure)
    INTO v_definition;

  IF position('NEW.bizsathi_product_id IS NULL' IN v_definition) = 0
     OR position('pv.bizsathi_variant_id IS NULL' IN v_definition) = 0
     OR position('nullif(btrim(pv.sku)' IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Publication trigger does not enforce complete product/variant mapping';
  END IF;
END;
$$;
