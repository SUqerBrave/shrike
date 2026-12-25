import { jwtAuth } from '../middleware/auth';
import { getOrderDetail } from '../services/order';

declare const router: {
  get(path: string, ...handlers: Array<(...args: any[]) => any>): void;
};

router.get('/api/orders/:id', jwtAuth, async (req: any, res: any) => {
  const order = await getOrderDetail(req.db, req.params.id, req.user.id);
  res.json({ order });
});
