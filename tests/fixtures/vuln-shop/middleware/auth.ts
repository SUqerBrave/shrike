export function jwtAuth(req: { headers: Record<string, string>; user?: { id: string } }, _res: unknown, next: () => void): void {
  const auth = req.headers.authorization;
  if (!auth) throw new Error('Unauthorized');
  req.user = { id: 'user-from-jwt' };
  next();
}
