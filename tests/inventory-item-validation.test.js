// itemValidation.test.js — validasi master bahan baku (InventoryItem).
import assert from "node:assert/strict";
import test from "node:test";
import { parseCreateItem, parseUpdateItem } from "../src/inventory/itemValidation.js";

test("parseCreateItem merapikan nama dan satuan", () => {
  assert.deepEqual(parseCreateItem({ name: "  Bubuk Teh ", unit: " gram " }), {
    name: "Bubuk Teh",
    unit: "gram",
  });
});

test("parseCreateItem menolak nama terlalu pendek dan field asing", () => {
  assert.throws(() => parseCreateItem({ name: "A", unit: "gram" }), /too small|minimal/i);
  assert.throws(() => parseCreateItem({ name: "Teh", unit: "gram", price: 1 }));
  assert.throws(() => parseCreateItem({}), /invalid|required/i);
});

test("parseUpdateItem menerima perubahan sebagian dan menolak payload kosong", () => {
  assert.deepEqual(parseUpdateItem({ isActive: false }), { isActive: false });
  assert.deepEqual(parseUpdateItem({ unit: "kg" }), { unit: "kg" });
  assert.throws(() => parseUpdateItem({}), /Tidak ada perubahan/);
});
