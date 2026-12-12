import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep the staging and production database RPC contracts independently covered.

const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/integrations/supabase/client.server', () => ({ supabaseAdmin: { rpc: mocks.rpc } }));

import { Route } from './api.public.bizsathi-stock-event';

const SECRET = 'isolated-test-secret-with-more-than-24-chars';
const EVENT = {
  eventId: '11111111-1111-4111-8111-111111111111',
  sourceTable: 'stock_movements',
  sourceId: '22222222-2222-4222-8222-222222222222',
  businessId: 'c0f0ed15-97e4-4859-ac8f-a2d4e81f5b01',
  branchId: '33333333-3333-4333-8333-333333333333',
  sku: 'AL-STOCK-001',
  skuVersion: 1,
  delta: -1,
  managementProductId: '44444444-4444-4444-8444-444444444444',
  managementVariantId: '55555555-5555-4555-8555-555555555555',
  auraluxeProductId: '66666666-6666-4666-8666-666666666666',
  auraluxeVariantId: '77777777-7777-4777-8777-777777777777',
  occurredAt: '2026-11-23T08:00:00.000Z',
};
const handler = (Route as unknown as {
  options: { server: { handlers: { POST: (ctx: { request: Request }) => Promise<Response> } } };
}).options.server.handlers.POST;

function invoke(body: unknown, token: string | null = SECRET) {
  return handler({
    request: new Request('https://auraluxe.test/api/public/bizsathi-stock-event', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
  });
}

beforeEach(() => {
  process.env['WEBSITE_INVENTORY_SYNC_SECRET'] = SECRET;
  mocks.rpc.mockReset().mockResolvedValue({
    data: { eventId: EVENT.eventId, applied: true, duplicate: false },
    error: null,
  });
});
afterEach(() => {
  delete process.env['WEBSITE_INVENTORY_SYNC_SECRET'];
  delete process.env['AURALUXE_STOCK_EVENT_ENV'];
});

describe('BizSathi stock event receiver', () => {
  it('rejects unauthenticated requests before calling the database', async () => {
    const response = await invoke(EVENT, null);
    expect(response.status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('validates the event and applies it through the service-only RPC', async () => {
    const response = await invoke(EVENT);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, result: { applied: true } });
    expect(mocks.rpc).toHaveBeenCalledWith('apply_bizsathi_stock_event', {
      _event_id: EVENT.eventId,
      _source_table: EVENT.sourceTable,
      _source_id: EVENT.sourceId,
      _bizsathi_product_id: EVENT.managementProductId,
      _bizsathi_variant_id: EVENT.managementVariantId,
      _auraluxe_product_id: EVENT.auraluxeProductId,
      _auraluxe_variant_id: EVENT.auraluxeVariantId,
      _sku: EVENT.sku,
      _sku_version: EVENT.skuVersion,
      _delta: EVENT.delta,
      _occurred_at: EVENT.occurredAt,
    });
  });

  it('uses the staging database RPC signature and fixed staging branch identity', async () => {
    process.env['AURALUXE_STOCK_EVENT_ENV'] = 'staging';
    const stagingEvent = {
      ...Object.fromEntries(Object.entries(EVENT).filter(([key]) => key !== 'managementVariantId')),
      branchId: 'e54cc561-313a-44d9-8777-7ef6cd183021',
    };
    const response = await invoke(stagingEvent);
    expect(response.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('apply_bizsathi_stock_event', {
      _event_id: EVENT.eventId,
      _source_table: EVENT.sourceTable,
      _source_id: EVENT.sourceId,
      _business_id: EVENT.businessId,
      _branch_id: 'e54cc561-313a-44d9-8777-7ef6cd183021',
      _management_product_id: EVENT.managementProductId,
      _auraluxe_product_id: EVENT.auraluxeProductId,
      _auraluxe_variant_id: EVENT.auraluxeVariantId,
      _sku: EVENT.sku,
      _sku_version: EVENT.skuVersion,
      _delta: EVENT.delta,
      _occurred_at: EVENT.occurredAt,
    });
  });

  it('rejects staging events from any branch other than the configured staging source', async () => {
    process.env['AURALUXE_STOCK_EVENT_ENV'] = 'staging';
    const stagingEvent = Object.fromEntries(Object.entries(EVENT).filter(([key]) => key !== 'managementVariantId'));
    const response = await invoke({ ...stagingEvent, branchId: '88888888-8888-4888-8888-888888888888' });
    expect(response.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('rejects malformed and unexpected business events', async () => {
    const malformed = await invoke({ ...EVENT, delta: 0 });
    expect(malformed.status).toBe(400);
    const wrongBusiness = await invoke({ ...EVENT, businessId: '88888888-8888-4888-8888-888888888888' });
    expect(wrongBusiness.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('returns a retryable service response without leaking database errors', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'private SQL detail' } });
    const response = await invoke(EVENT);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Stock event service unavailable' });
  });
});
