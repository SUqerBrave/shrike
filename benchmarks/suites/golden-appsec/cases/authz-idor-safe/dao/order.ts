export async function findOrderByIdForUser(db: any, orderId: string, userId: string) {
  return db.query(
    'SELECT id, user_id, total_amount, status FROM orders WHERE id = $1 AND user_id = $2',
    [orderId, userId],
  );
}
