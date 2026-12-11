import { createFileRoute } from '@tanstack/react-router';

type Db = {
  rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
};
type OutboxRow = { id: number; payload: Record<string, unknown> };

function equal(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
async function release(db: Db, rows: OutboxRow[], lease: string, error: string) {
  for (const row of rows) {
    try { await db.rpc('fail_bizsathi_catalogue_outbox', { _id: row.id, _lease: lease, _error: error }); }
    catch { /* the lease expiry is the fallback */ }
  }
}
function receiverUrl(): string {
  const raw = process.env['BIZSATHI_PUBLICATION_RECEIVER_URL']?.trim();
  if (!raw) throw new Error('BIZSATHI_PUBLICATION_RECEIVER_URL is not configured');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.pathname !== '/api/public/auraluxe-publication'
    || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid BizSathi publication receiver URL');
  }
  return url.toString();
}

export const Route = createFileRoute('/api/public/bizsathi-catalogue-publish')({
  server: { handlers: { POST: async ({ request }) => {
    const secret = process.env['PUBLICATION_SYNC_SECRET'] ?? '';
    const auth = request.headers.get('authorization') ?? '';
    const supplied = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (secret.length < 24 || !supplied || !equal(secret, supplied)) return json({ error: 'Unauthorized' }, 401);
    let body: unknown;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }
    if (!body || typeof body !== 'object' || !('action' in body) || body.action !== 'publish_outbox') return json({ error: 'Invalid action' }, 400);

    let db: Db | undefined;
    const lease = crypto.randomUUID();
    let rows: OutboxRow[] = [];
    try {
      const url = receiverUrl();
      const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
      db = supabaseAdmin as unknown as Db;
      const claimed = await db.rpc('claim_bizsathi_catalogue_outbox', { _lease: lease, _limit: 10 });
      if (claimed.error || !Array.isArray(claimed.data)) return json({ error: 'Publication outbox unavailable' }, 503);
      rows = claimed.data as OutboxRow[];
      let delivered = 0;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i], p = row.payload;
        if (!Number.isSafeInteger(Number(row.id)) || p?.publication_only !== true
          || typeof p.sku !== 'string' || !p.sku.trim()
          || typeof p.published !== 'boolean'
          || typeof p.auraluxe_product_id !== 'string'
          || typeof p.auraluxe_variant_id !== 'string'
          || typeof p.bizsathi_product_id !== 'string'
          || typeof p.bizsathi_variant_id !== 'string') {
          await release(db, rows.slice(i), lease, 'Invalid publication-only outbox event');
          return json({ ok: false, delivered, blocked: true }, 503);
        }
        const response = await fetch(url, {
          method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(12000),
          headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            auraluxe_product_id: p.auraluxe_product_id,
            auraluxe_variant_id: p.auraluxe_variant_id,
            bizsathi_product_id: p.bizsathi_product_id,
            bizsathi_variant_id: p.bizsathi_variant_id,
            sku: p.sku.trim(), published: p.published,
          }),
        });
        const remote = await response.json().catch(() => null) as { ok?: boolean } | null;
        if (!response.ok || remote?.ok !== true) {
          await release(db, rows.slice(i), lease, 'BizSathi publication receiver HTTP ' + response.status);
          return json({ ok: false, delivered, blocked: true }, 503);
        }
        const ack = await db.rpc('ack_bizsathi_catalogue_outbox', { _id: Number(row.id), _lease: lease });
        if (ack.error || ack.data !== true) {
          console.error('[bizsathi-publication-publish] acknowledgement failed', {
            id: row.id, sku: p.sku, error: ack.error?.message ?? null,
          });
          await release(db, rows.slice(i), lease, 'Publication acknowledgement failed');
          return json({ ok: false, delivered, blocked: true }, 503);
        }
        delivered += 1;
      }
      return json({ ok: true, delivered, blocked: false });
    } catch (error) {
      if (db && rows.length) await release(db, rows, lease, 'Publication publisher failed');
      console.error('[bizsathi-publication-publish] failed', error);
      return json({ error: 'Publication publisher unavailable' }, 503);
    }
  } } },
});
