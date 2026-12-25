export function formatCny(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '¥0.00';
  return `¥${value.toFixed(2)}`;
}

export function getTopUpDiscount(pkg) {
  if (!pkg) return null;

  const price = Number(pkg.price_cny);
  const originalPrice = Number(pkg.original_price_cny);
  if (!Number.isFinite(price) || !Number.isFinite(originalPrice) || price <= 0 || originalPrice <= price) {
    return null;
  }

  return {
    price,
    originalPrice,
    savings: originalPrice - price,
    badge: String(pkg.badge || '').trim() || '首购专享',
    discountLabel: String(pkg.discount_label || '').trim() || `${((price / originalPrice) * 10).toFixed(1)}折`,
  };
}
