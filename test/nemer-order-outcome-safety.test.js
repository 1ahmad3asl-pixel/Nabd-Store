"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
const orderStart = server.indexOf('app.post("/api/orders"');
const orderEnd = server.indexOf("\nasync function refundWalletAfterFailedOrder", orderStart);
assert.ok(orderStart >= 0 && orderEnd > orderStart, "order route and refund helper must exist");
const orderRoute = server.slice(orderStart, orderEnd);

test("ambiguous Nemer order outcomes remain pending review and are not refunded", () => {
  const unknownOutcome = orderRoute.indexOf("if (error?.outcomeUnknown === true)");
  const refund = orderRoute.indexOf("await refundWalletAfterFailedOrder(reservation);");
  assert.ok(unknownOutcome >= 0, "route must distinguish an unknown provider outcome");
  assert.ok(refund > unknownOutcome, "refund must only happen after the unknown-outcome branch");
  const branch = orderRoute.slice(unknownOutcome, refund);
  assert.match(branch, /status='pending_review'/);
  assert.match(branch, /return res\.status\(202\)/);
  assert.match(branch, /يرجى عدم إعادة إرساله/);
  assert.doesNotMatch(branch, /refundWalletAfterFailedOrder/);
});

test("order status checks never send local pending-review IDs to Nemer", () => {
  const checkStart = server.indexOf('app.get("/api/orders/check"');
  const checkEnd = server.indexOf("\n/* =========================", checkStart);
  const checkRoute = server.slice(checkStart, checkEnd);
  assert.match(checkRoute, /status.*pending_review/);
  assert.match(checkRoute, /hasPendingReview/);
  assert.match(checkRoute, /لا تعِد إرسال الطلب/);
});
test("a Nemer response that cannot be persisted is returned as pending review, never as a retryable failure", () => {
  const persistStart = orderRoute.indexOf("const externalOrderId =");
  const persistEnd = orderRoute.indexOf("if (!failed) {", persistStart);
  const persistence = orderRoute.slice(persistStart, persistEnd);
  assert.match(persistence, /Could not persist Nemer order response/);
  assert.match(persistence, /status: "pending_review"/);
  assert.match(persistence, /return res\.status\(202\)/);
  assert.match(persistence, /يرجى عدم إعادة إرساله/);
  assert.doesNotMatch(persistence, /refundWalletAfterFailedOrder/);
});

test("non-critical order-count bookkeeping cannot turn a persisted provider response into an order failure", () => {
  const counterStart = orderRoute.indexOf("Order count update failed:");
  assert.ok(counterStart >= 0, "order count update must log and absorb bookkeeping errors");
  const counterSection = orderRoute.slice(counterStart - 220, counterStart + 100);
  assert.match(counterSection, /\.catch\(counterError/);
});


test("failed-order refunds lock the order and are idempotent", () => {
  const helperStart = server.indexOf("\nasync function refundWalletAfterFailedOrder");
  const helperEnd = server.indexOf('\napp.get("/api/orders/check"', helperStart);
  const helper = server.slice(helperStart, helperEnd);
  assert.match(helper, /SELECT id,customer_id,status FROM orders WHERE id=\$1 FOR UPDATE/);
  assert.match(helper, /status.*failed/);
  assert.match(helper, /status.*processing/);
  assert.match(helper, /SELECT id FROM transactions WHERE type='refund'.*reference_id=\$1/);
  assert.match(helper, /UPDATE orders SET status='failed'/);
  assert.match(helper, /return withTransaction/);
});

test("automatic refund failures remain pending review and never invite a customer retry", () => {
  assert.match(orderRoute, /Nemer rejected order but automatic refund failed/);
  assert.match(orderRoute, /Nemer returned a rejected order but automatic refund failed/);
  assert.match(orderRoute, /refund_pending: true/);
  assert.match(orderRoute, /return res\\.status\\(202\\)/);
  assert.match(orderRoute, /يرجى عدم إعادة إرساله/);
});
