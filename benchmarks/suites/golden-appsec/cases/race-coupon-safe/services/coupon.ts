import { getCouponByIdForUpdate, markCouponUsed } from '../dao/coupon';

export async function redeemCoupon(db: any, couponId: string) {
  return db.transaction(async (tx: any) => {
    const coupon = await getCouponByIdForUpdate(tx, couponId);
    if (!coupon || coupon.used) {
      throw new Error('Coupon already used');
    }
    const updated = await markCouponUsed(tx, couponId);
    if (!updated || updated.rowCount !== 1) {
      throw new Error('Coupon redemption conflict');
    }
    return { appliedAmount: coupon.amount };
  });
}
