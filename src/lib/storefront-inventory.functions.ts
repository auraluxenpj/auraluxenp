import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { getStorefrontAvailabilityBySku } from './management-inventory.server';

const skuListSchema = z.array(z.string().trim().min(1).max(80)).max(500);

export type StorefrontInventorySnapshot = {
  authority: 'website' | 'management';
  stockBySku: Array<{ sku: string; available: number }>;
};

/**
 * Public storefront availability projection.
 * Only exposes sellable available quantity, never on-hand/reserved internals.
 */
export const getStorefrontInventoryBySku = createServerFn({ method: 'POST' })
  .inputValidator((input: unknown) => skuListSchema.parse(input))
  .handler(async ({ data }): Promise<StorefrontInventorySnapshot> => {
    return getStorefrontAvailabilityBySku(data);
  });
