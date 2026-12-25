import { findOrderByIdForUser } from '../dao/order';

export async function getOrderDetail(db: any, orderId: string, userId: string) {
  const order = await findOrderByIdForUser(db, orderId, userId);
  if (!order || order.userId !== userId) {
    throw new Error('Forbidden');
  }
  return order;
}
