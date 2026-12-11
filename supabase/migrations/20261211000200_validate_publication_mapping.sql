-- Require the complete Auraluxe and BizSathi identity tuple for inbound publication events.
DROP FUNCTION IF EXISTS public.apply_bizsathi_publication(uuid,uuid,text,boolean);
CREATE OR REPLACE FUNCTION public.apply_bizsathi_publication(
  _auraluxe_product_id uuid,
  _auraluxe_variant_id uuid,
  _bizsathi_product_id uuid,
  _bizsathi_variant_id uuid,
  _sku text,
  _published boolean
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_product_id uuid;
BEGIN
  IF coalesce(auth.role(),'') <> 'service_role' OR auth.uid() IS NOT NULL
     OR _auraluxe_product_id IS NULL OR _auraluxe_variant_id IS NULL
     OR _bizsathi_product_id IS NULL OR _bizsathi_variant_id IS NULL
     OR nullif(btrim(_sku),'') IS NULL OR _published IS NULL THEN
    RAISE EXCEPTION 'Authorized publication event required';
  END IF;
  SELECT p.id INTO v_product_id
    FROM public.products p
    JOIN public.product_variants pv ON pv.product_id=p.id
   WHERE p.id=_auraluxe_product_id
     AND pv.id=_auraluxe_variant_id
     AND p.bizsathi_product_id=_bizsathi_product_id
     AND pv.bizsathi_variant_id=_bizsathi_variant_id
     AND lower(btrim(pv.sku))=lower(btrim(_sku))
   FOR UPDATE OF p;
  IF v_product_id IS NULL THEN
    RAISE EXCEPTION 'Publication event identity or SKU mapping does not match';
  END IF;
  IF _published AND (
    NOT EXISTS (SELECT 1 FROM public.product_variants pv WHERE pv.product_id=v_product_id AND pv.bizsathi_variant_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM public.product_variants pv WHERE pv.product_id=v_product_id AND pv.bizsathi_variant_id IS NULL)
  ) THEN
    RAISE EXCEPTION 'Only products fully mapped to BizSathi may be published';
  END IF;
  PERFORM set_config('app.catalogue_sync_origin','bizsathi',true);
  UPDATE public.products SET is_published=_published,updated_at=now() WHERE id=v_product_id;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.apply_bizsathi_publication(uuid,uuid,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.apply_bizsathi_publication(uuid,uuid,uuid,uuid,text,boolean) TO service_role;
