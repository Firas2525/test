"use strict";

const http = require("node:http");
const { randomBytes, randomUUID } = require("node:crypto");
const { isIP } = require("node:net");
const { ProxyAgent, fetch } = require("undici");

const API_PREFIX = "/global/api/UserApi/";
const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3001;
const TEST_CURRENCY = "TEST";
const UPSTREAM_TIMEOUT_MS = 15000;
const PROXY_EGRESS_CHECK_URL = "https://api.ipify.org";
const API_ROUTES = new Map([
  ["/api/auth/sign-in", "signIn"],
  ["/api/auth/refresh", "refreshToken"],
  ["/api/players", "registerPlayer"],
  ["/api/players/search", "getPlayersForCurrentAgent"],
  ["/api/players/balance", "getPlayerBalanceById"],
  ["/api/players/deposit", "depositToPlayer"],
  ["/api/players/withdraw", "withdrawFromPlayer"]
]);
const API_ACTIONS = new Set(API_ROUTES.values());

function jsonResponse(response, statusCode, payload, mock = true) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  };
  if (mock) headers["x-test-backend"] = "mock";
  response.writeHead(statusCode, headers);
  response.end(JSON.stringify(mock ? { mock: true, ...payload } : payload));
}

function diagnosticMessage(error) {
  const message = error && typeof error.message === "string" ? error.message : String(error);
  return message.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[credentials-redacted]@");
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let data = "";

    request.on("data", chunk => {
      data += chunk;
      if (Buffer.byteLength(data) > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body is too large"), { statusCode: 413 }));
        request.destroy();
      }
    });

    request.on("end", () => {
      if (!data) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(data));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });

    request.on("error", reject);
  });
}

async function proxyToUpstream(
  request,
  response,
  upstreamBaseUrl,
  action,
  body,
  dispatcher,
  proxyEndpoint
) {
  const upstreamUrl = new URL(`${API_PREFIX.slice(1)}${action}`, upstreamBaseUrl);
  const headers = { "content-type": "application/json" };
  if (request.headers.authorization) {
    headers.authorization = request.headers.authorization;
  }

  try {
    const upstreamResponse = await fetch(upstreamUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
    if (!upstreamResponse.ok) {
      console.error("Upstream returned an error response", {
        upstreamHost: upstreamUrl.host,
        proxy: proxyEndpoint || "direct",
        statusCode: upstreamResponse.status,
        contentType: upstreamResponse.headers.get("content-type"),
        requestId: upstreamResponse.headers.get("x-request-id") ||
          upstreamResponse.headers.get("request-id") ||
          upstreamResponse.headers.get("cf-ray")
      });
    }
    const responseBody = await upstreamResponse.arrayBuffer();
    response.writeHead(upstreamResponse.status, {
      "content-type": upstreamResponse.headers.get("content-type") || "application/json",
      "cache-control": "no-store"
    });
    response.end(Buffer.from(responseBody));
  } catch (error) {
    const timedOut = error.name === "TimeoutError";
    const cause = error.cause;
    console.error("Upstream API request failed", {
      upstreamHost: upstreamUrl.host,
      proxy: proxyEndpoint || "direct",
      name: error.name,
      code: cause && cause.code || error.code || null,
      causeName: cause && cause.name || null,
      message: diagnosticMessage(cause || error)
    });
    jsonResponse(response, timedOut ? 504 : 502, {
      error: timedOut ? "Upstream API timed out" : "Unable to reach upstream API"
    }, false);
  }
}

async function verifyProxyEgress(dispatcher, fetchImplementation = fetch) {
  if (!dispatcher) {
    throw new Error("Cannot verify proxy egress without a configured proxy");
  }

  const response = await fetchImplementation(PROXY_EGRESS_CHECK_URL, {
    dispatcher,
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
  });
  const ip = (await response.text()).trim();
  if (!response.ok || !isIP(ip)) {
    throw new Error(`Proxy egress check returned an invalid response (HTTP ${response.status})`);
  }

  console.log("Outbound proxy egress IP:", ip);
  return ip;
}

function createServer(options = {}) {
  const username = options.username || process.env.TEST_AGENT_USERNAME || "test-agent";
  const password = options.password || process.env.TEST_AGENT_PASSWORD || "local-test-password";
  const configuredUpstream = options.upstreamBaseUrl || process.env.UPSTREAM_API_BASE_URL;
  const upstreamBaseUrl = configuredUpstream ? new URL(configuredUpstream) : null;
  const configuredProxy = options.upstreamProxyUrl ||
    options.canadaProxyUrl ||
    process.env.CANADA_PROXY_URL ||
    process.env.UPSTREAM_PROXY_URL;
  let upstreamProxyUrl;
  let upstreamDispatcher;
  if (configuredProxy) {
    upstreamProxyUrl = new URL(configuredProxy);
    if (upstreamProxyUrl.protocol !== "http:" && upstreamProxyUrl.protocol !== "https:") {
      throw new Error("UPSTREAM_PROXY_URL must use http:// or https://");
    }
    upstreamDispatcher = new ProxyAgent(upstreamProxyUrl);
  }
  if (upstreamBaseUrl && !upstreamBaseUrl.pathname.endsWith("/")) {
    upstreamBaseUrl.pathname += "/";
  }
  const players = new Map();
  const accessTokens = new Map();
  const refreshTokens = new Map();

  function authorize(request) {
    const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || "");
    const token = match && match[1];
    const expiry = token && accessTokens.get(token);

    if (!expiry || expiry <= Date.now()) {
      if (token) accessTokens.delete(token);
      return false;
    }

    return true;
  }

  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      if (upstreamBaseUrl) {
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        });
        response.end(JSON.stringify({ status: "ok", service: "api-facade", mode: "upstream" }));
        return;
      }
      jsonResponse(response, 200, { status: "ok", service: "local-mock" });
      return;
    }

    const facadePath = request.url.split("?")[0];
    const privateAction = API_ROUTES.get(facadePath);
    const legacyAction = request.method === "POST" && request.url.startsWith(API_PREFIX)
      ? request.url.slice(API_PREFIX.length).split("?")[0]
      : null;
    const facadeAction = privateAction || (API_ACTIONS.has(legacyAction) ? legacyAction : null);
    let body;
    let facadeBodyRead = false;
    if (facadeAction) {
      if (request.method !== "POST") {
        jsonResponse(response, 405, { error: "Method not allowed" });
        return;
      }

      try {
        body = await readJson(request);
        facadeBodyRead = true;
      } catch (error) {
        if (!response.destroyed) {
          jsonResponse(response, error.statusCode || 400, { error: error.message });
        }
        return;
      }

      if (upstreamBaseUrl) {
        await proxyToUpstream(
          request,
          response,
          upstreamBaseUrl,
          facadeAction,
          body,
          upstreamDispatcher,
          upstreamProxyUrl && upstreamProxyUrl.origin
        );
        return;
      }
      if (privateAction) request.url = `${API_PREFIX}${facadeAction}`;
    }

    if (request.method !== "POST" || !request.url.startsWith(API_PREFIX)) {
      jsonResponse(response, 404, { error: "Not found" });
      return;
    }

    if (!facadeBodyRead) {
      try {
        body = await readJson(request);
      } catch (error) {
        if (!response.destroyed) {
          jsonResponse(response, error.statusCode || 400, { error: error.message });
        }
        return;
      }
    }

    const action = request.url.slice(API_PREFIX.length);

    if (action === "signIn") {
      if (body.username !== username || body.password !== password) {
        jsonResponse(response, 401, { error: "Invalid test credentials" });
        return;
      }

      const accessToken = `mock_access_${randomBytes(24).toString("hex")}`;
      const refreshToken = `mock_refresh_${randomBytes(24).toString("hex")}`;
      accessTokens.set(accessToken, Date.now() + 60 * 60 * 1000);
      refreshTokens.set(refreshToken, true);
      jsonResponse(response, 200, {
        accessToken,
        refreshToken,
        tokenType: "Bearer",
        expiresIn: 3600
      });
      return;
    }

    if (action === "refreshToken") {
      if (typeof body.refreshToken !== "string" || !refreshTokens.has(body.refreshToken)) {
        jsonResponse(response, 401, { error: "Invalid test refresh token" });
        return;
      }

      refreshTokens.delete(body.refreshToken);
      const accessToken = `mock_access_${randomBytes(24).toString("hex")}`;
      const refreshToken = `mock_refresh_${randomBytes(24).toString("hex")}`;
      accessTokens.set(accessToken, Date.now() + 60 * 60 * 1000);
      refreshTokens.set(refreshToken, true);
      jsonResponse(response, 200, {
        accessToken,
        refreshToken,
        tokenType: "Bearer",
        expiresIn: 3600
      });
      return;
    }

    if (!authorize(request)) {
      jsonResponse(response, 401, { error: "Missing or expired mock access token" });
      return;
    }

    if (action === "registerPlayer") {
      const player = body.player;
      if (!player || typeof player.login !== "string" || !player.login.trim()) {
        jsonResponse(response, 400, { error: "player.login is required" });
        return;
      }

      if ([...players.values()].some(existing => existing.login === player.login)) {
        jsonResponse(response, 409, { error: "Test player already exists" });
        return;
      }

      const created = {
        playerId: randomUUID(),
        login: player.login,
        email: player.email || "",
        balance: 0,
        currencyCode: TEST_CURRENCY
      };
      players.set(created.playerId, created);
      jsonResponse(response, 200, { success: true, player: created });
      return;
    }

    if (action === "getPlayersForCurrentAgent") {
      const filter = body.filter || {};
      const search = filter.userName && filter.userName.value;
      const matches = [...players.values()].filter(player =>
        !search || player.login.toLowerCase().includes(String(search).toLowerCase())
      );
      const start = Number.isInteger(body.start) && body.start >= 0 ? body.start : 0;
      const limit = Number.isInteger(body.limit) && body.limit >= 0 ? body.limit : 20;
      jsonResponse(response, 200, {
        success: true,
        total: matches.length,
        players: matches.slice(start, start + limit)
      });
      return;
    }

    if (action === "getPlayerBalanceById") {
      const player = players.get(body.playerId);
      if (!player) {
        jsonResponse(response, 404, { error: "Test player not found" });
        return;
      }

      jsonResponse(response, 200, {
        success: true,
        playerId: player.playerId,
        balance: player.balance,
        currencyCode: TEST_CURRENCY
      });
      return;
    }

    if (action === "depositToPlayer" || action === "withdrawFromPlayer") {
      const player = players.get(body.playerId);
      const amount = body.amount;
      if (!player) {
        jsonResponse(response, 404, { error: "Test player not found" });
        return;
      }
      if (body.currencyCode !== TEST_CURRENCY || !Number.isFinite(amount) || amount === 0) {
        jsonResponse(response, 400, { error: `Use a non-zero amount and currencyCode "${TEST_CURRENCY}"` });
        return;
      }

      const delta = action === "depositToPlayer" ? amount : amount;
      if ((action === "depositToPlayer" && delta < 0) ||
          (action === "withdrawFromPlayer" && delta >= 0)) {
        jsonResponse(response, 400, {
          error: action === "depositToPlayer"
            ? "Mock deposit amount must be positive"
            : "Mock withdrawal amount must be negative"
        });
        return;
      }
      if (player.balance + delta < 0) {
        jsonResponse(response, 400, { error: "Insufficient mock balance" });
        return;
      }

      player.balance += delta;
      jsonResponse(response, 200, {
        success: true,
        playerId: player.playerId,
        balance: player.balance,
        currencyCode: TEST_CURRENCY
      });
      return;
    }

    jsonResponse(response, 404, { error: "Unknown mock API endpoint" });
  });

  if (upstreamDispatcher) {
    server.on("close", () => {
      upstreamDispatcher.close();
    });
  }

  if (require.main === module && process.env.CANADA_PROXY_VERIFY_EGRESS === "true") {
    server.on("listening", () => {
      verifyProxyEgress(upstreamDispatcher).catch(error => {
        console.error("Proxy egress verification failed", {
          name: error.name,
          code: error.cause && error.cause.code || error.code || null,
          message: diagnosticMessage(error.cause || error)
        });
      });
    });
  }

  return server;
}

if (require.main === module) {
  const host = process.env.HOST || DEFAULT_HOST;
  const port = Number(process.env.PORT || DEFAULT_PORT);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("PORT must be an integer between 1 and 65535");
    process.exitCode = 1;
  } else {
    createServer().listen(port, host, () => {
      if (process.env.UPSTREAM_API_BASE_URL) {
        console.log(`API facade listening at http://${host}:${port}`);
        console.log(`Upstream host: ${new URL(process.env.UPSTREAM_API_BASE_URL).host}`);
        const configuredProxy = process.env.CANADA_PROXY_URL || process.env.UPSTREAM_PROXY_URL;
        if (configuredProxy) {
          const proxyUrl = new URL(configuredProxy);
          const credentialsConfigured = Boolean(proxyUrl.username || proxyUrl.password);
          console.log(
            `Outbound proxy: ${proxyUrl.origin} ` +
            `(credentials: ${credentialsConfigured ? "configured" : "not configured"}).`
          );
          if (process.env.CANADA_PROXY_VERIFY_EGRESS === "true") {
            console.log("Proxy egress IP verification is enabled.");
          }
        } else {
          console.log("Connecting to the configured provider directly.");
        }
      } else {
        console.log(`Local mock backend listening at http://${host}:${port}`);
        console.log("This service does not connect to iChancy and uses TEST currency only.");
      }
    });
  }
}

module.exports = { createServer, verifyProxyEgress };
