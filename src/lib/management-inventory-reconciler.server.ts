const MANAGEMENT_PROJECT_REF = "vtqrygqprjvlytwjdpov";
const WEBSITE_PROJECT_REF = "jnzqxmsukrmjwonqklna";
const MANAGEMENT_BUSINESS_ID = "c8d01254-6199-4b3b-85b6-88749d5e7118";
const BATCH_SIZE = 500;

type ExpiredOperation = { operation_id: string; source_key: string };
type ReconciliationResult = {
  processed: number;
  cancelledPendingOrders: number;
  tombstonesCreated: number;
  reconciledOperationIds: string[];
  blockedOperationIds: Array<{ operationId: string; reason: string }>;
};

function configuredUrl(raw: string | undefined, projectRef: string): URL {
  if (!raw) throw new Error("A required Supabase URL is missing.");
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.hostname !== `${projectRef}.supabase.co`) {
    throw new Error("Refusing to call an unexpected Supabase project.");
  }
  return url;
}

function serviceKey(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured.`);
  return value;
}

async function rpc<T>(
  base: URL,
  schema: "public" | "auraluxe_mgmt",
  key: string,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(new URL(`/rest/v1/rpc/${name}`, base), {
    method: "POST",
    headers: {
      apikey: key,
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "content-profile": schema,
      "accept-profile": schema,
      "cache-control": "no-store",
    },
    body: JSON.stringify(args),
  });
  if (!response.ok) throw new Error(`${schema} RPC ${name} failed with HTTP ${response.status}.`);
  return await response.json() as T;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export async function runManagementInventoryReconciliation() {
  const managementUrl = configuredUrl(process.env["MANAGEMENT_SUPABASE_URL"], MANAGEMENT_PROJECT_REF);
  const websiteUrl = configuredUrl(process.env["SUPABASE_URL"], WEBSITE_PROJECT_REF);
  const managementKey = serviceKey("MANAGEMENT_SUPABASE_SERVICE_ROLE_KEY");
  const websiteKey = serviceKey("SUPABASE_SERVICE_ROLE_KEY");

  const expiredCount = await rpc<number>(
    managementUrl, "auraluxe_mgmt", managementKey,
    "expire_website_inventory_reservations",
    { p_business_id: MANAGEMENT_BUSINESS_ID, p_limit: BATCH_SIZE },
  );
  if (!Number.isSafeInteger(expiredCount) || expiredCount < 0 || expiredCount > BATCH_SIZE) {
    throw new Error("Management expiry RPC returned an invalid count.");
  }

  const operations = await rpc<ExpiredOperation[]>(
    managementUrl, "auraluxe_mgmt", managementKey,
    "list_expired_website_inventory_reservations",
    { p_business_id: MANAGEMENT_BUSINESS_ID, p_limit: BATCH_SIZE },
  );
  if (!Array.isArray(operations) || operations.length > BATCH_SIZE
      || operations.some((item) => !isUuid(item.operation_id)
        || typeof item.source_key !== "string"
        || item.source_key.length < 1 || item.source_key.length > 160)) {
    throw new Error("Management returned an invalid expired-reservation batch.");
  }

  if (operations.length === 0) {
    return { expiredCount, processed: 0, cancelledPendingOrders: 0, tombstonesCreated: 0, blocked: 0, awaitingReconciliation: 0 };
  }

  const result = await rpc<ReconciliationResult>(
    websiteUrl, "public", websiteKey,
    "reconcile_expired_management_checkout_orders",
    { p_operations: operations },
  );
  if (!result || !Array.isArray(result.reconciledOperationIds)
      || !Array.isArray(result.blockedOperationIds)
      || !Number.isSafeInteger(result.processed)
      || !Number.isSafeInteger(result.cancelledPendingOrders)
      || !Number.isSafeInteger(result.tombstonesCreated)) {
    throw new Error("Website reconciliation RPC returned an invalid result.");
  }

  const requested = new Set(operations.map((item) => item.operation_id));
  const reconciled = [...new Set(result.reconciledOperationIds)];
  const blockedIds = result.blockedOperationIds.map((item) => item?.operationId);
  if (reconciled.length !== result.processed
      || reconciled.some((id) => !isUuid(id) || !requested.has(id))
      || blockedIds.some((id) => !isUuid(id) || !requested.has(id))
      || new Set([...reconciled, ...blockedIds]).size !== operations.length
      || result.blockedOperationIds.some((item) => typeof item.reason !== "string")) {
    throw new Error("Website reconciliation RPC returned an incomplete or unexpected operation result.");
  }

  if (reconciled.length > 0) {
    await rpc<number>(
      managementUrl, "auraluxe_mgmt", managementKey,
      "mark_website_inventory_expiry_reconciled",
      { p_business_id: MANAGEMENT_BUSINESS_ID, p_operation_ids: reconciled },
    );
  }

  const remaining = await rpc<ExpiredOperation[]>(
    managementUrl, "auraluxe_mgmt", managementKey,
    "list_expired_website_inventory_reservations",
    { p_business_id: MANAGEMENT_BUSINESS_ID, p_limit: BATCH_SIZE },
  );

  return {
    expiredCount,
    processed: result.processed,
    cancelledPendingOrders: result.cancelledPendingOrders,
    tombstonesCreated: result.tombstonesCreated,
    blocked: result.blockedOperationIds.length,
    awaitingReconciliation: Array.isArray(remaining) ? remaining.length : -1,
  };
}
