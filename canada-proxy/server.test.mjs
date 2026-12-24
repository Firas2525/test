import { after, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ProxyAgent, fetch } from "undici";
import { createProxyServer } from "./server.js";

const activeServers = [];

after(async () => {
  await Promise.all(activeServers.map(server => server.close(true)));
});

test("proxy authenticates callers and enforces its target allowlist", async () => {
  const upstreamRequests = [];
  const upstream = http.createServer((request, response) => {
    upstreamRequests.push(request.url);
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("proxied");
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));

  const target = `127.0.0.1:${upstream.address().port}`;
  const proxy = createProxyServer({
    port: 0,
    host: "127.0.0.1",
    username: "render-service",
    password: "proxy-secret",
    allowedTargets: [target],
    allowHttp: true
  });
  activeServers.push(proxy);
  await proxy.listen();

  const dispatcher = new ProxyAgent(
    `http://render-service:proxy-secret@127.0.0.1:${proxy.port}`
  );
  const invalidDispatcher = new ProxyAgent(
    `http://render-service:wrong-secret@127.0.0.1:${proxy.port}`
  );
  const restrictedProxy = createProxyServer({
    port: 0,
    host: "127.0.0.1",
    username: "render-service",
    password: "proxy-secret",
    allowedTargets: [],
    allowHttp: true
  });
  activeServers.push(restrictedProxy);
  await restrictedProxy.listen();
  const restrictedDispatcher = new ProxyAgent(
    `http://render-service:proxy-secret@127.0.0.1:${restrictedProxy.port}`
  );
  try {
    const response = await fetch(`http://${target}/health-check`, { dispatcher });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "proxied");
    assert.deepEqual(upstreamRequests, ["/health-check"]);

    let rejectedResponse;
    try {
      rejectedResponse = await fetch(`http://${target}/must-not-pass`, {
        dispatcher: invalidDispatcher
      });
    } catch {
      rejectedResponse = null;
    }
    if (rejectedResponse) assert.equal(rejectedResponse.status, 407);
    assert.deepEqual(upstreamRequests, ["/health-check"]);

    let restrictedResponse;
    try {
      restrictedResponse = await fetch(`http://${target}/blocked`, {
        dispatcher: restrictedDispatcher
      });
    } catch {
      restrictedResponse = null;
    }
    if (restrictedResponse) assert.equal(restrictedResponse.status, 403);
    assert.deepEqual(upstreamRequests, ["/health-check"]);
  } finally {
    await dispatcher.close();
    await invalidDispatcher.close();
    await restrictedDispatcher.close();
    await new Promise((resolve, reject) => {
      upstream.close(error => error ? reject(error) : resolve());
    });
  }
});

test("proxy refuses to start without explicit credentials", () => {
  assert.throws(
    () => createProxyServer({ username: "", password: "" }),
    /PROXY_USER and PROXY_PASS secrets are required/
  );
});
