import application from "../.output/server/index.mjs";
import { runManagementInventoryReconciliation } from "../src/lib/management-inventory-reconciler.server";

type WorkerExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};

type ScheduledEvent = {
  cron?: string;
  scheduledTime?: number;
};

/**
 * Cloudflare entrypoint for the Auraluxe Website Worker.
 *
 * Nitro's generated Cloudflare adapter owns HTTP/SSR handling. Keep that
 * handler intact, but explicitly expose the scheduled event at the actual
 * Worker module boundary so Cloudflare Cron reaches reconciliation.
 */
export default {
  fetch(request: Request, env: unknown, ctx: WorkerExecutionContext) {
    return application.fetch(request, env, ctx);
  },

  scheduled(event: ScheduledEvent, _env: unknown, ctx: WorkerExecutionContext) {
    ctx.waitUntil((async () => {
      try {
        const result = await runManagementInventoryReconciliation();
        console.log(JSON.stringify({
          event: "management_inventory_expiry_reconciliation",
          status: "success",
          cron: event.cron ?? null,
          ...result,
          processed_at: new Date().toISOString(),
        }));
      } catch (error) {
        console.error(JSON.stringify({
          event: "management_inventory_expiry_reconciliation",
          status: "error",
          cron: event.cron ?? null,
          message: error instanceof Error ? error.message : "Unknown reconciliation failure",
        }));
        throw error;
      }
    })());
  },
};
