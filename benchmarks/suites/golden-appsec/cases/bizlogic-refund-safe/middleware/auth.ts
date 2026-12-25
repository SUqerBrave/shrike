export function jwtAuth(req: any, res: any, next: () => void) {
  if (!req.user || !req.user.id) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}
