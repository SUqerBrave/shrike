export async function findOrderById(db: any, orderId: string) {
  return db.query('SELECT id, user_id, total_amount, status FROM orders WHERE id = $1', [orderId]);
}
