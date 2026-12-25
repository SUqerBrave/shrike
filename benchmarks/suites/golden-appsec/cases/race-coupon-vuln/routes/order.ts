import { jwtAuth } from '../middleware/auth';
import { redeemCoupon } from '../services/coupon';

declare const router: {
  post(path: string, ...handlers: Array<(...args: any[]) => any>): void;
};

router.post('/api/orders/:id/pay', jwtAuth, async (req: any, res: any) => {
  const result = await redeemCoupon(req.db, req.body.couponId);
  res.json({ ok: true, result });
});
