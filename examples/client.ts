const BASE_URL = "http://localhost:3000";
const TOKEN = "replace_with_upstash_rest_token";

async function request(endpoint: string, body?: unknown, method: "GET" | "POST" = "POST") {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${TOKEN}`,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  return res.json();
}

async function demo() {
  console.log("=== Upstash-like API Demo ===\n");

  console.log("1. POST / with Redis command array:");
  console.log(await request("/", ["SET", "foo", "bar", "EX", 60]));

  console.log("\n2. GET command using URL path:");
  console.log(await request("/get/foo", undefined, "GET"));

  console.log("\n3. POST /pipeline:");
  console.log(
    await request("/pipeline", [
      ["INCRBY", "counter", 1],
      ["INCRBY", "counter", 3],
      ["GET", "counter"],
    ])
  );

  console.log("\n4. POST /multi-exec:");
  console.log(
    await request("/multi-exec", [
      ["SET", "tx:key", "hello"],
      ["GET", "tx:key"],
    ])
  );
}

demo().catch(console.error);
