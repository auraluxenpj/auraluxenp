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

/** Authenticated, read-only feed. AURALUXE owns size labels; BizSathi owns operational inventory. */
export const Route = createFileRoute('/api/public/auraluxe-size-catalogue')({
  server: { handlers: { GET: async ({ request }) => {
    const secret = process.env['WEBSITE_INVENTORY_SYNC_SECRET'] ?? '';
    const authorization = request.headers.get('authorization') ?? '';
    const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (secret.length < 24 || !supplied || !equal(secret, supplied)) return json({ error: 'Unauthorized' }, 401);

    try {
      const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
      const db = supabaseAdmin as unknown as Db;
      const rows: SizeRow[] = [];
      for (let offset = 0; ; offset += 1000) {
        const page = await db.from('products')
          .select('id,sizes,bizsathi_product_id')
          .not('bizsathi_product_id', 'is', null)
          .order('id', { ascending: true })
          .range(offset, offset + 999);
        if (page.error || !page.data) {
          console.error('[auraluxe-size-catalogue] read failed', page.error?.message ?? 'empty response');
          return json({ error: 'Size catalogue unavailable' }, 503);
        }
        rows.push(...page.data);
        if (rows.length > MAX_PRODUCTS) return json({ error: 'Mapped size catalogue exceeds supported limit' }, 503);
        if (page.data.length < 1000) break;
      }
      if (!rows.length) return json({ error: 'No mapped AURALUXE products found' }, 503);

      const seenProductIds = new Set<string>();
      const seenBizSathiIds = new Set<string>();
      const items = rows.map((row) => {
        if (!row.id || seenProductIds.has(row.id) || !row.bizsathi_product_id
          || seenBizSathiIds.has(row.bizsathi_product_id) || !Array.isArray(row.sizes)
          || row.sizes.length > 30
          || row.sizes.some((size) => typeof size !== 'string' || !size.trim() || size.length > 30)
          || new Set(row.sizes.map((size) => size.toLowerCase())).size !== row.sizes.length) {
          throw new Error('Mapped size catalogue contains invalid or duplicate product data');
        }
        seenProductIds.add(row.id);
        seenBizSathiIds.add(row.bizsathi_product_id);
        return { product_id: row.id, sizes: row.sizes };
      });
      return json({ ok: true, count: items.length, items });
    } catch (error) {
      console.error('[auraluxe-size-catalogue] failed', error);
      return json({ error: 'Size catalogue unavailable' }, 503);
    }
  } } },
});
