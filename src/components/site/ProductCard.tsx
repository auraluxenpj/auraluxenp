import { useState } from "react";
import { Eye, Heart } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { effectivePrice, hasDiscount, productImage, productImages, type StorefrontProduct } from "@/lib/data";
import { useCart, useMoney } from "@/lib/store";
import { toast } from "sonner";
import { QuickPickDialog } from "@/components/site/QuickPickDialog";
import { localizedContent, useLanguage } from "@/lib/i18n";

const SWATCHES: Record<string, string> = {
  black: "#171717", white: "#ffffff", ivory: "#f3eadb", cream: "#f2ead8",
  beige: "#d8c4a5", brown: "#795548", maroon: "#7b263a", red: "#c62828",
  pink: "#e8a0b4", magenta: "#a00070", purple: "#7b168d", lavender: "#b7a0d2",
  blue: "#315b91", navy: "#172b4d", teal: "#008b8b", green: "#39834a",
  olive: "#777b32", yellow: "#e3c54b", orange: "#d87832", grey: "#929292",
  gray: "#929292", gold: "#c6a04b", silver: "#b8bdc4",
};

function swatchColour(value: string) {
  const normalized = value.trim().toLowerCase();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(normalized)) return normalized;
  return Object.entries(SWATCHES).find(([name]) => normalized.includes(name))?.[1] ?? "#c9c1b8";
}

export function ProductCard({
  product,
  fallbackImage,
}: {
  product: StorefrontProduct;
  fallbackImage?: string;
}) {
  const money = useMoney();
  const { t, language } = useLanguage();
  const displayName = localizedContent(product.name, product.name_ne, language);
  const displayFabric = localizedContent(product.fabric, product.fabric_ne, language);
  const displayProduct = { ...product, name: displayName, fabric: displayFabric };
  const { add, toggleWishlist, isWishlisted } = useCart();
  const price = effectivePrice(product);
  const cardImage = productImages(product)[0] ?? fallbackImage ?? productImage(product);
  const mrp = Number(product.mrp);
  const hasMrp = Number.isFinite(mrp) && mrp > price;
  const discounted = hasMrp || hasDiscount(product);
  const compareAtPrice = hasMrp ? mrp : hasDiscount(product) ? Number(product.price) : null;
  const outOfStock = product.stock <= 0;
  const [picking, setPicking] = useState(false);
  const needsPick = (product.sizes?.length ?? 0) > 1 || (product.colors?.length ?? 0) > 1;
  const badge = product.is_new ? t("newBadge") : product.is_bestseller ? t("bestSellerBadge") : null;
  const discountPercent = compareAtPrice != null ? Math.round((1 - price / compareAtPrice) * 100) : 0;

  const quickAdd = () => {
    add({
      productId: product.id,
      slug: product.slug,
      name: displayName,
      image: cardImage,
      price,
      size: product.sizes?.[0] ?? null,
      color: product.colors?.[0] ?? null,
      quantity: 1,
    });
    toast.success(`${displayName} ${t("addedToBag")}`);
  };

  return (
    <article className="group relative min-w-0">
      <div className="relative overflow-hidden bg-[#f8f5f1]">
        <Link to="/shop/product/$slug" params={{ slug: product.slug }} className="relative block">
          <img
            src={cardImage}
            alt={displayName}
            loading="lazy"
            decoding="async"
            width={1024}
            height={1280}
            className="aspect-[2/3] w-full object-cover transition-transform duration-500 group-hover:scale-[1.025] sm:aspect-[4/5]"
          />
          {badge ? (
            <span className="absolute left-0 top-3 bg-white/90 px-2.5 py-1 text-[9px] font-medium uppercase tracking-[0.16em] text-[#493b36] sm:top-4 sm:px-3 sm:text-[10px]">
              {badge}
            </span>
          ) : null}
          {discounted && !outOfStock ? (
            <span className="absolute left-0 top-12 bg-[#bd666b] px-2.5 py-1 text-[10px] font-medium text-white sm:top-4 sm:px-3 sm:text-xs">
              {discountPercent}% {t("off")}
            </span>
          ) : null}
          {outOfStock ? (
            <span className="absolute left-0 top-3 bg-black/70 px-2.5 py-1 text-[9px] uppercase tracking-[0.16em] text-white">
              {t("soldOut")}
            </span>
          ) : null}
        </Link>
        <button
          type="button"
          onClick={() => toggleWishlist(product.id)}
          aria-label={isWishlisted(product.id) ? "Remove from wishlist" : "Add to wishlist"}
          aria-pressed={isWishlisted(product.id)}
          className="absolute right-2 top-2 z-10 grid size-9 place-items-center rounded-full bg-white/90 text-[#292522] transition hover:bg-white sm:right-3 sm:top-3"
        >
          <Heart className={`size-[18px] ${isWishlisted(product.id) ? "fill-current text-[#a33b50]" : ""}`} />
        </button>
        <Link
          to="/shop/product/$slug"
          params={{ slug: product.slug }}
          aria-label={`View ${displayName}`}
          className="absolute bottom-2 right-2 grid size-9 place-items-center rounded-full bg-white/90 text-[#292522] transition hover:bg-white sm:bottom-3 sm:right-3"
        >
          <Eye className="size-[18px]" />
        </Link>
      </div>

      <div className="px-0.5 pb-3 pt-2.5 sm:pt-3">
        <div className="flex items-start justify-between gap-2">
          <h3 className="line-clamp-2 min-h-[2.5em] flex-1 font-body text-[12px] leading-[1.45] text-[#39332f] sm:text-sm">
            <Link to="/shop/product/$slug" params={{ slug: product.slug }} className="hover:underline">
              {displayName}
            </Link>
          </h3>
        </div>
        <div className="mt-1.5 flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-body text-[13px] font-semibold text-[#26211f] sm:text-sm">{money(price)}</span>
          {discounted ? (
            <>
              <span className="text-[11px] text-[#8b817a] line-through sm:text-xs">{money(compareAtPrice!)}</span>
              <span className="rounded-full bg-[#fce8e8] px-2 py-0.5 text-[9px] font-medium text-[#b33a43] sm:text-[10px]">
                {discountPercent}% OFF
              </span>
            </>
          ) : null}
        </div>
        {(product.colors?.length ?? 0) > 0 ? (
          <div className="mt-2 flex min-h-4 items-center gap-1.5" aria-label={product.colors?.join(", ")}>
            {product.colors?.slice(0, 5).map((colour) => (
              <span
                key={colour}
                title={colour}
                className="size-[15px] rounded-full border border-black/10 ring-1 ring-transparent transition group-hover:ring-black/20"
                style={{ backgroundColor: swatchColour(colour) }}
              />
            ))}
            {(product.colors?.length ?? 0) > 5 ? (
              <span className="text-[9px] text-[#847a73]">+{product.colors!.length - 5}</span>
            ) : null}
          </div>
        ) : displayFabric ? (
          <p className="mt-2 line-clamp-1 text-[9px] uppercase tracking-[0.1em] text-[#82776f]">{displayFabric}</p>
        ) : null}
        <button
          type="button"
          disabled={outOfStock}
          onClick={() => (needsPick ? setPicking(true) : quickAdd())}
          className="mt-2 min-h-9 w-full border border-[#d8ccc2] bg-white px-2 py-2 text-[9px] font-medium uppercase tracking-[0.13em] text-[#493b36] transition hover:border-[#762b3b] hover:bg-[#762b3b] hover:text-white disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10 sm:text-[10px]"
        >
          {outOfStock ? t("soldOut") : needsPick ? t("chooseOptions") : t("addToBag")}
        </button>
      </div>
      <QuickPickDialog product={displayProduct} open={picking} onOpenChange={setPicking} />
    </article>
  );
}
