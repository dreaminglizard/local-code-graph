import { submitOrder } from './checkout.ts';

export function checkFreeShippingBoundary(): void {
  if (submitOrder(4999) !== 5499) throw new Error('Expected a delivery charge below $50');
  if (submitOrder(5000) !== 5000) throw new Error('Expected free shipping at $50');
}

checkFreeShippingBoundary();
