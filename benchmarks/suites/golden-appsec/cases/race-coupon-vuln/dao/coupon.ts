export async function getCouponById(db: any, couponId: string) {
  return db.query('SELECT id, used, amount FROM coupons WHERE id = $1', [couponId]);
}

export async function markCouponUsed(db: any, couponId: string) {
  return db.query('UPDATE coupons SET used = true WHERE id = $1', [couponId]);
}
