import { orderTotal } from './totals.ts';

export function submitOrder(subtotalCents: number): number {
  return orderTotal(subtotalCents);
}
