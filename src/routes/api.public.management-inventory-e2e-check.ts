import { createFileRoute } from '@tanstack/react-router';
import { supabaseAdmin } from '@/integrations/supabase/client.server';
import { managementAdmin } from '@/integrations/supabase/management-client.server';

const TEST = {
  businessId: '7d7a2f10-6c3c-4b31-8a22-1c6d5e7f9001',
  externalBusinessId: '7d7a2f10-6c3c-4b31-8a22-1c6d5e7f9004',
  externalBranchId: '7d7a2f10-6c3c-4b31-8a22-1c6d5e7f9005',
  productId: 'e4c7d0ad-ec88-4f21-8c4c-b5d81d7a9201',
  variantId: 'e4c7d0ad-ec88-4f21-8c4c-b5d81d7a9202',
  sku: 'ZZ-INT-TEST-ONLY-20261210-01-M-IV',
};

function equalSecret(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return difference === 0;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

/** Temporary staging-only E2E probe. It can reserve/cancel only the isolated test SKU. */
export const Route = createFileRoute('/api/public/management-inventory-e2e-check')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const expected = process.env['MANAGEMENT_READ_CHECK_SECRET'];
        const suppliedHeader = request.headers.get('authorization') ?? '';
        const supplied = suppliedHeader.startsWith('Bearer ') ? suppliedHeader.slice(7) : '';
        if (!expected || expected.length < 24 || !supplied || !equalSecret(expected, supplied)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }

        const operationId = crypto.randomUUID();
        const reference = `STAGING-E2E-${operationId}`;
        const rpc = (name: string, args: Record<string, unknown>) =>
          managementAdmin.schema('auraluxe_mgmt').rpc(name, args);
        const bindingArgs = {
          p_business_id: TEST.businessId,
          p_external_business_id: TEST.externalBusinessId,
          p_external_branch_id: TEST.externalBranchId,
        };
        let reserved = false;
        let step = 'website_variant_lookup';

        try {
          const { data: variants, error: variantError } = await supabaseAdmin
            .from('product_variants')
            .select('id,product_id,size,color,sku')
            .eq('id', TEST.variantId)
            .eq('product_id', TEST.productId);
          if (variantError || variants?.length !== 1
            || variants[0]?.sku?.trim() !== TEST.sku
            || variants[0]?.size !== 'M' || variants[0]?.color !== 'Ivory') {
            return json({ ok: false, step: 'website_variant_lookup', error: 'Test variant did not match expected fixture' }, 502);
          }

          step = 'initial_stock_read';
          const { data: before, error: readError } = await rpc('read_website_stock_by_sku', {
            p_business_id: TEST.businessId, p_skus: [TEST.sku],
          });
          if (readError || !Array.isArray(before) || before[0]?.status !== 'available'
            || before[0]?.on_hand !== 5 || before[0]?.reserved !== 0 || before[0]?.available !== 5) {
            return json({ ok: false, step, error: readError?.message ?? 'Test stock did not match expected fixture', code: readError?.code ?? null }, 502);
          }

          const reservationArgs = {
            ...bindingArgs,
            p_operation_id: operationId,
            p_reference: reference,
            p_items: [{ sku: TEST.sku, quantity: 1 }],
          };
          step = 'reserve';
          const first = await rpc('reserve_website_inventory', reservationArgs);
          if (first.error || first.data?.status !== 'reserved' || first.data?.duplicate !== false) {
            return json({ ok: false, step, error: first.error?.message ?? 'Test reservation returned an unexpected result', code: first.error?.code ?? null, result: first.data ?? null }, 502);
          }
          reserved = true;

          step = 'reservation_replay';
          const replay = await rpc('reserve_website_inventory', reservationArgs);
          if (replay.error || replay.data?.status !== 'reserved' || replay.data?.duplicate !== true) {
            throw new Error('Reservation replay was not idempotent');
          }

          step = 'held_stock_read';
          const { data: held, error: heldError } = await rpc('read_website_stock_by_sku', {
            p_business_id: TEST.businessId, p_skus: [TEST.sku],
          });
          if (heldError || held?.[0]?.on_hand !== 5 || held?.[0]?.reserved !== 1 || held?.[0]?.available !== 4) {
            throw new Error('Reserved stock did not reconcile to 5 on hand / 1 reserved / 4 available');
          }

          step = 'cancellation';
          const cancelled = await rpc('finalize_website_inventory', {
            ...bindingArgs, p_operation_id: operationId, p_action: 'cancel', p_reference: reference,
          });
          if (cancelled.error || cancelled.data?.status !== 'cancelled') {
            throw new Error('Test reservation cancellation failed');
          }
          reserved = false;

          step = 'final_stock_read';
          const { data: released, error: releasedError } = await rpc('read_website_stock_by_sku', {
            p_business_id: TEST.businessId, p_skus: [TEST.sku],
          });
          if (releasedError || released?.[0]?.on_hand !== 5 || released?.[0]?.reserved !== 0 || released?.[0]?.available !== 5) {
            throw new Error('Stock was not fully restored after cancellation');
          }

          return json({
            ok: true,
            websiteVariant: 'verified',
            initialStock: { onHand: 5, reserved: 0, available: 5 },
            reservation: 'reserved',
            replayProtection: 'passed',
            heldStock: { onHand: 5, reserved: 1, available: 4 },
            cancellation: 'passed',
            finalStock: { onHand: 5, reserved: 0, available: 5 },
          });
        } catch (error) {
          const diagnostic = error instanceof Error ? error.message : 'Unknown staging E2E error';
          if (reserved) {
            await rpc('finalize_website_inventory', {
              ...bindingArgs, p_operation_id: operationId, p_action: 'cancel', p_reference: reference,
            });
          }
          return json({ ok: false, step, error: diagnostic, cleanup: reserved ? 'cancellation_attempted' : 'not_required' }, 502);
        }
      },
    },
  },
});
