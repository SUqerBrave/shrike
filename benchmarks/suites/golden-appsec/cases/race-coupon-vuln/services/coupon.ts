import { getCouponById, markCouponUsed } from '../dao/coupon';

export async function redeemCoupon(db: any, couponId: string) {
  const coupon = await getCouponById(db, couponId);
  if (!coupon || coupon.used) {
    throw new Error('Coupon already used');
  }
  await markCouponUsed(db, couponId);
  return { appliedAmount: coupon.amount };
}
