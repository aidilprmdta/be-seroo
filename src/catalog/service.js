import { Prisma } from "@prisma/client";
import { CatalogAdminError } from "./errors.js";

// outletId undefined = Admin Pusat (semua produk); terisi = Owner Mitra
// (produk global + produk milik outlet itu).
export async function listAdminCatalog(prisma, { outletId } = {}) {
  const productWhere =
    outletId === undefined
      ? {}
      : { OR: [{ outletId: null }, { outletId }] };

  const [products, addOns] = await Promise.all([
    prisma.product.findMany({
      where: productWhere,
      select: {
        id: true,
        name: true,
        description: true,
        category: true,
        imageUrl: true,
        isActive: true,
        outletId: true,
        createdAt: true,
        updatedAt: true,
        variants: {
          select: {
            id: true,
            name: true,
            price: true,
            isActive: true,
          },
          orderBy: { name: "asc" },
        },
      },
      orderBy: { name: "asc" },
    }),
    prisma.addOn.findMany({
      select: {
        id: true,
        name: true,
        price: true,
        isActive: true,
        createdAt: true,
      },
      orderBy: { name: "asc" },
    }),
  ]);

  return {
    products: products.map((product) => ({
      ...product,
      variants: product.variants.map((variant) => ({
        ...variant,
        price: variant.price.toString(),
      })),
    })),
    addOns: addOns.map((addOn) => ({
      ...addOn,
      price: addOn.price.toString(),
    })),
  };
}

export async function createProduct(
  prisma,
  { name, description, category, imageUrl, variants, actorUserId, outletId = null },
) {
  const trimmedName = name?.trim();
  if (!trimmedName) {
    throw new CatalogAdminError("VALIDATION_ERROR", 400, "Nama produk wajib diisi.");
  }

  if (!Array.isArray(variants) || variants.length === 0) {
    throw new CatalogAdminError("VALIDATION_ERROR", 400, "Produk harus memiliki minimal satu varian ukuran/harga.");
  }

  const variantRecords = variants.map((v) => {
    const vName = v.name?.trim();
    if (!vName) {
      throw new CatalogAdminError("VALIDATION_ERROR", 400, "Nama varian wajib diisi.");
    }
    const priceNum = Number(v.price);
    if (isNaN(priceNum) || priceNum < 0) {
      throw new CatalogAdminError("VALIDATION_ERROR", 400, "Harga varian harus berupa angka non-negatif.");
    }
    return {
      name: vName,
      price: new Prisma.Decimal(v.price.toString()),
      isActive: v.isActive !== undefined ? Boolean(v.isActive) : true,
    };
  });

  const created = await prisma.product.create({
    data: {
      name: trimmedName,
      description: description?.trim() || null,
      category: category?.trim() || null,
      imageUrl: imageUrl?.trim() || null,
      isActive: true,
      outletId: outletId || null,
      variants: {
        create: variantRecords,
      },
    },
    include: {
      variants: true,
    },
  });

  // Produk langsung tersedia di outlet terkait. Produk global disemai ke semua
  // outlet aktif; produk milik outlet hanya disemai ke outlet itu. Tanpa baris
  // OutletProductAvailability, POS Crew tidak pernah menampilkan produk ini.
  if (actorUserId && prisma.outletProductAvailability?.createMany && prisma.outlet?.findMany) {
    const outlets = await prisma.outlet.findMany({
      where: created.outletId ? { id: created.outletId } : { isActive: true },
      select: { id: true },
    });
    if (outlets.length > 0) {
      await prisma.outletProductAvailability.createMany({
        data: outlets.map((outlet) => ({
          outletId: outlet.id,
          productId: created.id,
          isAvailable: true,
          updatedById: actorUserId,
        })),
        skipDuplicates: true,
      });
    }
  }

  return {
    ...created,
    variants: created.variants.map((v) => ({
      ...v,
      price: v.price.toString(),
    })),
  };
}

function assertProductScope(product, outletId) {
  if (outletId === undefined) return;
  if (product.outletId !== outletId) {
    throw new CatalogAdminError(
      "FORBIDDEN",
      403,
      "Produk ini milik outlet lain atau produk pusat. Hanya Admin Pusat yang dapat mengubahnya.",
    );
  }
}

export async function updateProduct(prisma, productId, data, { outletId } = {}) {
  const existing = await prisma.product.findUnique({
    where: { id: productId },
  });
  if (!existing) {
    throw new CatalogAdminError("NOT_FOUND", 404, "Produk tidak ditemukan.");
  }
  assertProductScope(existing, outletId);

  const updateData = {};
  if (data.name !== undefined) {
    const trimmed = data.name.trim();
    if (!trimmed) throw new CatalogAdminError("VALIDATION_ERROR", 400, "Nama produk tidak boleh kosong.");
    updateData.name = trimmed;
  }
  if (data.description !== undefined) updateData.description = data.description ? data.description.trim() : null;
  if (data.category !== undefined) updateData.category = data.category ? data.category.trim() : null;
  if (data.imageUrl !== undefined) updateData.imageUrl = data.imageUrl ? data.imageUrl.trim() : null;
  if (data.isActive !== undefined) updateData.isActive = Boolean(data.isActive);

  const updated = await prisma.product.update({
    where: { id: productId },
    data: updateData,
    include: {
      variants: true,
    },
  });

  return {
    ...updated,
    variants: updated.variants.map((v) => ({
      ...v,
      price: v.price.toString(),
    })),
  };
}

export async function createVariant(prisma, { productId, name, price, isActive }, { outletId } = {}) {
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) {
    throw new CatalogAdminError("NOT_FOUND", 404, "Produk tidak ditemukan.");
  }
  assertProductScope(product, outletId);

  const trimmedName = name?.trim();
  if (!trimmedName) {
    throw new CatalogAdminError("VALIDATION_ERROR", 400, "Nama varian wajib diisi.");
  }
  const priceNumber = Number(price);
  if (isNaN(priceNumber) || priceNumber < 0) {
    throw new CatalogAdminError(
      "VALIDATION_ERROR",
      400,
      "Harga varian harus berupa angka non-negatif.",
    );
  }

  const created = await prisma.productVariant.create({
    data: {
      productId,
      name: trimmedName,
      price: new Prisma.Decimal(priceNumber.toString()),
      isActive: isActive !== undefined ? Boolean(isActive) : true,
    },
  });

  return { ...created, price: created.price.toString() };
}

export async function updateVariant(prisma, variantId, data, { outletId } = {}) {
  const existing = await prisma.productVariant.findUnique({
    where: { id: variantId },
    include: { product: { select: { outletId: true } } },
  });
  if (!existing) {
    throw new CatalogAdminError("NOT_FOUND", 404, "Varian produk tidak ditemukan.");
  }
  assertProductScope(existing.product, outletId);

  const updateData = {};
  if (data.name !== undefined) {
    const trimmed = data.name.trim();
    if (!trimmed) throw new CatalogAdminError("VALIDATION_ERROR", 400, "Nama varian tidak boleh kosong.");
    updateData.name = trimmed;
  }
  if (data.price !== undefined) {
    const priceNum = Number(data.price);
    if (isNaN(priceNum) || priceNum < 0) {
      throw new CatalogAdminError("VALIDATION_ERROR", 400, "Harga varian harus berupa angka non-negatif.");
    }
    updateData.price = new Prisma.Decimal(data.price.toString());
  }
  if (data.isActive !== undefined) updateData.isActive = Boolean(data.isActive);

  const updated = await prisma.productVariant.update({
    where: { id: variantId },
    data: updateData,
  });

  return {
    ...updated,
    price: updated.price.toString(),
  };
}

export async function createAddOn(prisma, { name, price }) {
  const trimmedName = name?.trim();
  if (!trimmedName) {
    throw new CatalogAdminError("VALIDATION_ERROR", 400, "Nama add-on wajib diisi.");
  }
  const priceNum = Number(price);
  if (isNaN(priceNum) || priceNum < 0) {
    throw new CatalogAdminError("VALIDATION_ERROR", 400, "Harga add-on harus berupa angka non-negatif.");
  }

  const created = await prisma.addOn.create({
    data: {
      name: trimmedName,
      price: new Prisma.Decimal(price.toString()),
      isActive: true,
    },
  });

  return {
    ...created,
    price: created.price.toString(),
  };
}

export async function updateAddOn(prisma, addOnId, data) {
  const existing = await prisma.addOn.findUnique({
    where: { id: addOnId },
  });
  if (!existing) {
    throw new CatalogAdminError("NOT_FOUND", 404, "Add-on tidak ditemukan.");
  }

  const updateData = {};
  if (data.name !== undefined) {
    const trimmed = data.name.trim();
    if (!trimmed) throw new CatalogAdminError("VALIDATION_ERROR", 400, "Nama add-on tidak boleh kosong.");
    updateData.name = trimmed;
  }
  if (data.price !== undefined) {
    const priceNum = Number(data.price);
    if (isNaN(priceNum) || priceNum < 0) {
      throw new CatalogAdminError("VALIDATION_ERROR", 400, "Harga add-on harus berupa angka non-negatif.");
    }
    updateData.price = new Prisma.Decimal(data.price.toString());
  }
  if (data.isActive !== undefined) updateData.isActive = Boolean(data.isActive);

  const updated = await prisma.addOn.update({
    where: { id: addOnId },
    data: updateData,
  });

  return {
    ...updated,
    price: updated.price.toString(),
  };
}

