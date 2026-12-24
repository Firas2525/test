"use strict";

const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { createServer, verifyProxyEgress } = require("./server");

let server;
let baseUrl;
let accessToken;
let playerId;

before(async () => {
  server = createServer({ username: "test-agent", password: "test-password" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
});

async function post(path, body, token) {
  const response = await fetch(`${baseUrl}/global/api/UserApi/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test("health endpoint identifies itself as a mock", async () => {
  const response = await fetch(`${baseUrl}/healthz`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-test-backend"), "mock");
  assert.equal((await response.json()).mock, true);
});

test("mock API supports sign-in, player creation, balance, deposit and withdrawal", async () => {
  const login = await post("signIn", { username: "test-agent", password: "test-password" });
  assert.equal(login.status, 200);
  assert.equal(login.body.mock, true);
  accessToken = login.body.accessToken;

  const registered = await post("registerPlayer", {
    player: { login: "sample-player", email: "sample@example.test" }
  }, accessToken);
  assert.equal(registered.status, 200);
  playerId = registered.body.player.playerId;

  const deposit = await post("depositToPlayer", {
    playerId,
    amount: 25,
    currencyCode: "TEST"
  }, accessToken);
  assert.equal(deposit.status, 200);
  assert.equal(deposit.body.balance, 25);

  const withdrawal = await post("withdrawFromPlayer", {
    playerId,
    amount: -10,
    currencyCode: "TEST"
  }, accessToken);
  assert.equal(withdrawal.status, 200);
  assert.equal(withdrawal.body.balance, 15);

  const balance = await post("getPlayerBalanceById", { playerId }, accessToken);
  assert.equal(balance.status, 200);
  assert.equal(balance.body.balance, 15);
});

test("protected mock API rejects missing authorization", async () => {
  const response = await post("getPlayersForCurrentAgent", {});
  assert.equal(response.status, 401);
});

test("private API routes map to the mock API", async () => {
  const response = await fetch(`${baseUrl}/api/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "test-agent", password: "test-password" })
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).mock, true);
});

test("private API routes forward requests and responses to the configured provider", async () => {
  let upstreamRequest;
  const upstream = http.createServer((request, response) => {
    let data = "";
    request.on("data", chunk => { data += chunk; });
    request.on("end", () => {
      upstreamRequest = {
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body: JSON.parse(data)
      };
      response.writeHead(202, { "content-type": "application/json" });
      response.end(JSON.stringify({ provider: true }));
    });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));

  const proxy = createServer({
    upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}/provider-root`
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));

  try {
    const health = await fetch(`http://127.0.0.1:${proxy.address().port}/healthz`);
    assert.deepEqual(await health.json(), {
      status: "ok",
      service: "api-facade",
      mode: "upstream"
    });

    const login = await fetch(`http://127.0.0.1:${proxy.address().port}/api/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "caller-agent", password: "caller-password" })
    });
    assert.equal(login.status, 202);
    assert.deepEqual(upstreamRequest, {
      method: "POST",
      url: "/provider-root/global/api/UserApi/signIn",
      authorization: undefined,
      body: { username: "caller-agent", password: "caller-password" }
    });

    const response = await fetch(`http://127.0.0.1:${proxy.address().port}/api/players`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer provider-token"
      },
      body: JSON.stringify({ player: { login: "wrapped-player" } })
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { provider: true });
    assert.deepEqual(upstreamRequest, {
      method: "POST",
      url: "/provider-root/global/api/UserApi/registerPlayer",
      authorization: "Bearer provider-token",
      body: { player: { login: "wrapped-player" } }
    });

    const legacyResponse = await fetch(
      `http://127.0.0.1:${proxy.address().port}/global/api/UserApi/getPlayerBalanceById`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer provider-token"
        },
        body: JSON.stringify({ playerId: "provider-player" })
      }
    );
    assert.equal(legacyResponse.status, 202);
    assert.equal(upstreamRequest.url, "/provider-root/global/api/UserApi/getPlayerBalanceById");
  } finally {
    await Promise.all([proxy, upstream].map(instance => new Promise((resolve, reject) => {
      instance.close(error => error ? reject(error) : resolve());
    })));
  }
});

test("configured HTTP proxy carries provider requests", async () => {
  let upstreamRequest;
  const upstream = http.createServer((request, response) => {
    let data = "";
    request.on("data", chunk => { data += chunk; });
    request.on("end", () => {
      upstreamRequest = {
        url: request.url,
        body: JSON.parse(data)
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ routed: true }));
    });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));

  const proxyConnections = [];
  let proxyAuthorization;
  const proxy = http.createServer();
  proxy.on("connect", (request, clientSocket, head) => {
    proxyConnections.push(request.url);
    proxyAuthorization = request.headers["proxy-authorization"];
    const separator = request.url.lastIndexOf(":");
    const hostname = request.url.slice(0, separator);
    const port = Number(request.url.slice(separator + 1));
    const upstreamSocket = net.connect(port, hostname, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    upstreamSocket.on("error", () => clientSocket.destroy());
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));

  let facade;
  const previousUpstreamBaseUrl = process.env.UPSTREAM_API_BASE_URL;
  const previousProxyUrl = process.env.UPSTREAM_PROXY_URL;
  const previousCanadaProxyUrl = process.env.CANADA_PROXY_URL;
  try {
    process.env.UPSTREAM_API_BASE_URL = `http://127.0.0.1:${upstream.address().port}/`;
    process.env.CANADA_PROXY_URL =
      `http://test-user:test%3Ap%40ss@127.0.0.1:${proxy.address().port}`;
    process.env.UPSTREAM_PROXY_URL = "http://127.0.0.1:1";
    facade = createServer();
  } finally {
    if (previousUpstreamBaseUrl === undefined) {
      delete process.env.UPSTREAM_API_BASE_URL;
    } else {
      process.env.UPSTREAM_API_BASE_URL = previousUpstreamBaseUrl;
    }
    if (previousCanadaProxyUrl === undefined) {
      delete process.env.CANADA_PROXY_URL;
    } else {
      process.env.CANADA_PROXY_URL = previousCanadaProxyUrl;
    }
    if (previousProxyUrl === undefined) {
      delete process.env.UPSTREAM_PROXY_URL;
    } else {
      process.env.UPSTREAM_PROXY_URL = previousProxyUrl;
    }
  }
  await new Promise(resolve => facade.listen(0, "127.0.0.1", resolve));

  try {
    const response = await fetch(`http://127.0.0.1:${facade.address().port}/api/players`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ player: { login: "proxied-player" } })
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { routed: true });
    assert.deepEqual(upstreamRequest, {
      url: "/global/api/UserApi/registerPlayer",
      body: { player: { login: "proxied-player" } }
    });
    assert.deepEqual(proxyConnections, [`127.0.0.1:${upstream.address().port}`]);
    assert.equal(
      proxyAuthorization,
      `Basic ${Buffer.from("test-user:test:p@ss").toString("base64")}`
    );
  } finally {
    await new Promise((resolve, reject) => {
      facade.close(error => error ? reject(error) : resolve());
    });
    await Promise.all([proxy, upstream].map(instance => new Promise((resolve, reject) => {
      instance.close(error => error ? reject(error) : resolve());
    })));
  }
});

test("proxy egress check uses the configured dispatcher and validates the returned IP", async () => {
  const dispatcher = {};
  const calls = [];
  const originalConsoleLog = console.log;
  let logged;
  console.log = (...args) => { logged = args; };

  try {
    const ip = await verifyProxyEgress(dispatcher, async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () => "203.0.113.25\n"
      };
    });

    assert.equal(ip, "203.0.113.25");
    assert.equal(calls[0].url, "https://api.ipify.org");
    assert.equal(calls[0].options.dispatcher, dispatcher);
    assert.deepEqual(logged, ["Outbound proxy egress IP:", "203.0.113.25"]);
  } finally {
    console.log = originalConsoleLog;
  }
});

test("proxy connection failures return 502 without reaching the provider", async () => {
  let upstreamRequests = 0;
  const upstream = http.createServer((request, response) => {
    upstreamRequests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ provider: true }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));

  let proxyConnections = 0;
  const proxy = http.createServer();
  proxy.on("connect", (request, socket) => {
    proxyConnections += 1;
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));

  const facade = createServer({
    upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}/`,
    upstreamProxyUrl: `http://test-user:wrong-password@127.0.0.1:${proxy.address().port}`
  });
  await new Promise(resolve => facade.listen(0, "127.0.0.1", resolve));

  const loggedErrors = [];
  const originalConsoleError = console.error;
  try {
    console.error = (...args) => loggedErrors.push(args);
    const response = await fetch(`http://127.0.0.1:${facade.address().port}/api/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "test", password: "1111" })
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      error: "Unable to reach upstream API"
    });
    assert.equal(proxyConnections, 1);
    assert.equal(upstreamRequests, 0);
    assert.equal(loggedErrors.length, 1);
    assert.equal(loggedErrors[0][0], "Upstream API request failed");
    assert.equal(loggedErrors[0][1].proxy, `http://127.0.0.1:${proxy.address().port}`);
    assert.equal(loggedErrors[0][1].upstreamHost, `127.0.0.1:${upstream.address().port}`);
    assert.ok(!JSON.stringify(loggedErrors[0][1]).includes("wrong-password"));
  } finally {
    console.error = originalConsoleError;
    await new Promise((resolve, reject) => {
      facade.close(error => error ? reject(error) : resolve());
    });
    await Promise.all([proxy, upstream].map(instance => new Promise((resolve, reject) => {
      instance.close(error => error ? reject(error) : resolve());
    })));
  }
});

test("provider 403 responses pass through and log safe request details", async () => {
  let upstreamBody;
  const upstream = http.createServer((request, response) => {
    let data = "";
    request.on("data", chunk => { data += chunk; });
    request.on("end", () => {
      upstreamBody = JSON.parse(data);
      response.writeHead(403, {
        "content-type": "application/json",
        "x-request-id": "provider-request-123"
      });
      response.end(JSON.stringify({ error: "Access denied" }));
    });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));

  const facade = createServer({
    upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}/`
  });
  await new Promise(resolve => facade.listen(0, "127.0.0.1", resolve));

  const loggedErrors = [];
  const originalConsoleError = console.error;
  try {
    console.error = (...args) => loggedErrors.push(args);
    const response = await fetch(`http://127.0.0.1:${facade.address().port}/api/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "test-user", password: "test-password" })
    });

    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "Access denied" });
    assert.deepEqual(upstreamBody, {
      username: "test-user",
      password: "test-password"
    });
    assert.equal(loggedErrors.length, 1);
    assert.equal(loggedErrors[0][0], "Upstream returned an error response");
    assert.deepEqual(loggedErrors[0][1], {
      upstreamHost: `127.0.0.1:${upstream.address().port}`,
      proxy: "direct",
      statusCode: 403,
      contentType: "application/json",
      requestId: "provider-request-123"
    });
    assert.ok(!JSON.stringify(loggedErrors[0]).includes("test-password"));
  } finally {
    console.error = originalConsoleError;
    await new Promise((resolve, reject) => {
      facade.close(error => error ? reject(error) : resolve());
    });
    await new Promise((resolve, reject) => {
      upstream.close(error => error ? reject(error) : resolve());
    });
  }
});
