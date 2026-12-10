import { supabaseAdmin } from '@/integrations/supabase/client.server';
import { managementAdmin } from '@/integrations/supabase/management-client.server';

const MANAGEMENT_BUSINESS_ID = 'c8d01254-6199-4b3b-85b6-88749d5e7118';
const WEBSITE_EXTERNAL_BUSINESS_ID = '172a26b6-619d-47a4-a426-0f0d748fd89e';
const WEBSITE_EXTERNAL_BRANCH_ID = '3d99e45a-d616-4983-986e-fbc5f934addd';

type RpcError = { message: string; code?: string } | null;
type RpcResult = { data: unknown; error: RpcError };
type RpcClient = {
  rpc: (name: string, args?: Record<string, unknown>) => Promise<RpcResult>;
};
type ManagementSchemaClient = {
  schema: (name: string) => RpcClient;
};

function managementConfig() {
  // CI may point the adapter at an isolated local fixture. Runtime defaults remain
  // the explicitly configured Auraluxe Management and Website business binding.
  return {
    businessId: process.env['MANAGEMENT_BUSINESS_ID'] ?? MANAGEMENT_BUSINESS_ID,
    externalBusinessId: process.env['WEBSITE_EXTERNAL_BUSINESS_ID'] ?? WEBSITE_EXTERNAL_BUSINESS_ID,
    externalBranchId: process.env['WEBSITE_EXTERNAL_BRANCH_ID'] ?? WEBSITE_EXTERNAL_BRANCH_ID,
  };
}

function managementRpcClient(): RpcClient {
  const client = managementAdmin as unknown as ManagementSchemaClient;
  return client.schema('auraluxe_mgmt');
}

async function managementRpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await managementRpcClient().rpc(name, args);
  if (error) {
    // Do not expose SQL internals or service configuration to the storefront.
    throw new Error(error.code === '23514'
      ? 'Management stock or product validation failed'
      : 'Auraluxe Management inventory service could not complete the request');
  }
  return data;
}

export type InventoryLineInput = {
  productId: string;
  size: string | null;
  color: string | null;
  quantity: number;
};

export type ManagementInventoryLine = { sku: string; quantity: number };

function normalized(value: string | null | undefined) {
  return (value ?? '').trim().toLocaleLowerCase('en');
}

/**
 * Resolve a cart/POS line to its exact website product_variants SKU.
 * A single unsized/uncoloured variant may represent product-level size/colour
 * choices. When multiple variant rows exist, an exact size+colour match is
 * mandatory; ambiguity fails closed.
 */
export async function resolveManagementInventoryLines(
  items: InventoryLineInput[],
): Promise<ManagementInventoryLine[]> {
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
    throw new Error('Invalid inventory item list');
  }
  const productIds = [...new Set(items.map((item) => item.productId))];
  const { data, error } = await supabaseAdmin
    .from('product_variants')
    .select('id,product_id,size,color,sku')
    .in('product_id', productIds);
  if (error || !data) throw new Error('Could not verify website product variants');

  const byProduct = new Map<string, typeof data>();
  for (const variant of data) {
    const rows = byProduct.get(variant.product_id) ?? [];
    rows.push(variant);
    byProduct.set(variant.product_id, rows);
  }

  const totals = new Map<string, number>();
  const skuOwners = new Map<string, string>();
  for (const item of items) {
    const variants = byProduct.get(item.productId) ?? [];
    const exact = variants.filter((variant) =>
      normalized(variant.size) === normalized(item.size)
      && normalized(variant.color) === normalized(item.color));
    const generic = variants.length === 1
      && !variants[0]?.size
      && !variants[0]?.color
      ? variants
      : [];
    const matches = exact.length === 1 ? exact : exact.length === 0 ? generic : [];
    if (matches.length !== 1) {
      throw new Error('The selected size or colour does not resolve to one inventory SKU');
    }
    const sku = matches[0]?.sku?.trim().toLowerCase() ?? '';
    if (!sku) throw new Error('A product variant is missing its SKU; checkout is paused for catalogue review');
    const owner = skuOwners.get(sku);
    if (owner && owner !== item.productId) {
      throw new Error('Two website products share an inventory SKU; checkout is paused for catalogue review');
    }
    skuOwners.set(sku, item.productId);
    totals.set(sku, (totals.get(sku) ?? 0) + item.quantity);
  }

  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sku, quantity]) => ({ sku, quantity }));
}

export async function reserveManagementInventory(input: {
  operationId: string;
  reference: string;
  items: ManagementInventoryLine[];
}): Promise<{
  operationId: string;
  status: 'reserved' | 'committed' | 'cancelled' | 'expired';
  duplicate: boolean;
}> {
  const config = managementConfig();
  const result = await managementRpc('reserve_website_inventory', {
    p_business_id: config.businessId,
    p_external_business_id: config.externalBusinessId,
    p_external_branch_id: config.externalBranchId,
    p_operation_id: input.operationId,
    p_reference: input.reference,
    p_items: input.items,
  });
  if (!result || typeof result !== 'object' || !('operationId' in result)
      || !('status' in result) || typeof result.operationId !== 'string') {
    throw new Error('Management returned an invalid reservation response');
  }
  const status = result.status;
  if (!['reserved', 'committed', 'cancelled', 'expired'].includes(String(status))) {
    throw new Error('Management returned an unknown reservation state');
  }
  return {
    operationId: result.operationId,
    status: status as 'reserved' | 'committed' | 'cancelled' | 'expired',
    duplicate: result.duplicate === true,
  };
}

export async function finalizeManagementInventory(input: {
  operationId: string;
  action: 'commit' | 'cancel';
  reference: string;
}): Promise<{ operationId: string; status: 'committed' | 'cancelled' | 'expired'; duplicate: boolean }> {
  const config = managementConfig();
  const result = await managementRpc('finalize_website_inventory', {
    p_business_id: config.businessId,
    p_external_business_id: config.externalBusinessId,
    p_external_branch_id: config.externalBranchId,
    p_operation_id: input.operationId,
    p_action: input.action,
    p_reference: input.reference,
  });
  if (!result || typeof result !== 'object' || !('status' in result)
      || !('operationId' in result) || typeof result.operationId !== 'string') {
    throw new Error('Management returned an invalid finalization response');
  }
  const status = result.status;
  if (input.action === 'commit' && status !== 'committed') {
    throw new Error('Management reservation is no longer valid for order confirmation');
  }
  if (input.action === 'cancel' && status !== 'cancelled' && status !== 'expired') {
    throw new Error('Management reservation could not be cancelled');
  }
  return {
    operationId: result.operationId,
    status: status as 'committed' | 'cancelled' | 'expired',
    duplicate: result.duplicate === true,
  };
}

export async function getManagementReservationStatus(operationId: string) {
  const config = managementConfig();
  return managementRpc('get_website_inventory_reservation_status', {
    p_business_id: config.businessId,
    p_external_business_id: config.externalBusinessId,
    p_external_branch_id: config.externalBranchId,
    p_operation_id: operationId,
  }) as Promise<{
    operationId: string;
    status: 'reserved' | 'committed' | 'cancelled' | 'expired' | 'not_found';
    expiresAt?: string;
  }>;
}

export async function acceptManagementInventoryReturn(input: {
  returnId: string;
  reservationId: string;
  reference: string;
  items: Array<{ sku: string; quantity: number; restockQuantity: number }>;
}) {
  const config = managementConfig();
  return managementRpc('accept_website_inventory_return', {
    p_business_id: config.businessId,
    p_external_business_id: config.externalBusinessId,
    p_external_branch_id: config.externalBranchId,
    p_return_id: input.returnId,
    p_reservation_id: input.reservationId,
    p_reference: input.reference,
    p_items: input.items,
  });
}

export async function expireManagementReservations(limit = 500): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 2000) {
    throw new Error('Invalid reservation expiry batch size');
  }
  const config = managementConfig();
  const result = await managementRpc('expire_website_inventory_reservations', {
    p_business_id: config.businessId,
    p_limit: limit,
  });
  if (typeof result !== 'number') {
    throw new Error('Management returned an invalid reservation expiry result');
  }
  return result;
}

export async function syncManagementProductGallery(websiteProductId: string, images: string[]) {
  const businessId = MANAGEMENT_BUSINESS_ID;
  const { data: profile, error: profileError } = await managementAdmin
    .schema('auraluxe_mgmt')
    .from('website_product_storefront_profiles')
    .select('id')
    .eq('business_id', businessId)
    .eq('website_product_id', websiteProductId)
    .maybeSingle();
  if (profileError) throw new Error('Could not verify the Management storefront profile');
  if (!profile) return { synced: false, reason: 'not_imported' as const };

  const { data, error } = await managementAdmin
    .schema('auraluxe_mgmt')
    .rpc('sync_website_product_gallery', {
      p_business_id: businessId,
      p_website_product_id: websiteProductId,
      p_images: images,
    });
  if (error) throw new Error('Could not sync the shared product gallery to Management');
  return data as { synced: boolean; unchanged?: boolean; galleryReferences?: number };
}

export async function managementInventoryAuthorityEnabled(): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc('website_inventory_authority_enabled');
  if (error) throw new Error('Could not verify the inventory authority setting');
  return data === true;
}

export async function getStorefrontAvailabilityBySku(skus: string[]) {
  const normalized = [...new Set(skus.map((sku) => sku.trim().toLowerCase()).filter(Boolean))];
  let enabled = false;
  try {
    enabled = await managementInventoryAuthorityEnabled();
  } catch (error) {
    console.error('Could not read inventory authority; failing closed', error);
    return { authority: 'management' as const, stockBySku: [] as Array<{ sku: string; available: number }> };
  }
  if (!enabled) return { authority: 'website' as const, stockBySku: [] as Array<{ sku: string; available: number }> };
  if (normalized.length === 0) return { authority: 'management' as const, stockBySku: [] as Array<{ sku: string; available: number }> };

  try {
    const rows = await readManagementStockBySku(normalized);
    return {
      authority: 'management' as const,
      stockBySku: rows.map((row) => ({
        sku: row.sku.trim().toLowerCase(),
        available: row.status === 'available' ? Math.max(0, row.available) : 0,
      })),
    };
  } catch (error) {
    console.error('Management stock read failed; failing closed', error);
    return { authority: 'management' as const, stockBySku: [] as Array<{ sku: string; available: number }> };
  }
}

export async function readManagementStockBySku(skus: string[]) {
  if (!Array.isArray(skus) || skus.length < 1 || skus.length > 500) {
    throw new Error('Invalid inventory lookup request');
  }
  const config = managementConfig();
  return managementRpc('read_website_stock_by_sku', {
    p_business_id: config.businessId,
    p_skus: skus,
  }) as Promise<Array<{
    sku: string;
    status: 'unmapped' | 'inactive' | 'balance_missing' | 'out_of_stock' | 'available';
    on_hand: number;
    reserved: number;
    available: number;
  }>>;
}

export async function registerWebsiteInventoryProof(
  operationId: string,
  sourceType: 'order' | 'pos',
  sourceKey: string,
): Promise<void> {
  const { error } = await supabaseAdmin.rpc('register_website_inventory_proof', {
    _operation_id: operationId,
    _source_type: sourceType,
    _source_key: sourceKey,
  });
  if (error) throw new Error('Could not register Management inventory reservation proof');
}

export async function cancelWebsiteInventoryProof(operationId: string): Promise<void> {
  const { error } = await supabaseAdmin.rpc('cancel_website_inventory_proof', {
    _operation_id: operationId,
  });
  if (error) throw new Error('Could not cancel Management inventory reservation proof');
}

export async function reconcileExpiredCheckoutOrders(): Promise<{
  processed: number;
  cancelledPendingOrders: number;
}> {
  const admin = supabaseAdmin as unknown as {
    rpc: (name: string, args?: Record<string, unknown>) => Promise<{
      data: unknown;
      error: { message: string } | null;
    }>;
  };
  const { data, error } = await admin.rpc('reconcile_expired_management_checkout_orders', {
    p_limit: 500,
  });
  if (error || !data || typeof data !== 'object') {
    throw new Error('Could not reconcile expired Management checkout reservations');
  }
  const result = data as { processed?: unknown; cancelledPendingOrders?: unknown };
  return {
    processed: typeof result.processed === 'number' ? result.processed : 0,
    cancelledPendingOrders: typeof result.cancelledPendingOrders === 'number' ? result.cancelledPendingOrders : 0,
  };
}

export async function deriveInventoryOperationId(key: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`auraluxe:management-inventory:${key}`),
  );
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
