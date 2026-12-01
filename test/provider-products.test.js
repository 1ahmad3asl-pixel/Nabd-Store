const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const { getNemerProducts } = require("../api");
const appSource = fs.readFileSync(require.resolve("../js/app.js"), "utf8");
const originalFetch = global.fetch;
const originalToken = process.env.NEMER_API_TOKEN;

function providerResponse(body, options = {}) {
    return {
        ok: options.ok !== undefined ? options.ok : true,
        status: options.status || 200,
        statusText: options.statusText || "OK",
        text: async () => body
    };
}

test.beforeEach(() => {
    process.env.NEMER_API_TOKEN = " test-provider-token ";
});

test.afterEach(() => {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NEMER_API_TOKEN;
    else process.env.NEMER_API_TOKEN = originalToken;
});

test("loads a valid provider products list and trims the configured token", async () => {
    const products = [{ id: 42, name: "Test product", price: "1.25" }];
    let request;
    global.fetch = async (url, options) => {
        request = { url, options };
        return providerResponse(JSON.stringify({ status: "OK", products }));
    };

    assert.deepEqual(await getNemerProducts(), products);
    assert.equal(request.url, "https://nemer-card.com/client/api/products");
    assert.equal(request.options.headers["api-token"], "test-provider-token");
});

test("rejects provider application errors returned with HTTP 200", async () => {
    global.fetch = async () => providerResponse(JSON.stringify({
        status: "ERROR",
        message: "Invalid API token"
    }));

    await assert.rejects(getNemerProducts(), /Invalid API token/);
});

test("rejects malformed and empty successful provider responses", async () => {
    global.fetch = async () => providerResponse("<html>proxy error</html>");
    await assert.rejects(getNemerProducts(), /invalid JSON/i);

    global.fetch = async () => providerResponse("");
    await assert.rejects(getNemerProducts(), /empty response/i);
});

test("rejects an unexpected products envelope instead of presenting an empty catalog", async () => {
    global.fetch = async () => providerResponse(JSON.stringify({ status: "OK", message: "unexpected payload" }));

    await assert.rejects(getNemerProducts(), /unexpected products response format/i);
});

test("client keeps its timeout through JSON parsing and rejects invalid products payloads", () => {
    const start = appSource.indexOf("async function loadProducts(options)");
    const end = appSource.indexOf("\nfunction renderProducts()", start);
    assert.ok(start >= 0 && end > start, "loadProducts function must exist");
    const loader = appSource.slice(start, end);

    assert.match(loader, /response = await fetch[\s\S]*?data = await response\.json\(\);[\s\S]*?finally\s*\{\s*clearTimeout\(timeout\);/);
    assert.match(loader, /if \(!Array\.isArray\(data\.products\)\)[\s\S]*?state\.products = data\.products;/);
    assert.doesNotMatch(loader, /state\.products = Array\.isArray\(data\.products\) \? data\.products : \[\];/);
});
