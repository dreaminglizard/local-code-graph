export function shippingFee(subtotalCents: number): number {
  return subtotalCents >= 5000 ? 0 : 500;
}
