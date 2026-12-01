const test = require("node:test");
const assert = require("node:assert/strict");

const { getNemerProducts, getNemerProfile, createNemerOrder, checkNemerOrders } = require("../api");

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

test("createNemerOrder uses the documented POST product endpoint and JSON parameters", async () => {
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return mockJsonResponse({ status: "OK", id: "order-1" });
  };

  const params = { player_id: "player-123", qty: 2, order_uuid: "order-uuid" };
  await createNemerOrder("42", params);

  assert.equal(request.url, "https://nemer-card.com/client/api/newOrder/42");
  assert.equal(request.options.method, "POST");
  assert.deepEqual(JSON.parse(request.options.body), params);
  assert.equal(request.options.headers["api-token"], "test-token");
});

test("Nemer network failure is marked as an unknown order outcome", async () => {
  global.fetch = async () => { throw new Error("socket disconnected"); };

  await assert.rejects(createNemerOrder("42", { player_id: "player-123" }), error => {
    assert.equal(error.outcomeUnknown, true);
    return /network error/i.test(error.message);
  });
});

test("Nemer HTTP 5xx is marked unknown because the provider may have processed the order", async () => {
  global.fetch = async () => mockJsonResponse(
    { message: "upstream failure" },
    { ok: false, status: 502, statusText: "Bad Gateway" }
  );

  await assert.rejects(createNemerOrder("42", {}), error => {
    assert.equal(error.outcomeUnknown, true);
    return /HTTP 502/.test(error.message);
  });
});

test("Nemer explicit HTTP 4xx rejection is not marked as an unknown outcome", async () => {
  global.fetch = async () => mockJsonResponse(
    { message: "invalid product" },
    { ok: false, status: 400, statusText: "Bad Request" }
  );

  await assert.rejects(createNemerOrder("42", {}), error => {
    assert.equal(error.outcomeUnknown, undefined);
    return /HTTP 400/.test(error.message);
  });
});

test("malformed successful Nemer response is marked as an unknown order outcome", async () => {
  global.fetch = async () => mockJsonResponse(null, { rawText: "not-json" });

  await assert.rejects(createNemerOrder("42", {}), error => {
    assert.equal(error.outcomeUnknown, true);
    return /invalid JSON/i.test(error.message);
  });
});

test("checkNemerOrders serializes numeric and string provider IDs as valid JSON", async () => {
  let requestUrl = "";
  global.fetch = async (url) => {
    requestUrl = url;
    return mockJsonResponse({ status: "OK", orders: [] });
  };

  await checkNemerOrders(["12345", "ORD-abc-123"]);
  const encoded = new URL(requestUrl).searchParams.get("orders");
  assert.deepEqual(JSON.parse(encoded), [12345, "ORD-abc-123"]);
});
