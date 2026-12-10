import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { Product } from "@/lib/data";

export type PublicSeoProduct = Product & {
  categories: { name: string; slug: string } | null;
};

export const getPublicProductSeo = createServerFn({ method: "GET" })
  .inputValidator((input: unknown) => z.string().trim().min(1).max(180).parse(input))
  .handler(async ({ data: slug }): Promise<PublicSeoProduct | null> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { getStorefrontAvailabilityBySku } = await import("./management-inventory.server");
    const { data, error } = await (supabaseAdmin as any)
      .from("products")
      .select(
        "id,name,name_ne,slug,category_id,price,sale_price,stock,sizes,colors,images,fabric,fabric_ne,description,description_ne,is_new,is_featured,is_bestseller,is_published,created_at,updated_at,meta_title,meta_description,sku,size_chart,low_stock_threshold,model_code,categories(name,slug)",
      )
      .eq("slug", slug)
      .eq("is_published", true)
      .maybeSingle();

    if (error) {
      console.error("[seo] Product metadata lookup failed", error);
      throw new Error("Product metadata is temporarily unavailable");
    }

    if (!data) return null;
    const { data: variants, error: variantsError } = await (supabaseAdmin as any)
      .from("product_variants")
      .select("sku")
      .eq("product_id", data.id);
    if (variantsError) throw new Error("Product availability is temporarily unavailable");
    const skuList = [...new Set((variants ?? []).map((variant: { sku?: string | null }) => variant.sku?.trim().toLowerCase()).filter(Boolean))] as string[];
    const inventory = await getStorefrontAvailabilityBySku(skuList);
    const managedStock = inventory.authority === "management"
      ? inventory.stockBySku.reduce((total, row) => total + row.available, 0)
      : Number(data.stock ?? 0);
    const category = Array.isArray(data.categories) ? data.categories[0] : data.categories;
    return {
      id: data.id,
      name: data.name,
      name_ne: data.name_ne,
      slug: data.slug,
      category_id: data.category_id,
      price: data.price,
      sale_price: data.sale_price,
      stock: managedStock,
      sizes: data.sizes ?? [],
      colors: data.colors ?? [],
      images: data.images ?? [],
      fabric: data.fabric,
      fabric_ne: data.fabric_ne,
      description: data.description,
      description_ne: data.description_ne,
      is_new: data.is_new,
      is_featured: data.is_featured,
      is_bestseller: data.is_bestseller,
      is_published: data.is_published,
      created_at: data.created_at,
      updated_at: data.updated_at,
      meta_title: data.meta_title,
      meta_description: data.meta_description,
      sku: data.sku,
      size_chart: data.size_chart,
      low_stock_threshold: data.low_stock_threshold,
      model_code: data.model_code,
      categories: category?.name && category?.slug
        ? { name: category.name, slug: category.slug }
        : null,
    };
  });


export type PublicSeoCollection = {
  category: {
    id: string;
    name: string;
    name_ne: string | null;
    slug: string;
    description: string | null;
    description_ne: string | null;
    image_url: string | null;
    updated_at: string;
  };
  products: import("@/lib/data").StorefrontProduct[];
};

export const getPublicCollectionSeo = createServerFn({ method: "GET" })
  .inputValidator((input: unknown) => z.string().trim().min(1).max(180).regex(/^[a-z0-9-]+$/i).parse(input))
  .handler(async ({ data: slug }): Promise<PublicSeoCollection | null> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { getStorefrontAvailabilityBySku } = await import("./management-inventory.server");
    const db = supabaseAdmin as any;
    const { data: category, error: categoryError } = await db
      .from("categories")
      .select("id,name,name_ne,slug,description,description_ne,image_url,updated_at,is_active")
      .eq("slug", slug)
      .eq("is_active", true)
      .maybeSingle();

    if (categoryError) {
      console.error("[seo] Collection lookup failed", categoryError);
      throw new Error("Collection metadata is temporarily unavailable");
    }
    if (!category) return null;

    const { data: products, error: productsError } = await db
      .from("products")
      .select("id,name,name_ne,slug,category_id,price,sale_price,stock,sizes,colors,images,fabric,fabric_ne,description,description_ne,is_new,is_featured,is_bestseller,is_published,created_at,product_variants(mrp,sku,product_id)")
      .eq("category_id", category.id)
      .eq("is_published", true)
      .order("created_at", { ascending: false })
      .limit(100);

    if (productsError) {
      console.error("[seo] Collection products lookup failed", productsError);
      throw new Error("Collection products are temporarily unavailable");
    }
    

    const skuList = [...new Set((products ?? []).flatMap((product: any) =>
      (product.product_variants ?? [])
        .map((variant: { sku?: string | null }) => variant.sku?.trim().toLowerCase())
        .filter(Boolean),
    ))] as string[];
    const inventory = await getStorefrontAvailabilityBySku(skuList);
    const stockBySku = new Map(inventory.stockBySku.map((row) => [row.sku, row.available]));

    return {
      category: {
        id: category.id,
        name: category.name,
        name_ne: category.name_ne,
        slug: category.slug,
        description: category.description,
        description_ne: category.description_ne,
        image_url: category.image_url,
        updated_at: category.updated_at,
      },
      products: (products ?? []).map((product: any) => ({
        ...product,
        stock: inventory.authority === "management"
          ? (product.product_variants ?? []).reduce(
              (total: number, variant: { sku?: string | null }) =>
                total + (stockBySku.get(variant.sku?.trim().toLowerCase() ?? "") ?? 0),
              0,
            )
          : product.stock,
        mrp: product.product_variants?.map((variant: { mrp: number | string | null }) => Number(variant.mrp))
          .find((value: number) => Number.isFinite(value) && value > 0) ?? null,
      })) as import("@/lib/data").StorefrontProduct[],
    };
  });


export type PublicLocalBusinessSeo = {
  address: string | null;
  phone: string | null;
  email: string | null;
  storeHours: string | null;
  instagram: string | null;
  facebook: string | null;
  tiktok: string | null;
};

export const getPublicLocalBusinessSeo = createServerFn({ method: "GET" })
  .handler(async (): Promise<PublicLocalBusinessSeo> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const keys = ["address", "phone", "email", "store_hours", "instagram", "facebook", "tiktok"];
    const { data, error } = await (supabaseAdmin as any)
      .from("site_settings")
      .select("key,value")
      .in("key", keys);

    if (error) {
      console.error("[seo] Local business details lookup failed", error);
      return {
        address: null,
        phone: null,
        email: null,
        storeHours: null,
        instagram: null,
        facebook: null,
        tiktok: null,
      };
    }

    const values = new Map<string, string>(
      (data ?? []).filter((row: { key?: unknown; value?: unknown }) =>
        typeof row.key === "string" && typeof row.value === "string"
      ).map((row: { key: string; value: string }) => [row.key, row.value.trim()]),
    );
    const read = (key: string) => values.get(key) || null;

    return {
      address: read("address"),
      phone: read("phone"),
      email: read("email"),
      storeHours: read("store_hours"),
      instagram: read("instagram"),
      facebook: read("facebook"),
      tiktok: read("tiktok"),
    };
  });
