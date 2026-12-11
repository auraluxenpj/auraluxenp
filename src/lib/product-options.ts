import type { StorefrontProduct } from "./data";

/**
 * Returns the option labels the shopper still has to choose before an item
 * may go into the bag. Products with a single size or colour never require
 * that choice — it is applied automatically.
 */
export function requiredOptionLabels(
  product: StorefrontProduct,
  size: string | null,
  color: string | null,
  sizeOptions: string[] = product.sizes ?? [],
): string[] {
  const missing: string[] = [];
  if (sizeOptions.length > 1 && !size) missing.push("size");
  if ((product.colors?.length ?? 0) > 1 && !color) missing.push("colour");
  return missing;
}
