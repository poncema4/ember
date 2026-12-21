// Shared front door for the two local compatibility proxies (anthropicCompatProxy.ts and
// ollamaCompatProxy.ts). They listen on 127.0.0.1 only, but a web page in the user's browser can
// still send requests there (DNS rebinding, or a plain cross-site POST). So every request must:
//   - name this proxy in its Host header (127.0.0.1:<port> or localhost:<port>),
//   - carry the session token (x-api-key or Authorization: Bearer), always required,
//   - for POST, be Content-Type application/json (a browser cannot send that cross-site without
//     a CORS preflight, which the proxy never answers),
//   - fit in 10 MB.

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const MAX_BODY_BYTES = 10 * 1024 * 1024; // far more than any real chat request needs

export class CompatProxyError extends Error {
  statusCode: number;
  errorType: string;

  constructor(message: string, statusCode = 500, errorType = "api_error") {
    super(message);
    this.name = "CompatProxyError";
    this.statusCode = statusCode;
    this.errorType = errorType;
  }
}

/** The session token: ANTHROPIC_AUTH_TOKEN when set, otherwise a fresh random one. */
export function resolveProxyToken(env: NodeJS.ProcessEnv = process.env): { token: string; generated: boolean } {
  const configured = env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (configured) return { token: configured, generated: false };
  return { token: randomBytes(24).toString("base64url"), generated: true };
}

/** The line printed when a proxy starts. A generated token is shown here, once. */
export function listenMessage(name: string, port: number, detail: string, token: { token: string; generated: boolean }): string {
  const lines = [`${name} listening on http://127.0.0.1:${port} (${detail})`];
  if (token.generated) {
    lines.push(`Session token (send it as x-api-key, or set ANTHROPIC_AUTH_TOKEN to it): ${token.token}`);
  } else {
    lines.push("Session token: the value of ANTHROPIC_AUTH_TOKEN");
  }
  return `${lines.join("\n")}\n`;
}

/** Reject a request whose Host header is not this proxy on 127.0.0.1 or localhost. */
export function assertLocalHost(req: IncomingMessage, port: number): void {
  const host = (req.headers.host ?? "").trim().toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
    throw new CompatProxyError(
      "Request rejected: the Host header must be 127.0.0.1 or localhost with this proxy's port.",
      403,
      "permission_error",
    );
  }
}

export function secureTokenMatch(actual: string, expected: string): boolean {
  if (!actual || !expected) {
    return false;
  }
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return timingSafeEqual(actualBuffer, expectedBuffer);
}

/** Require the session token in x-api-key or Authorization: Bearer. */
export function assertToken(req: IncomingMessage, token: string): void {
  const bearerHeader = req.headers.authorization?.trim() ?? "";
  const apiKeyHeader = req.headers["x-api-key"];
  const bearerToken = bearerHeader.toLowerCase().startsWith("bearer ") ? bearerHeader.slice("bearer ".length).trim() : "";
  const apiKey =
    typeof apiKeyHeader === "string"
      ? apiKeyHeader.trim()
      : Array.isArray(apiKeyHeader)
        ? (apiKeyHeader[0]?.trim() ?? "")
        : "";
  if (secureTokenMatch(bearerToken, token) || secureTokenMatch(apiKey, token)) {
    return;
  }
  throw new CompatProxyError(
    "Local proxy rejected the request because the session token was missing or invalid. Use the token printed when the proxy started.",
    401,
    "authentication_error",
  );
}

/** POST bodies must be declared as JSON. */
export function assertJsonContentType(req: IncomingMessage): void {
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    throw new CompatProxyError("Content-Type must be application/json", 415, "invalid_request_error");
  }
}

/** Read and parse a JSON body, refusing anything over maxBytes with a 413. */
export function readJsonBody(req: NodeJS.ReadableStream & { headers?: IncomingMessage["headers"] }, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const tooLarge = () =>
    new CompatProxyError(`Request body is too large (limit ${Math.round(maxBytes / (1024 * 1024))} MB)`, 413, "request_too_large");
  const declared = Number(req.headers?.["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return Promise.reject(tooLarge());
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      req.removeListener("data", onData);
      fn();
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        // Stop collecting; the caller answers 413 and closes the connection.
        req.pause();
        finish(() => reject(tooLarge()));
        return;
      }
      chunks.push(buf);
    };
    req.on("data", onData);
    req.on("error", (error) => finish(() => reject(error)));
    req.on("end", () =>
      finish(() => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (text.length === 0) {
          reject(new CompatProxyError("Request body is empty", 400, "invalid_request_error"));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new CompatProxyError("Request body is not valid JSON", 400, "invalid_request_error"));
        }
      }),
    );
  });
}

/**
 * Run every check that applies before a route handler: Host always, then (except for the
 * health route) the token, then Content-Type for POST.
 */
export function guardRequest(req: IncomingMessage, opts: { port: number; token: string; pathname: string }): void {
  assertLocalHost(req, opts.port);
  const isHealth = req.method === "GET" && (opts.pathname === "/" || opts.pathname === "/health");
  if (isHealth) return;
  assertToken(req, opts.token);
  if (req.method === "POST") assertJsonContentType(req);
}
