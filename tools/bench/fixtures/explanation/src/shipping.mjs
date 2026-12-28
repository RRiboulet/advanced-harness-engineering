const BASE_FEE = 5;
const FREE_THRESHOLD = 50;

export function shippingFee(weightKg, zone, subtotal) {
  if (subtotal >= FREE_THRESHOLD) return 0;
  const zoneRate = zone === "express" ? 3 : 1;
  return BASE_FEE + weightKg * zoneRate;
}
