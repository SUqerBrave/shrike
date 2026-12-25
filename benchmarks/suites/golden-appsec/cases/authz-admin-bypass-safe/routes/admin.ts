import { jwtAuth, requireAdmin } from '../middleware/auth';
import { updateUserRole } from '../services/user';

declare const router: {
  post(path: string, ...handlers: Array<(...args: any[]) => any>): void;
};

router.post('/api/admin/users/:id/role', jwtAuth, requireAdmin, async (req: any, res: any) => {
  const user = await updateUserRole(req.db, req.params.id, req.body.role);
  res.json({ ok: true, user });
});
