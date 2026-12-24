import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { Server, RequestError } from "proxy-chain";
import { pathToFileURL } from "node:url";

const DEFAULT_PORT = 8080;
const DEFAULT_ALLOWED_TARGETS = [
  "agents.ichancy.com:443",
  "api.ipify.org:443"
];

function matchesSecret(candidate, expected) {
  if (typeof candidate !== "string" || !expected) return false;
  const candidateBytes = Buffer.from(candidate);
  const expectedBytes = Buffer.from(expected);
  return candidateBytes.length === expectedBytes.length &&
    timingSafeEqual(candidateBytes, expectedBytes);
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return port;
}

export function createProxyServer(options = {}) {
  const username = options.username ?? process.env.PROXY_USER;
  const password = options.password ?? process.env.PROXY_PASS;
  if (!username || !password) {
    throw new Error("PROXY_USER and PROXY_PASS secrets are required");
  }

  const port = options.port ?? parsePort(process.env.PORT || DEFAULT_PORT);
  const allowedTargets = new Set(options.allowedTargets || DEFAULT_ALLOWED_TARGETS);

  return new Server({
    port,
    host: options.host || "0.0.0.0",
    verbose: false,
    prepareRequestFunction: request => {
      if (!matchesSecret(request.username, username) ||
          !matchesSecret(request.password, password)) {
        return {
          requestAuthentication: true,
          failMsg: "Proxy authentication failed"
        };
      }

      const target = `${request.hostname.toLowerCase()}:${request.port}`;
      if ((!options.allowHttp && request.isHttp) || !allowedTargets.has(target)) {
        throw new RequestError("Proxy target is not allowed", 403);
      }

      return {};
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let server;
  try {
    server = createProxyServer();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }

  if (server) {
    server.on("requestFailed", ({ error }) => {
      console.error("Proxy request failed", {
        name: error.name,
        code: error.code || null
      });
    });

    await server.listen();
    console.log("Authenticated Canada egress proxy is listening", {
      port: server.port,
      region: process.env.FLY_REGION || "unknown",
      allowedTargets: DEFAULT_ALLOWED_TARGETS
    });

    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, async () => {
        await server.close(true);
        process.exit(0);
      });
    }
  }
}
