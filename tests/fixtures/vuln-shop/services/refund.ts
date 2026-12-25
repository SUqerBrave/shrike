// Sibling writer modifying the same `coupons` table
export async function restoreCoupon(db: any, couponId: string) {
  return db.query('UPDATE coupons SET used = false WHERE id = $1', [couponId]);
}
