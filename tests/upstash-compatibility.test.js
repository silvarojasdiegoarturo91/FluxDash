require("ts-node/register/transpile-only");

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createBearerTokenAuthMiddleware,
  executeUpstashCommand,
  executeUpstashPipeline,
} = require("../src/upstash");

const VALID_TOKEN = "test-rest-token";

function createStore(records) {
  return {
    async findByApiKey(apiKey) {
      return records.get(apiKey) || null;
    },
  };
}

function createReq(headers = {}, body = {}) {
  return { headers, body };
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
      return this;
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

function createMockRedis() {
  const data = new Map();

  async function execute(rawCommand, args) {
    const command = String(rawCommand).toUpperCase();

    if (command === "SET") {
      const key = String(args[0]);
      const value = String(args[1]);
      const flags = args.slice(2).map((arg) => String(arg).toUpperCase());
      const nx = flags.includes("NX");
      if (nx && data.has(key)) return null;
      data.set(key, value);
      return "OK";
    }

    if (command === "GET") {
      const key = String(args[0]);
      return data.has(key) ? data.get(key) : null;
    }

    if (command === "INCR") {
      const key = String(args[0]);
      const current = Number(data.get(key) || "0");
      const next = current + 1;
      data.set(key, String(next));
      return next;
    }

    if (command === "DEL") {
      const key = String(args[0]);
      return data.delete(key) ? 1 : 0;
    }

    if (command === "EXPIRE") {
      const key = String(args[0]);
      return data.has(key) ? 1 : 0;
    }

    if (command === "TTL") {
      const key = String(args[0]);
      return data.has(key) ? -1 : -2;
    }

    throw new Error(`ERR unknown command '${command}'`);
  }

  function createBatch() {
    const commands = [];
    return {
      call(command, ...args) {
        commands.push([command, args]);
        return this;
      },
      async exec() {
        const output = [];
        for (const [command, args] of commands) {
          try {
            const result = await execute(command, args);
            output.push([null, result]);
          } catch (error) {
            output.push([error, null]);
          }
        }
        return output;
      },
    };
  }

  return {
    call(command, ...args) {
      return execute(command, args);
    },
    pipeline() {
      return createBatch();
    },
    multi() {
      return createBatch();
    },
  };
}

function decodeResult(raw) {
  if (typeof raw === "string") {
    if (raw === "OK") return "OK";
    return Buffer.from(raw, "base64").toString("utf8");
  }
  if (Array.isArray(raw)) return raw.map((item) => decodeResult(item));
  return raw;
}

const records = new Map();
records.set(VALID_TOKEN, {
  id: "1",
  clientId: "compat-client",
  apiKey: VALID_TOKEN,
  apiSecret: "unused",
  tokenRole: "full",
  active: true,
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

const store = createStore(records);
const redis = createMockRedis();
const authMiddleware = createBearerTokenAuthMiddleware(store);

async function requestAsUpstashClient(path, token, body) {
  const req = createReq(
    {
      authorization: `Bearer ${token}`,
      "upstash-encoding": "base64",
    },
    body
  );

  const auth = await runMiddleware(authMiddleware, req);
  if (!auth.nextCalled) {
    return { status: auth.res.statusCode, body: auth.res.payload };
  }

  if (path === "/") {
    return executeUpstashCommand(redis, req.body, req.tokenRole, true);
  }

  if (path === "/pipeline") {
    return executeUpstashPipeline(redis, req.body, req.tokenRole, true);
  }

  throw new Error(`Unsupported path in test: ${path}`);
}

test("rejects invalid bearer token", async () => {
  const req = createReq({ authorization: "Bearer wrong-token" }, ["INCR", "pageviews"]);
  const { res, nextCalled } = await runMiddleware(authMiddleware, req);

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.payload, { error: "Unauthorized" });
});

test("executes valid command and returns Upstash result envelope", async () => {
  const response = await requestAsUpstashClient("/", VALID_TOKEN, ["INCR", "pageviews"]);

  assert.equal(response.status, 200);
  assert.equal(response.body.result, 1);
});

test("is compatible with @upstash/redis request/response contract", async () => {
  const setResponse = await requestAsUpstashClient("/", VALID_TOKEN, ["SET", "pageviews:slug", "42"]);
  assert.equal(setResponse.status, 200);
  assert.equal(decodeResult(setResponse.body.result), "OK");

  const getResponse = await requestAsUpstashClient("/", VALID_TOKEN, ["GET", "pageviews:slug"]);
  assert.equal(getResponse.status, 200);
  assert.equal(decodeResult(getResponse.body.result), "42");

  const pipelineResponse = await requestAsUpstashClient("/pipeline", VALID_TOKEN, [
    ["SET", "counter", "1"],
    ["INCR", "counter"],
    ["TTL", "counter"],
  ]);

  assert.equal(pipelineResponse.status, 200);
  assert.equal(Array.isArray(pipelineResponse.body), true);
  assert.equal(pipelineResponse.body.length, 3);
  assert.equal(decodeResult(pipelineResponse.body[0].result), "OK");
  assert.equal(pipelineResponse.body[1].result, 2);
  assert.equal(pipelineResponse.body[2].result, -1);
});
