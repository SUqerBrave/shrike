import { findOrderForUpdate, markOrderRefunded } from '../dao/order';

export async function processRefund(db: any, orderId: string, userId: string, amount: number) {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Invalid refund amount');
  }
  return db.transaction(async (tx: any) => {
    const order = await findOrderForUpdate(tx, orderId, userId);
    if (!order || order.userId !== userId) {
      throw new Error('Forbidden');
    }
    if (order.status !== 'paid') {
      throw new Error('Order is not eligible for refund');
    }
    if (amount > order.paidAmount) {
      throw new Error('Refund exceeds paid amount');
    }
    const updated = await markOrderRefunded(tx, orderId, userId, amount);
    if (!updated || updated.rowCount !== 1) {
      throw new Error('Refund state conflict');
    }
    return { orderId, refundedAmount: amount };
  });
}
