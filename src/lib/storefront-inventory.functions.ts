import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import {
  managementInventoryAuthorityEnabled,
  readManagementStockBySku,
} from './management-inventory.server';

const skuListSchema = z.array(z.string().trim().min(1).max(80)).max(500);

export type StorefrontInventorySnapshot = {
  authority: 'website' | 'management';
  stockBySku: Array<{ sku: string; available: number }>;
};

/**
 * Public storefront availability projection.
 * Only exposes sellable available quantity, never on-hand/reserved internals.
 * The source remains the Management service-role RPC when the authority switch is on.
 */
export const getStorefrontInventoryBySku = createServerFn({ method: 'POST' })
  .inputValidator((input: unknown) => skuListSchema.parse(input))
  .handler(async ({ data }): Promise<StorefrontInventorySnapshot> => {
    const skus = [...new Set(data.map((sku) => sku.trim().toLowerCase()))];
    const enabled = await managementInventoryAuthorityEnabled();
    if (!enabled) return { authority: 'website', stockBySku: [] };
    if (skus.length === 0) return { authority: 'management', stockBySku: [] };

    const rows = await readManagementStockBySku(skus);
    return {
      authority: 'management',
      stockBySku: rows.map((row) => ({
        sku: row.sku.trim().toLowerCase(),
        available: row.status === 'available' ? Math.max(0, row.available) : 0,
      })),
    };
  });
