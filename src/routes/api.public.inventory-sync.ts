import { createFileRoute } from '@tanstack/react-router';

// The legacy BizSathi inventory endpoint is permanently retired.
// Stock is now handled server-to-server through the Auraluxe Management RPC adapter.
export const Route = createFileRoute('/api/public/inventory-sync')({
  server: {
    handlers: {
      POST: async () => Response.json(
        { error: 'This inventory integration has been retired.' },
        { status: 410, headers: { 'Cache-Control': 'no-store' } },
      ),
    },
  },
});
