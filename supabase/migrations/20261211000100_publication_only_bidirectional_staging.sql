-- Publication-only bidirectional sync for isolated Auraluxe staging.
-- Deliberately does not install the full catalogue outbox triggers from migration 0026.
CREATE TABLE IF NOT EXISTS public.bizsathi_catalogue_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku text NOT NULL CHECK (length(btrim(sku)) BETWEEN 1 AND 80),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','delivered','dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  locked_until timestamptz,
  delivered_at timestamptz,
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bizsathi_catalogue_outbox_publication_ready
  ON public.bizsathi_catalogue_outbox(available_at,id)
  WHERE status IN ('pending','processing');
ALTER TABLE public.bizsathi_catalogue_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bizsathi_catalogue_outbox FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.bizsathi_catalogue_outbox TO service_role;

CREATE OR REPLACE FUNCTION public.enqueue_bizsathi_publication_from_product()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v record;
BEGIN
  IF current_setting('app.catalogue_sync_origin',true) = 'bizsathi' THEN RETURN NEW; END IF;
  IF TG_OP <> 'UPDATE' OR NEW.is_published IS NOT DISTINCT FROM OLD.is_published THEN RETURN NEW; END IF;
  FOR v IN
    SELECT pv.id AS variant_id, pv.sku, pv.bizsathi_variant_id
      FROM public.product_variants pv
     WHERE pv.product_id=NEW.id
       AND pv.bizsathi_variant_id IS NOT NULL
       AND nullif(btrim(pv.sku),'') IS NOT NULL
     ORDER BY pv.id
  LOOP
    INSERT INTO public.bizsathi_catalogue_outbox(sku,payload)
    VALUES (v.sku,jsonb_build_object(
      'publication_only',true,
      'auraluxe_product_id',NEW.id,
      'auraluxe_variant_id',v.variant_id,
      'bizsathi_product_id',NEW.bizsathi_product_id,
      'bizsathi_variant_id',v.bizsathi_variant_id,
      'sku',v.sku,
      'published',NEW.is_published
    ));
  END LOOP;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS auraluxe_bizsathi_publication_outbox ON public.products;
CREATE TRIGGER auraluxe_bizsathi_publication_outbox
AFTER UPDATE OF is_published ON public.products
FOR EACH ROW EXECUTE FUNCTION public.enqueue_bizsathi_publication_from_product();

CREATE OR REPLACE FUNCTION public.claim_bizsathi_catalogue_outbox(_lease uuid,_limit integer DEFAULT 50)
RETURNS SETOF public.bizsathi_catalogue_outbox
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF coalesce(auth.role(),'') <> 'service_role' OR _lease IS NULL OR _limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Service authorization and valid lease required';
  END IF;
  RETURN QUERY
  WITH picked AS (
    SELECT o.id
      FROM public.bizsathi_catalogue_outbox o
     WHERE o.payload->>'publication_only'='true'
       AND ((o.status='pending' AND o.available_at<=now())
         OR (o.status='processing' AND o.locked_until<now()))
       AND NOT EXISTS (
         SELECT 1 FROM public.bizsathi_catalogue_outbox earlier
          WHERE earlier.sku=o.sku AND earlier.id<o.id AND earlier.status<>'delivered'
       )
     ORDER BY o.id FOR UPDATE SKIP LOCKED LIMIT _limit
  )
  UPDATE public.bizsathi_catalogue_outbox o
     SET status='processing',lease_token=_lease,locked_until=now()+interval '2 minutes',attempts=attempts+1
    FROM picked WHERE o.id=picked.id RETURNING o.*;
END $$;

CREATE OR REPLACE FUNCTION public.ack_bizsathi_catalogue_outbox(_id bigint,_lease uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF coalesce(auth.role(),'') <> 'service_role' THEN RAISE EXCEPTION 'Service authorization required'; END IF;
  UPDATE public.bizsathi_catalogue_outbox SET status='delivered',delivered_at=now(),
    lease_token=NULL,locked_until=NULL,last_error=NULL
   WHERE id=_id AND status='processing' AND lease_token=_lease;
  RETURN FOUND;
END $$;
CREATE OR REPLACE FUNCTION public.fail_bizsathi_catalogue_outbox(_id bigint,_lease uuid,_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF coalesce(auth.role(),'') <> 'service_role' THEN RAISE EXCEPTION 'Service authorization required'; END IF;
  UPDATE public.bizsathi_catalogue_outbox
     SET status=CASE WHEN attempts>=12 THEN 'dead' ELSE 'pending' END,
         available_at=now()+make_interval(secs=>least(3600,power(2,least(attempts,10))::integer*5)),
         lease_token=NULL,locked_until=NULL,last_error=left(coalesce(_error,'delivery failed'),1000)
   WHERE id=_id AND status='processing' AND lease_token=_lease;
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION public.apply_bizsathi_publication(
  _bizsathi_product_id uuid,_bizsathi_variant_id uuid,_sku text,_published boolean
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_product_id uuid;
BEGIN
  IF coalesce(auth.role(),'') <> 'service_role' OR auth.uid() IS NOT NULL
     OR _bizsathi_product_id IS NULL OR _bizsathi_variant_id IS NULL
     OR nullif(btrim(_sku),'') IS NULL OR _published IS NULL THEN
    RAISE EXCEPTION 'Authorized publication event required';
  END IF;
  SELECT p.id INTO v_product_id
    FROM public.products p
    JOIN public.product_variants pv ON pv.product_id=p.id
   WHERE p.bizsathi_product_id=_bizsathi_product_id
     AND pv.bizsathi_variant_id=_bizsathi_variant_id
     AND lower(btrim(pv.sku))=lower(btrim(_sku))
   FOR UPDATE OF p;
  IF v_product_id IS NULL THEN RAISE EXCEPTION 'Publication event SKU or cross-system mapping does not match'; END IF;
  IF _published AND (
    NOT EXISTS (SELECT 1 FROM public.product_variants pv WHERE pv.product_id=v_product_id AND pv.bizsathi_variant_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM public.product_variants pv WHERE pv.product_id=v_product_id AND pv.bizsathi_variant_id IS NULL)
  ) THEN RAISE EXCEPTION 'Only products fully mapped to BizSathi may be published'; END IF;
  PERFORM set_config('app.catalogue_sync_origin','bizsathi',true);
  UPDATE public.products SET is_published=_published,updated_at=now() WHERE id=v_product_id;
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION public.enqueue_bizsathi_publication_from_product() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.claim_bizsathi_catalogue_outbox(uuid,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.ack_bizsathi_catalogue_outbox(bigint,uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.fail_bizsathi_catalogue_outbox(bigint,uuid,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.apply_bizsathi_publication(uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_bizsathi_catalogue_outbox(uuid,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.ack_bizsathi_catalogue_outbox(bigint,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_bizsathi_catalogue_outbox(bigint,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_bizsathi_publication(uuid,uuid,text,boolean) TO service_role;
