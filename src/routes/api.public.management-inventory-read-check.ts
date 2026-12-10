import { createFileRoute } from '@tanstack/react-router';
import { managementAdmin } from '@/integrations/supabase/management-client.server';

const MANAGEMENT_BUSINESS_ID = 'c8d01254-6199-4b3b-85b6-88749d5e7118';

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
 * Temporary staging-only diagnostic. Calls the read RPC with a fixed
 * non-existent SKU. The Management RPC checks service_role before its
 * disabled-binding guard; recognising that exact guard proves the service
 * credential reached the function without enabling inventory authority.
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
          const { data, error } = await managementAdmin
            .schema('auraluxe_mgmt')
            .rpc('read_website_stock_by_sku', {
              p_business_id: MANAGEMENT_BUSINESS_ID,
              p_skus: ['ZZ-RUNTIME-READ-CHECK-NONEXISTENT'],
            });

          if (!error && Array.isArray(data)) {
            return json({ ok: true, managementRpc: 'reachable', rowCount: data.length });
          }

          if (error?.code === '42501'
            && error.message === 'Website inventory binding is not enabled.') {
            return json({
              ok: true,
              managementRpc: 'authenticated',
              authorityGate: 'correctly_disabled',
              stockRead: 'blocked_as_expected',
            });
          }

          if (error?.code === '42501' && error.message === 'Service role required.') {
            return json({ ok: false, error: 'Management service credential rejected' }, 502);
          }

          return json({ ok: false, error: 'Management read RPC failed' }, 502);
        } catch {
          return json({ ok: false, error: 'Management connection failed' }, 502);
        }
      },
    },
  },
});
