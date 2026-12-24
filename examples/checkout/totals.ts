import { shippingFee as delivery } from './shipping.ts';

export function orderTotal(subtotalCents: number): number {
  return subtotalCents + delivery(subtotalCents);
}
