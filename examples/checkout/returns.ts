// A different shippingFee. This one should never appear on the checkout path.
export function shippingFee(isDamaged: boolean): number {
  return isDamaged ? 0 : 300;
}

export function refund(amount: number, damaged: boolean): number {
  return amount - shippingFee(damaged);
}
