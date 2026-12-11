import { createFileRoute } from '@tanstack/react-router';

const MAX_PRODUCTS = 500;
type SizeRow = { id: string; sizes: string[] | null; bizsathi_product_id: string | null };
type Db = {
  from: (table: string) => {
    select: (columns: string) => {
      not: (column: string, operator: string, value: null) => {
        order: (column: string, options: { ascending: boolean }) => {
          range: (from: number, to: number) => Promise<{ data: SizeRow[] | null; error: { message: string } | null }>;
        };
      };
    };
  };
};
function equal(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

/** Authenticated read-only feed: AURALUXE owns size lists; BizSathi owns every operational field. */
export const Route = createFileRoute('/api/public/auraluxe-size-catalogue')({
  server: { handlers: { GET: async ({ request }) => {
    const secret = process.env['WEBSITE_INVENTORY_SYNC_SECRET'] ?? '';
    const authorization = request.headers.get('authorization') ?? '';
    const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (secret.length < 24 || !supplied || !equal(secret, supplied)) return json({ error: 'Unauthorized' }, 401);

    try {
      const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
      const db = supabaseAdmin as unknown as Db;
      // Read only mapped AURALUXE products. Fetch one extra row so snapshots
      // larger than the receiving RPC's 500-product limit are rejected whole.
      const page = await db.from('products')
        .select('id,sizes,bizsathi_product_id')
        .not('bizsathi_product_id', 'is', null)
        .order('id', { ascending: true })
        .range(0, MAX_PRODUCTS);
      if (page.error || !page.data) {
        console.error('[auraluxe-size-catalogue] read failed', page.error?.message ?? 'empty response');
        return json({ error: 'Size catalogue unavailable' }, 503);
      }
      if (!page.data.length) return json({ error: 'No mapped AURALUXE products found' }, 503);
      if (page.data.length > MAX_PRODUCTS) return json({ error: 'Mapped size catalogue exceeds supported limit' }, 503);

      const seenProducts = new Set<string>();
      const items = page.data.map((row) => {
        if (!row.id || !row.bizsathi_product_id || seenProducts.has(row.id)
          || !Array.isArray(row.sizes) || row.sizes.length > 30
          || row.sizes.some((size) => typeof size !== 'string' || !size.trim() || size.length > 30)) {
          throw new Error('Mapped size catalogue contains invalid or duplicate product data');
        }
        const normalizedSizes = row.sizes.map((size) => size.toLocaleLowerCase());
        if (new Set(normalizedSizes).size !== normalizedSizes.length) {
          throw new Error('Mapped size catalogue contains duplicate size labels');
        }
        seenProducts.add(row.id);
        // Preserve exact source labels and their order; do not normalize or mutate them.
        return { product_id: row.id, sizes: row.sizes };
      });
      return json({ ok: true, count: items.length, items });
    } catch (error) {
      console.error('[auraluxe-size-catalogue] failed', error);
      return json({ error: 'Size catalogue unavailable' }, 503);
    }
  } } },
});
