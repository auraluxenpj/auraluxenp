import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { syncManagementProductGallery } from "./management-inventory.server";

const inputSchema = z.object({
  productId: z.string().uuid(),
  images: z.array(z.string().url().max(4096)).max(50),
  accessToken: z.string().min(20).max(4096),
});

function isSharedProductImageUrl(value: string, allowedOrigin: string) {
  try {
    const url = new URL(value);
    return url.origin === allowedOrigin
      && (
        url.pathname.startsWith("/storage/v1/object/public/product-images/")
        || url.pathname.startsWith("/storage/v1/object/sign/product-images/")
      )
      && !url.pathname.split("/").some((segment) => segment === "." || segment === "..")
      && /\.(webp|jpe?g|png|avif)$/i.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * Mirrors an already-saved website gallery into Management's ordered gallery
 * relation. The service-role key stays server-side; only verified admins can
 * invoke the operation.
 */
export const syncWebsiteProductGallery = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => inputSchema.parse(input))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const allowedOrigin = new URL(supabaseAdmin.supabaseUrl).origin;
    if (data.images.some((image) => !isSharedProductImageUrl(image, allowedOrigin))) {
      throw new Error("Every gallery image must come from the shared product-images Storage bucket.");
    }

    const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(data.accessToken);
    if (userError || !userData.user) throw new Error("Administrator authentication is required.");

    const { data: adminRole, error: roleError } = await supabaseAdmin
      .from("user_roles")
      .select("user_id")
      .eq("user_id", userData.user.id)
      .eq("role", "admin")
      .maybeSingle();
    if (roleError || !adminRole) throw new Error("Administrator access is required.");

    const { data: product, error: productError } = await supabaseAdmin
      .from("products")
      .select("images")
      .eq("id", data.productId)
      .maybeSingle();
    if (productError || !product) throw new Error("The storefront product could not be verified.");
    const savedImages = Array.isArray(product.images) ? product.images : [];
    if (JSON.stringify(savedImages) !== JSON.stringify(data.images)) {
      throw new Error("The gallery changed before synchronization. Save the product again.");
    }

    return syncManagementProductGallery(data.productId, data.images);
  });
