import { markOrderRefunded } from '../dao/order';

export async function processRefund(db: any, orderId: string, amount: number) {
  await markOrderRefunded(db, orderId, amount);
  return { orderId, refundedAmount: amount };
}
