export async function getCouponByIdForUpdate(tx: any, couponId: string) {
  return tx.query('SELECT id, used, amount FROM coupons WHERE id = $1 FOR UPDATE', [couponId]);
}

export async function markCouponUsed(tx: any, couponId: string) {
  return tx.query('UPDATE coupons SET used = true WHERE id = $1 AND used = false', [couponId]);
}
