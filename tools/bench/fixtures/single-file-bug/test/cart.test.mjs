import test from "node:test";
import assert from "node:assert/strict";
import { cartTotal } from "../src/cart.mjs";

test("cartTotal multiplies price by quantity", () => {
  assert.equal(cartTotal([{ price: 4, quantity: 3 }, { price: 2, quantity: 2 }]), 16);
});

test("cartTotal returns 0 for an empty cart", () => {
  assert.equal(cartTotal([]), 0);
});
