const test = require("node:test");
const assert = require("node:assert/strict");

const { getNemerProducts, getNemerProfile } = require("../api");

const originalFetch = global.fetch;
const originalToken = process.env.NEMER_API_TOKEN;

function mockJsonResponse(data, options = {}) {
  const text = options.rawText !== undefined ? options.rawText : JSON.stringify(data);
  return {
    ok: options.ok !== undefined ? options.ok : true,
    status: options.status || 200,
    statusText: options.statusText || "OK",
    text: async () => text
  };
}

test.beforeEach(() => {
  process.env.NEMER_API_TOKEN = "test-token";
});

test.afterEach(() => {
  global.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.NEMER_API_TOKEN;
  else process.env.NEMER_API_TOKEN = originalToken;
});

test("getNemerProducts accepts the documented product array response", async () => {
  const products = [{ id: 1, name: "Test product" }];
  global.fetch = async () => mockJsonResponse({ status: "OK", products });

  assert.deepEqual(await getNemerProducts(), products);
});

test("getNemerProducts rejects an unexpected success payload instead of disguising it as an empty catalog", async () => {
  global.fetch = async () => mockJsonResponse({ status: "OK", message: "unexpected shape" });

  await assert.rejects(
    getNemerProducts(),
    /Nemer Card.*(unexpected|products|format|response)/i
  );
});

test("Nemer API rejects malformed JSON on successful HTTP responses", async () => {
  global.fetch = async () => mockJsonResponse(null, { rawText: "<html>proxy error</html>" });

  await assert.rejects(
    getNemerProfile(),
    /Nemer Card.*(JSON|response|format)/i
  );
});

test("Nemer API rejects empty successful HTTP responses", async () => {
  global.fetch = async () => mockJsonResponse(null, { rawText: "" });

  await assert.rejects(
    getNemerProfile(),
    /Nemer Card.*(empty|response)/i
  );
});

test("Nemer API surfaces application-level errors even when HTTP status is 200", async () => {
  global.fetch = async () => mockJsonResponse({
    status: "ERROR",
    message: "Invalid API token"
  });

  await assert.rejects(
    getNemerProfile(),
    /Invalid API token/
  );
});
