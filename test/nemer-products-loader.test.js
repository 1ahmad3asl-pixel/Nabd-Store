"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appSource = fs.readFileSync(path.join(__dirname, "..", "js", "app.js"), "utf8");
const start = appSource.indexOf("async function loadProducts(options)");
const end = appSource.indexOf("\nfunction renderProducts()", start);
assert.ok(start >= 0 && end > start, "loadProducts function must exist");
const loader = appSource.slice(start, end);

test("live products timeout remains active until JSON body is parsed", () => {
  assert.match(loader, /response = await fetch[\s\S]*?data = await response\.json\(\);[\s\S]*?finally\s*\{\s*clearTimeout\(timeout\);/);
});

test("malformed JSON and invalid products payload are rejected, not treated as an empty live catalog", () => {
  assert.match(loader, /error instanceof SyntaxError/);
  assert.match(loader, /if \(!Array\.isArray\(data\.products\)\)/);
  assert.match(loader, /state\.products = data\.products;/);
  assert.doesNotMatch(loader, /state\.products = Array\.isArray\(data\.products\) \? data\.products : \[\];/);
});

test("cached structure cannot enable purchases before a valid live products response", () => {
  assert.match(loader, /state\.productsLive = false/);
  assert.match(loader, /state\.productsLive = true/);
  assert.match(appSource, /const purchaseEnabled = available && hasLivePrice/);
});
