const test = require("node:test");
const assert = require("node:assert/strict");

const { getNemerProducts, getNemerProfile, createNemerOrder, checkNemerOrders } = require("../api");

const originalFetch = global.fetch;
const originalEnv = {
  NEMER_PROXY_URL: process.env.NEMER_PROXY_URL,
  NABD_PROXY_SECRET: process.env.NABD_PROXY_SECRET,
  NEMER_API_TOKEN: process.env.NEMER_API_TOKEN
};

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
  process.env.NEMER_PROXY_URL = "https://nabd-nemer-proxy.1ahmad3asl.workers.dev/";
  process.env.NABD_PROXY_SECRET = "test-proxy-secret";
  delete process.env.NEMER_API_TOKEN;
});

test.afterEach(() => {
  global.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("getNemerProducts accepts the documented product array response and uses the Worker", async () => {
  const products = [{ id: 1, name: "Test product" }];
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return mockJsonResponse({ status: "OK", products });
  };

  assert.deepEqual(await getNemerProducts(), products);
  assert.equal(request.url, "https://nabd-nemer-proxy.1ahmad3asl.workers.dev/client/api/products");
  assert.equal(request.options.headers["x-nabd-proxy-secret"], "test-proxy-secret");
  assert.equal(request.options.headers["api-token"], undefined);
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

test("createNemerOrder uses the documented POST product endpoint and JSON parameters through the Worker", async () => {
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return mockJsonResponse({ status: "OK", id: "order-1" });
  };

  const params = { player_id: "player-123", qty: 2, order_uuid: "order-uuid" };
  await createNemerOrder("42", params);

  assert.equal(request.url, "https://nabd-nemer-proxy.1ahmad3asl.workers.dev/client/api/newOrder/42");
  assert.equal(request.options.method, "POST");
  assert.deepEqual(JSON.parse(request.options.body), params);
  assert.equal(request.options.headers["x-nabd-proxy-secret"], "test-proxy-secret");
  assert.equal(request.options.headers["api-token"], undefined);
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
  global.fetch = async (url, options) => {
    requestUrl = url;
    assert.equal(options.headers["x-nabd-proxy-secret"], "test-proxy-secret");
    return mockJsonResponse({ status: "OK", orders: [] });
  };

  await checkNemerOrders(["12345", "ORD-abc-123"]);
  const encoded = new URL(requestUrl).searchParams.get("orders");
  assert.deepEqual(JSON.parse(encoded), [12345, "ORD-abc-123"]);
});

test("Nemer proxy configuration must be present and use HTTPS", async () => {
  delete process.env.NEMER_PROXY_URL;
  await assert.rejects(getNemerProfile(), /NEMER_PROXY_URL is missing/);

  process.env.NEMER_PROXY_URL = "http://example.com";
  await assert.rejects(getNemerProfile(), /must use HTTPS/);
});
