import assert from "node:assert/strict";
import test from "node:test";
import { createProduct } from "../src/catalog/service.js";

test("createProduct membuat ketersediaan default untuk setiap outlet aktif", async () => {
  const rows = [];
  const prisma = {
    product: {
      async create({ data }) {
        return {
          id: "prod-new",
          name: data.name,
          variants: [{ id: "var-new", name: "Regular", price: { toString: () => "10000" } }],
        };
      },
    },
    outlet: {
      async findMany() {
        return [{ id: "outlet-a" }, { id: "outlet-b" }];
      },
    },
    outletProductAvailability: {
      async createMany({ data }) {
        rows.push(...data);
        return { count: data.length };
      },
    },
  };

  const product = await createProduct(prisma, {
    name: "Teh Baru",
    variants: [{ name: "Regular", price: "10000" }],
    actorUserId: "admin",
  });

  assert.equal(product.id, "prod-new");
  assert.deepEqual(
    rows.map((row) => [row.outletId, row.productId, row.isAvailable, row.updatedById]),
    [
      ["outlet-a", "prod-new", true, "admin"],
      ["outlet-b", "prod-new", true, "admin"],
    ],
  );
});

test("createProduct tanpa actorUserId tidak menulis ketersediaan", async () => {
  let wrote = false;
  const prisma = {
    product: {
      async create({ data }) {
        return {
          id: "prod-new",
          name: data.name,
          variants: [{ id: "var-new", name: "Regular", price: { toString: () => "10000" } }],
        };
      },
    },
    outlet: {
      async findMany() {
        return [{ id: "outlet-a" }];
      },
    },
    outletProductAvailability: {
      async createMany() {
        wrote = true;
        return { count: 0 };
      },
    },
  };

  await createProduct(prisma, { name: "Teh Baru", variants: [{ name: "Regular", price: "10000" }] });
  assert.equal(wrote, false);
});
