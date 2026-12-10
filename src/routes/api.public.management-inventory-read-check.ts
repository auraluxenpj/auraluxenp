import { createFileRoute } from '@tanstack/react-router';
import { readManagementStockBySku } from '@/lib/management-inventory.server';

function equalSecret(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

/**
 * Temporary staging-only diagnostic. Fixed non-existent SKU ensures this
 * exercises Management service-role authentication and the read RPC without
 * exposing or changing any real inventory.
 *
 * Uses a dedicated diagnostic secret so rotating/testing it cannot affect
 * the shared Website <-> BizSathi integration credential.
 */
export const Route = createFileRoute('/api/public/management-inventory-read-check')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const expected = process.env['MANAGEMENT_READ_CHECK_SECRET'];
        if (!expected || expected.length < 24) {
          return json({ ok: false, error: 'Diagnostic is not configured' }, 503);
        }
        const authorization = request.headers.get('authorization') ?? '';
        const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        if (!supplied || /[\\s,]/.test(supplied) || !equalSecret(expected, supplied)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        try {
          const rows = await readManagementStockBySku(['ZZ-RUNTIME-READ-CHECK-NONEXISTENT']);
          if (!Array.isArray(rows)) return json({ ok: false, error: 'Invalid Management response' }, 502);
          return json({ ok: true, managementRpc: 'reachable', rowCount: rows.length });
        } catch {
          return json({ ok: false, error: 'Management read RPC failed' }, 502);
        }
      },
    },
  },
});
