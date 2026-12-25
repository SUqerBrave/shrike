import { jwtAuth } from '../middleware/auth';
import { processRefund } from '../services/refund';

declare const router: {
  post(path: string, ...handlers: Array<(...args: any[]) => any>): void;
};

router.post('/api/orders/:id/refund', jwtAuth, async (req: any, res: any) => {
  const refund = await processRefund(req.db, req.params.id, req.user.id, req.body.amount);
  res.json({ ok: true, refund });
});
