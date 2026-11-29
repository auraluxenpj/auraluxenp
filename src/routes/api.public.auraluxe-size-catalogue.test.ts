import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ range: vi.fn() }));
const chain = vi.hoisted(() => ({
  select: vi.fn(),
  not: vi.fn(),
  order: vi.fn(),
  range: vi.fn(),
}));
vi.mock('@/integrations/supabase/client.server', () => ({
  supabaseAdmin: { from: vi.fn(() => chain) },
}));

import { Route } from './api.public.auraluxe-size-catalogue';

const SECRET = 'isolated-test-secret-with-more-than-24-chars';
const handler = (Route as unknown as { options: { server: { handlers: { GET: (ctx: { request: Request }) => Promise<Response> } } } }).options.server.handlers.GET;
function invoke(token: string | null = SECRET) {
  return handler({ request: new Request('https://auraluxe.test/api/public/auraluxe-size-catalogue', {
    method: 'GET',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }) });
}
beforeEach(() => {
  process.env['WEBSITE_INVENTORY_SYNC_SECRET'] = SECRET;
  chain.select.mockReturnValue(chain);
  chain.not.mockReturnValue(chain);
  chain.order.mockReturnValue(chain);
  chain.range.mockResolvedValue({ data: [
    { id: '11111111-1111-4111-8111-111111111111', sizes: ['S', 'M', 'L'], bizsathi_product_id: '22222222-2222-4222-8222-222222222222' },
    { id: '33333333-3333-4333-8333-333333333333', sizes: [], bizsathi_product_id: '44444444-4444-4444-8444-444444444444' },
  ], error: null });
});
afterEach(() => {
  delete process.env['WEBSITE_INVENTORY_SYNC_SECRET'];
  vi.clearAllMocks();
});

describe('AURALUXE size catalogue feed', () => {
  it('requires the shared service credential', async () => {
    const response = await invoke(null);
    expect(response.status).toBe(401);
    expect(chain.range).not.toHaveBeenCalled();
  });

  it('returns only mapped product IDs and exact size lists', async () => {
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      count: 2,
      items: [
        { product_id: '11111111-1111-4111-8111-111111111111', sizes: ['S', 'M', 'L'] },
        { product_id: '33333333-3333-4333-8333-333333333333', sizes: [] },
      ],
    });
    expect(chain.select).toHaveBeenCalledWith('id,sizes,bizsathi_product_id');
    expect(chain.not).toHaveBeenCalledWith('bizsathi_product_id', 'is', null);
  });

  it('rejects malformed mapped size lists instead of sending partial data', async () => {
    chain.range.mockResolvedValue({ data: [
      { id: '11111111-1111-4111-8111-111111111111', sizes: ['S', ''], bizsathi_product_id: '22222222-2222-4222-8222-222222222222' },
    ], error: null });
    const response = await invoke();
    expect(response.status).toBe(503);
  });
});
