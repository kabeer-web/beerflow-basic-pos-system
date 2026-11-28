import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalUnit, convertUnits, fromBase, toBase } from "./units.ts";

test("canonical unit aliases", () => {
  assert.equal(canonicalUnit("Kilogram"), "kg");
  assert.equal(canonicalUnit("millilitres"), "ml");
  assert.equal(canonicalUnit("pcs"), "pcs");
  assert.equal(canonicalUnit("pkt"), "packet");
});

test("mass and volume conversion", () => {
  assert.equal(convertUnits(1, "kg", "g").qty, 1000);
  assert.equal(convertUnits(500, "g", "kg").qty, 0.5);
  assert.equal(convertUnits(2, "l", "ml").qty, 2000);
  assert.equal(convertUnits(250, "mg", "g").qty, 0.25);
});

test("count conversion", () => {
  assert.equal(convertUnits(1, "dozen", "pcs").qty, 12);
  assert.equal(convertUnits(24, "pcs", "dozen").qty, 2);
});

test("rejects cross-dimension", () => {
  const r = convertUnits(1, "kg", "ml");
  assert.ok(r.error);
  assert.equal(r.qty, 0);
});

test("packet without factor is rejected", () => {
  const r = convertUnits(1, "packet", "pcs");
  assert.ok(r.error);
});

test("packet with packagingFactor converts to pcs", () => {
  const r = convertUnits(2, "packet", "pcs", 12);
  assert.equal(r.error, undefined);
  assert.equal(r.qty, 24);
});

test("toBase / fromBase round-trip kg", () => {
  const base = toBase(1.5, "kg");
  assert.equal(base.baseUnit, "g");
  assert.equal(base.qty, 1500);
  const back = fromBase(base.qty, "kg");
  assert.equal(back.qty, 1.5);
});
