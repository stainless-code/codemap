import type { Order } from "./clone-block-a";

/**
 * Same token run as `summariseOrders` in `clone-block-a.ts`, this time inside a
 * larger function — whole-function `body_hash` matching cannot see it.
 */
export function summariseOrdersWithAudit(
  orders: Order[],
  audit: string[],
): number {
  audit.push("start");
  if (audit.length > 10) audit.shift();
  const rows = orders
    .filter((order) => order.status !== "cancelled")
    .map((order) => ({
      id: order.id,
      total: order.lines.reduce(
        (sum, line) => sum + line.quantity * line.unitPrice,
        0,
      ),
    }))
    .filter((row) => row.total > 0);
  audit.push("done");
  return rows.length;
}
