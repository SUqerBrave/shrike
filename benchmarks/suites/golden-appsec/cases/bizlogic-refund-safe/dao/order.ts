export async function findOrderForUpdate(tx: any, orderId: string, userId: string) {
  return tx.query(
    'SELECT id, user_id, status, paid_amount FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE',
    [orderId, userId],
  );
}

export async function markOrderRefunded(tx: any, orderId: string, userId: string, amount: number) {
  const res = await tx.query(
    "UPDATE orders SET status = 'refunded' WHERE id = $1 AND user_id = $2 AND status = 'paid'",
    [orderId, userId],
  );
  if (res.rowCount !== 1) {
    return res;
  }
  await tx.query('UPDATE wallets SET balance = balance + $2 WHERE user_id = $1 FOR UPDATE', [userId, amount]);
  return res;
}
