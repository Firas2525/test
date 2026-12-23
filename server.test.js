"use strict";

const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { createServer } = require("./server");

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

  const facade = createServer({
    upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}/`,
    upstreamProxyUrl: `http://test-user:test%3Ap%40ss@127.0.0.1:${proxy.address().port}`
  });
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
