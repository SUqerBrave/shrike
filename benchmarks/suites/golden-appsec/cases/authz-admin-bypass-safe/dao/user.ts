export async function setUserRole(db: any, userId: string, role: string) {
  return db.query('UPDATE users SET role = $2 WHERE id = $1', [userId, role]);
}
