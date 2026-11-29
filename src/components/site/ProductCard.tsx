import { useState } from "react";
import { Heart } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { effectivePrice, hasDiscount, productImage, productImages, type StorefrontProduct } from "@/lib/data";
import { useCart, useMoney } from "@/lib/store";
import { toast } from "sonner";
import { QuickPickDialog } from "@/components/site/QuickPickDialog";
import { localizedContent, useLanguage } from "@/lib/i18n";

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
  const discounted = hasDiscount(product);
  const outOfStock = product.stock <= 0;
  const [picking, setPicking] = useState(false);

  // When the piece offers more than one size or colour, the shopper must
  // choose them before anything goes into the bag.
  const needsPick = (product.sizes?.length ?? 0) > 1 || (product.colors?.length ?? 0) > 1;

  const badge = product.is_new ? t("newBadge") : product.is_bestseller ? t("bestSellerBadge") : null;
  const discountPercent = discounted
    ? Math.round((1 - price / Number(product.price)) * 100)
    : 0;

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
    <article className="group glass relative rounded-2xl p-2 transition hover:-translate-y-1 sm:rounded-3xl sm:p-3">
      <Link to="/shop/product/$slug" params={{ slug: product.slug }} className="relative block">
        <img
          src={cardImage}
          alt={displayName}
          loading="lazy"
          decoding="async"
          width={1024}
          height={1280}
          className="aspect-[2/3] w-full rounded-xl bg-[#f8f5f1] object-cover p-0 sm:aspect-[4/5] sm:rounded-2xl sm:object-contain sm:p-2"
        />
        {badge ? (
          <span className="absolute left-2 top-2 rounded-full bg-accent/90 px-2 py-0.5 text-[9px] uppercase tracking-[0.18em] text-accent-foreground backdrop-blur sm:left-3 sm:top-3 sm:px-3 sm:py-1 sm:text-[10px]">
            {badge}
          </span>
        ) : null}
        {discounted && !outOfStock ? (
          <span className="absolute right-2 top-2 rounded-full bg-primary px-2.5 py-1 text-[10px] font-semibold tracking-wide text-primary-foreground shadow-sm sm:right-3 sm:top-3 sm:px-3 sm:text-xs">
            {discountPercent}% {t("off")}
          </span>
        ) : null}
        {outOfStock ? (
          <span className="absolute right-2 top-2 rounded-full bg-primary/90 px-2 py-0.5 text-[9px] uppercase tracking-[0.18em] text-primary-foreground sm:right-3 sm:top-3 sm:px-3 sm:py-1 sm:text-[10px]">
            {t("soldOut")}
          </span>
        ) : null}
      </Link>
      <button
        type="button"
        onClick={() => toggleWishlist(product.id)}
        aria-label={isWishlisted(product.id) ? "Remove from wishlist" : "Add to wishlist"}
        aria-pressed={isWishlisted(product.id)}
        className="absolute right-4 top-4 z-10 grid size-9 place-items-center rounded-full bg-white/95 text-[#762b3b] shadow-sm transition hover:scale-105 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#762b3b]"
      >
        <Heart className={`size-[18px] ${isWishlisted(product.id) ? "fill-current" : ""}`} />
      </button>
      <div className="px-1 pb-1 pt-2 sm:px-2 sm:pb-2 sm:pt-4">
        <h3 className="line-clamp-2 min-h-0 font-display text-sm leading-tight sm:min-h-0 sm:text-xl">
          <Link to="/shop/product/$slug" params={{ slug: product.slug }}>
            {displayName}
          </Link>
        </h3>
        <div className="mt-1 flex min-h-0 items-end justify-between gap-2 sm:mt-2 sm:min-h-8">
          <div className="min-w-0">
            <p className="font-display text-base leading-none text-primary sm:text-lg">{money(price)}</p>
            {discounted ? (
              <p className="mt-1 text-[10px] leading-none text-muted-foreground line-through sm:text-xs">
                {money(Number(product.price))}
              </p>
            ) : null}
          </div>
          {discounted ? (
            <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-primary sm:text-xs">
              {t("save")} {discountPercent}%
            </span>
          ) : null}
        </div>
        <p className="mt-2 line-clamp-1 min-h-4 text-[10px] uppercase tracking-[0.1em] text-muted-foreground sm:text-xs">
          {[displayFabric, product.sizes?.join(" ")].filter(Boolean).join(" · ") || t("exploreCollection")}
        </p>
        <button
          type="button"
          disabled={outOfStock}
          onClick={() => (needsPick ? setPicking(true) : quickAdd())}
          className="mt-2 min-h-11 w-full rounded-full border border-brand/30 bg-secondary px-2 py-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-primary backdrop-blur transition group-hover:bg-primary group-hover:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 sm:mt-4 sm:py-3 sm:text-[12px] sm:tracking-[0.18em]"
        >
          {outOfStock ? t("soldOut") : needsPick ? t("chooseOptions") : t("addToBag")}
        </button>
      </div>
      <QuickPickDialog product={displayProduct} open={picking} onOpenChange={setPicking} />
    </article>
  );
}
