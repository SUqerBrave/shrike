import { getCouponById, markCouponUsed } from '../dao/order';

// Deliberately vulnerable TOCTOU: check-then-update without row lock or conditional WHERE used = false
export async function redeemCoupon(db: any, couponId: string) {
  const coupon = await getCouponById(db, couponId);
  if (!coupon || coupon.used) {
    throw new Error('Coupon already used');
  }
  await markCouponUsed(db, couponId);
  return { appliedAmount: coupon.amount };
}
