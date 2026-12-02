/**
 * Planted exact clone for `clones` (issue #332): the body below is repeated
 * verbatim in `clone-block-b.ts`, wrapped in a larger function there.
 */
export interface OrderLine {
  quantity: number;
  unitPrice: number;
}

export interface Order {
  id: string;
  status: string;
  lines: OrderLine[];
}

export function summariseOrders(orders: Order[]): number {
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
  return rows.length;
}
