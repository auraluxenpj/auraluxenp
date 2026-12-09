import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { acceptOrderReturn, updateOrderStatus } from "@/lib/orders.functions";

export const Route = createFileRoute("/_authenticated/admin/orders")({
  component: Orders,
});

type Status = "pending" | "confirmed" | "processing" | "shipped" | "delivered" | "cancelled" | "returned";
type PayStatus = "unpaid" | "paid" | "refunded";

const STATUS_LABEL: Record<Status, string> = {
  pending: "New",
  confirmed: "Confirmed",
  processing: "Packing",
  shipped: "Dispatched",
  delivered: "Delivered",
  cancelled: "Cancelled",
  returned: "Returned",
};

const PAYMENT_LABEL: Record<string, string> = { cod: "Cash on Delivery (old)", qr: "QR payment", bank_transfer: "Bank transfer" };

async function fetchOrders() {
  const { data, error } = await supabase
    .from("orders")
    .select("*, order_items(id, product_id, product_name, size, color, quantity, unit_price, source_sku, products(stock))")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data;
}
type Order = Awaited<ReturnType<typeof fetchOrders>>[number];

function Orders() {
  const { data: orders = [], isLoading } = useQuery({ queryKey: ["admin", "orders"], queryFn: fetchOrders });
  const authorityQuery = useQuery({
    queryKey: ["inventory-authority"],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("website_inventory_authority_enabled");
      if (error) throw error;
      return data === true;
    },
  });
  const inventoryAuthorityEnabled = authorityQuery.data !== false;
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Status | "all">("all");

  const shown = orders.filter((o) => {
    if (filter !== "all" && o.status !== filter) return false;
    const s = q.trim().toLowerCase();
    if (!s) return true;
    return [o.order_number, o.customer_name, o.customer_phone].some((v) => v?.toLowerCase().includes(s));
  });

  return (
    <div className="space-y-6">
      <h1 className="font-display text-3xl">Orders</h1>
      <p className="text-sm text-muted-foreground">Open an order to confirm it, mark it dispatched with a tracking number, and mark it delivered.</p>
      <div className="flex flex-wrap gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search order no., name or phone" className="min-w-0 flex-1 rounded-full border border-border bg-card px-4 py-2 text-sm" />
        <select value={filter} onChange={(e) => setFilter(e.target.value as Status | "all")} className="rounded-full border border-border bg-card px-4 py-2 text-sm">
          <option value="all">All statuses</option>
          {(Object.keys(STATUS_LABEL) as Status[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
      </div>
      {isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
      {!isLoading && shown.length === 0 ? <p className="text-sm text-muted-foreground">No orders found.</p> : null}
      <ul className="space-y-3">
        {shown.map((o) => <OrderCard key={o.id} o={o} />)}
      </ul>
    </div>
  );
}

function OrderCard({ o }: { o: Order }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [tracking, setTracking] = useState(o.tracking_number ?? "");
  const [busy, setBusy] = useState(false);
  const status = o.status as Status;

  async function update(patch: { status?: Status; payment_status?: PayStatus; tracking_number?: string | null }, msg: string) {
    setBusy(true);
    if (patch.status) {
      try {
        await updateOrderStatus({
          data: {
            orderId: o.id,
            status: patch.status,
            trackingNumber: patch.tracking_number,
          },
        });
      } catch (error) {
        setBusy(false);
        toast.error(error instanceof Error ? error.message : "Order update failed");
        return;
      }
    } else {
      const { error } = await supabase.from("orders").update(patch).eq("id", o.id);
      if (error) {
        setBusy(false);
        toast.error(error.message);
        return;
      }
    }
    setBusy(false);
    toast.success(msg);
    qc.invalidateQueries({ queryKey: ["admin", "orders"] });
  }

  const btn = "rounded-full px-4 py-2 text-sm disabled:opacity-50";
  const done = status === "delivered" || status === "cancelled" || status === "returned";

  return (
    <li className="rounded-2xl border border-border bg-card">
      <button onClick={() => setOpen(!open)} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 p-4 text-left">
        <span className="font-medium">{o.order_number}</span>
        <span className="text-sm text-muted-foreground">{o.customer_name}</span>
        <span className="text-sm">Rs. {Number(o.total).toLocaleString("en-IN")}</span>
        <span className="ml-auto flex gap-2 text-xs">
          <span className="rounded-full bg-secondary px-3 py-1">{STATUS_LABEL[status]}</span>
          <span className={`rounded-full px-3 py-1 ${o.payment_status === "paid" ? "bg-brand text-primary-foreground" : "bg-muted text-muted-foreground"}`}>
            {o.payment_status === "paid" ? "Paid" : o.payment_status === "refunded" ? "Refunded" : "Unpaid"}
          </span>
        </span>
      </button>
      {open ? (
        <div className="space-y-4 border-t border-border p-4 text-sm">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <p className="label-caps text-muted-foreground">Customer</p>
              <p>{o.customer_name}</p>
              <p><a href={`tel:${o.customer_phone}`} className="underline">{o.customer_phone}</a></p>
              {o.customer_email ? <p>{o.customer_email}</p> : null}
              <p className="mt-1">{[o.address, o.city, o.state, o.country].filter(Boolean).join(", ")}</p>
              {o.delivery_notes ? <p className="mt-1 text-muted-foreground">Note: {o.delivery_notes}</p> : null}
            </div>
            <div>
              <p className="label-caps text-muted-foreground">Items</p>
              <ul>
                {o.order_items.map((i) => (
                  <li key={i.id}>{i.quantity} × {i.product_name}{i.size ? ` · ${i.size}` : ""}{i.color ? ` · ${i.color}` : ""} — Rs. {Number(i.unit_price).toLocaleString("en-IN")}</li>
                ))}
              </ul>
              <p className="mt-1 text-muted-foreground">Payment: {PAYMENT_LABEL[o.payment_method] ?? o.payment_method}{o.coupon_code ? ` · Coupon ${o.coupon_code}` : ""}</p>
              <p className="text-muted-foreground">Placed {new Date(o.created_at).toLocaleString()}</p>
            </div>
          </div>

          <div className="space-y-2">
            <p className="label-caps text-muted-foreground">Delivery</p>
            <div className="flex flex-wrap gap-2">
              {status === "pending" ? (
                <button disabled={busy} onClick={() => update({ status: "confirmed" }, "Order confirmed")} className={`${btn} bg-primary text-primary-foreground`}>Confirm order</button>
              ) : null}
              {(status === "pending" || status === "confirmed" || status === "processing") ? (
                <>
                  <input value={tracking} onChange={(e) => setTracking(e.target.value)} placeholder="Tracking no. / courier (optional)" className="min-w-0 flex-1 rounded-full border border-border bg-background px-4 py-2" />
                  <button disabled={busy} onClick={() => update({ status: "shipped", tracking_number: tracking.trim() || null }, "Marked as dispatched")} className={`${btn} bg-primary text-primary-foreground`}>Mark dispatched</button>
                </>
              ) : null}
              {status === "shipped" ? (
                <button disabled={busy} onClick={() => update({ status: "delivered" }, "Marked as delivered")} className={`${btn} bg-primary text-primary-foreground`}>Mark delivered</button>
              ) : null}
              {status === "delivered" ? (o.inventory_operation_id ? <ReturnForm o={o} /> : <button disabled={busy} onClick={() => confirm("Mark this legacy order as returned?") && update({ status: "returned" }, "Marked as returned")} className={`${btn} border border-border`}>Mark returned</button>) : null}
              {!done ? (
                <button disabled={busy} onClick={() => confirm("Cancel this order?") && update({ status: "cancelled" }, "Order cancelled")} className={`${btn} border border-border text-destructive`}>Cancel order</button>
              ) : null}
            </div>
            {o.tracking_number ? <p className="text-muted-foreground">Tracking: {o.tracking_number}</p> : null}
          </div>

          {(status === "cancelled" || status === "returned") ? <Restock o={o} inventoryAuthorityEnabled={inventoryAuthorityEnabled} /> : null}

          <div className="space-y-2">
            <p className="label-caps text-muted-foreground">Payment</p>
            <p className="text-xs text-muted-foreground">Only mark paid after you've checked the money has arrived in your account — a screenshot is not proof.</p>
            <div className="flex flex-wrap gap-2">
              {o.payment_status !== "paid" ? (
                <button disabled={busy} onClick={() => confirm("Confirm you have received this payment in your account?") && update({ payment_status: "paid" }, "Marked as paid")} className={`${btn} border border-border`}>Mark paid</button>
              ) : (
                <button disabled={busy} onClick={() => confirm("Mark this payment as refunded?") && update({ payment_status: "refunded" }, "Marked as refunded")} className={`${btn} border border-border`}>Mark refunded</button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </li>
  );
}


function ReturnForm({ o }: { o: Order }) {
  const qc = useQueryClient();
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [quantities, setQuantities] = useState<Record<string, number>>(() => Object.fromEntries(o.order_items.map((item) => [item.id, 0])));
  const [restock, setRestock] = useState<Record<string, number>>(() => Object.fromEntries(o.order_items.map((item) => [item.id, 0])));

  async function submit() {
    setBusy(true);
    try {
      await acceptOrderReturn({
        data: {
          orderId: o.id,
          items: o.order_items.map((item) => ({
            orderItemId: item.id,
            quantity: quantities[item.id] ?? 0,
            restockQuantity: restock[item.id] ?? 0,
          })),
        },
      });
      toast.success("Return accepted by Auraluxe Management and order marked returned");
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
      setReviewing(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Return could not be accepted");
    } finally {
      setBusy(false);
    }
  }

  if (!reviewing) {
    return <button onClick={() => setReviewing(true)} className="rounded-full border border-border px-4 py-2 text-sm">Review and accept return</button>;
  }

  return (
    <div className="space-y-3 rounded-xl border border-border p-3">
      <p className="text-xs text-muted-foreground">Enter the quantity physically received and how many are sellable. Damaged or unsellable units must have restock quantity 0. Submit all returned lines together; this order supports one accepted return submission.</p>
      <div className="space-y-3">
        {o.order_items.map((item) => {
          const returned = quantities[item.id] ?? 0;
          const restockable = restock[item.id] ?? 0;
          return (
            <div key={item.id} className="grid grid-cols-1 gap-2 border-b border-border pb-3 sm:grid-cols-[minmax(0,1fr)_90px_90px] sm:items-center">
              <div>
                <p className="font-medium">{item.product_name}{item.size ? ` · ${item.size}` : ""}{item.color ? ` · ${item.color}` : ""}</p>
                <p className="text-xs text-muted-foreground">Purchased: {item.quantity} · SKU: {item.source_sku ?? "Not mapped"}</p>
              </div>
              <label className="text-xs text-muted-foreground">Returned
                <input type="number" min={0} max={item.quantity} value={returned}
                  onChange={(event) => {
                    const value = Math.max(0, Math.min(item.quantity, Number(event.target.value) || 0));
                    setQuantities((current) => ({ ...current, [item.id]: value }));
                    setRestock((current) => ({ ...current, [item.id]: Math.min(current[item.id] ?? 0, value) }));
                  }}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-2 py-1 text-sm" />
              </label>
              <label className="text-xs text-muted-foreground">Sellable
                <input type="number" min={0} max={returned} value={restockable}
                  onChange={(event) => setRestock((current) => ({ ...current, [item.id]: Math.max(0, Math.min(returned, Number(event.target.value) || 0)) }))}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-2 py-1 text-sm" />
              </label>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        <button disabled={busy || !o.order_items.some((item) => (quantities[item.id] ?? 0) > 0)} onClick={submit}
          className="rounded-full bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50">
          {busy ? "Submitting…" : "Accept return in BizSathi"}
        </button>
        <button disabled={busy} onClick={() => setReviewing(false)} className="rounded-full border border-border px-4 py-2 text-sm">Cancel</button>
      </div>
    </div>
  );
}

function Restock({ o, inventoryAuthorityEnabled }: { o: Order; inventoryAuthorityEnabled: boolean }) {
  const qc = useQueryClient();
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(o.order_items.map((i) => [i.id, i.quantity])));

  if (o.restocked_at) {
    return <p className="text-sm text-muted-foreground">Items restored to stock on {new Date(o.restocked_at).toLocaleString()}.</p>;
  }
  if (inventoryAuthorityEnabled) {
    return <p className="text-sm text-muted-foreground">BizSathi is the stock authority. Process returned or damaged items in BizSathi; website restocking is disabled.</p>;
  }

  async function save() {
    setBusy(true);
    const items = o.order_items.map((i) => ({ order_item_id: i.id, quantity: qty[i.id] ?? 0 }));
    const { error } = await supabase.rpc("restock_order", { p_order_id: o.id, p_items: items });
    setBusy(false);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success("Stock updated");
    setReviewing(false);
    qc.invalidateQueries({ queryKey: ["admin"] });
  }

  return (
    <div className="space-y-2">
      <p className="label-caps text-muted-foreground">Inventory</p>
      {!reviewing ? (
        <button onClick={() => setReviewing(true)} className="rounded-full border border-border px-4 py-2 text-sm">Restore items to stock</button>
      ) : (
        <div className="space-y-3 rounded-xl border border-border p-3">
          <p className="text-xs text-muted-foreground">Check how many of each item came back in sellable condition. This can only be done once per order.</p>
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr><th className="py-1">Item</th><th>Return</th><th>Stock now</th><th>After</th></tr>
            </thead>
            <tbody>
              {o.order_items.map((i) => {
                const now = i.products?.stock;
                const n = qty[i.id] ?? 0;
                return (
                  <tr key={i.id} className="border-t border-border">
                    <td className="py-2 pr-2">{i.product_name}{i.size ? ` · ${i.size}` : ""}{i.color ? ` · ${i.color}` : ""}</td>
                    <td>
                      <input type="number" min={0} max={i.quantity} value={n} disabled={!i.product_id}
                        onChange={(e) => setQty({ ...qty, [i.id]: Math.max(0, Math.min(i.quantity, Number(e.target.value) || 0)) })}
                        className="w-16 rounded-lg border border-border bg-background px-2 py-1" />
                      <span className="ml-1 text-xs text-muted-foreground">of {i.quantity}</span>
                    </td>
                    <td>{now ?? "—"}</td>
                    <td className="font-medium">{now == null ? "Product deleted" : now + n}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="flex gap-2">
            <button disabled={busy} onClick={save} className="rounded-full bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50">Confirm & update stock</button>
            <button disabled={busy} onClick={() => setReviewing(false)} className="rounded-full border border-border px-4 py-2 text-sm">Back</button>
          </div>
        </div>
      )}
    </div>
  );
}
