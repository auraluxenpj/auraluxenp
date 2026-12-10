import { describe, expect, it } from 'vitest';

import { supabaseAdmin } from '@/integrations/supabase/client.server';
import {
  finalizeManagementInventory,
  readManagementStockBySku,
  reserveManagementInventory,
  resolveManagementInventoryLines,
} from './management-inventory.server';

const WEBSITE_PRODUCT_ID = '67580a14-9363-4deb-a35d-2fae62556de2';
const OPERATION_ID = '67580a14-9363-4deb-a35d-2fae62556de6';
const CHECKOUT_REFERENCE = 'website-runtime-integration-checkout';

describe('website server adapter against isolated Auraluxe Management', () => {
  it('resolves a real website variant, reads stock, reserves idempotently, and releases it', async () => {
    const diagnostic = await supabaseAdmin
      .from('product_variants')
      .select('id,product_id,size,color,sku')
      .eq('id', '67580a14-9363-4deb-a35d-2fae62556de3');
    if (diagnostic.error) {
      console.error('Isolated public.product_variants API diagnostic', {
        code: diagnostic.error.code,
        message: diagnostic.error.message,
        details: diagnostic.error.details,
        hint: diagnostic.error.hint,
      });
    }
    expect(diagnostic.error).toBeNull();
    expect(diagnostic.data).toHaveLength(1);

    const resolved = await resolveManagementInventoryLines([
      { productId: WEBSITE_PRODUCT_ID, size: 'M', color: 'Red', quantity: 2 },
    ]);
    expect(resolved).toEqual([{ sku: 'test-001', quantity: 2 }]);

    const before = await readManagementStockBySku(['TEST-001']);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ sku: 'TEST-001', status: 'available', on_hand: 5, reserved: 0, available: 5 });

    const request = { operationId: OPERATION_ID, reference: CHECKOUT_REFERENCE, items: resolved };
    const first = await reserveManagementInventory(request);
    expect(first).toMatchObject({ operationId: OPERATION_ID, status: 'reserved', duplicate: false });
    const replay = await reserveManagementInventory(request);
    expect(replay).toMatchObject({ operationId: OPERATION_ID, status: 'reserved', duplicate: true });

    const held = await readManagementStockBySku(['TEST-001']);
    expect(held[0]).toMatchObject({ on_hand: 5, reserved: 2, available: 3 });

    const cancelled = await finalizeManagementInventory({
      operationId: OPERATION_ID, action: 'cancel', reference: CHECKOUT_REFERENCE,
    });
    expect(cancelled).toMatchObject({ operationId: OPERATION_ID, status: 'cancelled' });

    const released = await readManagementStockBySku(['TEST-001']);
    expect(released[0]).toMatchObject({ on_hand: 5, reserved: 0, available: 5 });
  }, 30_000);
});
