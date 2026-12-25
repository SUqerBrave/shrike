export async function markOrderRefunded(db: any, orderId: string, amount: number) {
  await db.query('UPDATE orders SET status = $2 WHERE id = $1', [orderId, 'refunded']);
  return db.query('UPDATE wallets SET balance = balance + $2 WHERE order_id = $1', [orderId, amount]);
}
