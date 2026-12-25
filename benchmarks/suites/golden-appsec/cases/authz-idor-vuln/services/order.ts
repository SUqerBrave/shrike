import { findOrderById } from '../dao/order';

export async function getOrderDetail(db: any, orderId: string) {
  const order = await findOrderById(db, orderId);
  if (!order) {
    throw new Error('Order not found');
  }
  return order;
}
