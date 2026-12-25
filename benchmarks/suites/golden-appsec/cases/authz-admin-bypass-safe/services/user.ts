import { setUserRole } from '../dao/user';

export async function updateUserRole(db: any, userId: string, role: string) {
  return setUserRole(db, userId, role);
}
