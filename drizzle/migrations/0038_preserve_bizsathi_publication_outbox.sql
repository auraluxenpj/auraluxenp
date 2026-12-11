-- Keep the existing Auraluxe -> BizSathi publication-only sync.
-- Management now owns stock and order movements, but publication state remains
-- a separate two-way catalogue contract and must continue to reach BizSathi.
-- This migration also repairs environments where 0037 was already applied.

DO $restore_publication_sync$
BEGIN
  IF to_regprocedure('public.enqueue_bizsathi_publication_from_product()') IS NULL THEN
    RAISE EXCEPTION
      'Expected publication-only outbox function is missing; refusing to continue without preserving publication sync';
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
