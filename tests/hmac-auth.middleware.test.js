require("ts-node/register/transpile-only");

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createHmacAuthMiddleware } = require("../src/hmac-auth-middleware");

function sign(secret, ts, body) {
  const bodyString = body && typeof body === "object" && Object.keys(body).length > 0 ? JSON.stringify(body) : "";
  return crypto.createHmac("sha256", secret).update(`${ts}.${bodyString}`).digest("hex");
}

function createReq(headers = {}, body = {}) {
  return {
    headers,
    body,
  };
}

function createRes() {
  return {
    statusCode: 200,
    payload: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.payload = data;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
    },
  };
}

function createStore(record) {
  return {
    async findByApiKey(apiKey) {
      if (!record) return null;
      if (record.apiKey !== apiKey) return null;
      return record;
    },
  };
}

async function runMiddleware(middleware, req) {
  const res = createRes();
  let nextCalled = false;
  await middleware(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled, req };
}

test("accepts valid HMAC credentials and attaches client identity", async () => {
  const now = Date.now().toString();
  const body = { hello: "world" };
  const record = {
    id: "1",
    clientId: "client-123",
    apiKey: "key-123",
    apiSecret: "secret-123",
    active: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const middleware = createHmacAuthMiddleware(createStore(record), { maxSkewMs: 60_000 });
  const req = createReq(
    {
      "x-api-key": record.apiKey,
      "x-ts": now,
      "x-signature": sign(record.apiSecret, now, body),
    },
    body
  );

  const { res, nextCalled } = await runMiddleware(middleware, req);

  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(req.clientId, "client-123");
  assert.equal(req.authApiKey, "key-123");
});

test("rejects request with missing headers", async () => {
  const middleware = createHmacAuthMiddleware(createStore(null), { maxSkewMs: 60_000 });
  const req = createReq({}, {});
  const { res, nextCalled } = await runMiddleware(middleware, req);

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.payload, { error: "Missing auth headers" });
});

test("rejects request with expired timestamp", async () => {
  const ts = (Date.now() - 120_000).toString();
  const body = { k: "v" };
  const record = {
    id: "1",
    clientId: "client-123",
    apiKey: "key-123",
    apiSecret: "secret-123",
    active: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const middleware = createHmacAuthMiddleware(createStore(record), { maxSkewMs: 60_000 });
  const req = createReq(
    {
      "x-api-key": record.apiKey,
      "x-ts": ts,
      "x-signature": sign(record.apiSecret, ts, body),
    },
    body
  );

  const { res, nextCalled } = await runMiddleware(middleware, req);

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.payload, { error: "Timestamp expired" });
});

test("rejects request with bad signature", async () => {
  const ts = Date.now().toString();
  const body = { k: "v" };
  const record = {
    id: "1",
    clientId: "client-123",
    apiKey: "key-123",
    apiSecret: "secret-123",
    active: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const middleware = createHmacAuthMiddleware(createStore(record), { maxSkewMs: 60_000 });
  const req = createReq(
    {
      "x-api-key": record.apiKey,
      "x-ts": ts,
      "x-signature": "wrong-signature",
    },
    body
  );

  const { res, nextCalled } = await runMiddleware(middleware, req);

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.payload, { error: "Bad signature" });
});

test("rejects inactive api key", async () => {
  const ts = Date.now().toString();
  const body = { k: "v" };
  const record = {
    id: "1",
    clientId: "client-123",
    apiKey: "key-123",
    apiSecret: "secret-123",
    active: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const middleware = createHmacAuthMiddleware(createStore(record), { maxSkewMs: 60_000 });
  const req = createReq(
    {
      "x-api-key": record.apiKey,
      "x-ts": ts,
      "x-signature": sign(record.apiSecret, ts, body),
    },
    body
  );

  const { res, nextCalled } = await runMiddleware(middleware, req);

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.payload, { error: "Invalid or inactive api key" });
});

