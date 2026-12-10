import { createFileRoute } from '@tanstack/react-router';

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
 * Read-only, staging-gated service-authentication probe for BizSathi.
 * It validates only the shared credential; it never reads or writes inventory.
 */
export const Route = createFileRoute('/api/public/bizsathi-inventory-auth')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (process.env['AURALUXE_STAGING_AUTH_PROBE_ENABLED'] !== 'true') {
          return json({ error: 'Not found' }, 404);
        }

        const expected = process.env['WEBSITE_INVENTORY_SYNC_SECRET'] ?? '';
        if (expected.length < 24) {
          return json({ error: 'Authentication probe is not configured' }, 503);
        }

        const authorization = request.headers.get('authorization') ?? '';
        const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        if (!supplied || /[\\s,]/.test(supplied) || !equalSecret(expected, supplied)) {
          return json({ error: 'Unauthorized' }, 401);
        }

        return json({ ok: true, authenticated: true });
      },
    },
  },
});
