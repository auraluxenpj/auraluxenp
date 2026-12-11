import { createFileRoute } from "@tanstack/react-router";
import { runManagementInventoryReconciliation } from "@/lib/management-inventory-reconciler.server";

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
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

/** Protected, staging-only manual trigger for the same routine used by Cron. */
export const Route = createFileRoute("/api/public/management-inventory-reconciliation-check")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const expected = process.env["MANAGEMENT_READ_CHECK_SECRET"];
        const header = request.headers.get("authorization") ?? "";
        const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
        if (!expected || expected.length < 24 || !supplied || !equalSecret(expected, supplied)) {
          return json({ ok: false, error: "Unauthorized" }, 401);
        }

        try {
          const result = await runManagementInventoryReconciliation();
          return json({ ok: true, ...result });
        } catch {
          return json({ ok: false, error: "Inventory expiry reconciliation failed closed" }, 502);
        }
      },
    },
  },
});
