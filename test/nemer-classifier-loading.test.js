"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appSource = fs.readFileSync(path.join(__dirname, "..", "js", "app.js"), "utf8");
const ensureStart = appSource.indexOf("async function ensureNemerCategoryMap()");
const loadStart = appSource.indexOf("async function loadProducts(options)");
const renderStart = appSource.indexOf("\nfunction renderProducts()", loadStart);
assert.ok(ensureStart >= 0 && loadStart > ensureStart && renderStart > loadStart);

const ensureSource = appSource.slice(ensureStart, loadStart);
const loadSource = appSource.slice(loadStart, renderStart);

test("classification map must have the expected structure before it is accepted", () => {
  assert.match(ensureSource, /!config\.parentIdRules/);
  assert.match(ensureSource, /!config\.sectionTopology/);
});

test("products are not fetched or rendered through an incorrect legacy fallback when the map fails", () => {
  const mapGuardEnd = loadSource.indexOf("// اعرض آخر نسخة محفوظة فورًا");
  const mapGuard = loadSource.slice(0, mapGuardEnd);
  assert.match(mapGuard, /if \(!state\.nemerCategoryMap\)/);
  assert.match(mapGuard, /تعذر تحميل خريطة تصنيف المنتجات/);
  assert.match(mapGuard, /لم نعرض المنتجات في أقسام خاطئة/);
  assert.doesNotMatch(mapGuard, /using legacy game matching/i);
  assert.match(mapGuard, /retryProductMap/);
});

test("a successful classification map load clears the previous failure flag", () => {
  assert.match(ensureSource, /state\.nemerCategoryMapFailed = false/);
});
