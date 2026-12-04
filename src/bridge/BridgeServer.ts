import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type DiscoveryInfo, removeDiscoveryFile, writeDiscoveryFile } from './discovery';

/** Requests bodies larger than this are refused with 413. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** How long a client may take to send a whole request (headers and body). */
export const REQUEST_TIMEOUT_MS = 10_000;

/** The HTTP methods a route can be registered for. */
export type BridgeMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** What a route handler gets besides the body. */
export interface BridgeRequest {
  method: BridgeMethod;
  /** The path without the query string, e.g. `/health`. */
  path: string;
  /** The query string, parsed. */
  query: URLSearchParams;
  /** The request headers, names lower-cased (as node gives them). Step 14's MCP endpoint reads `mcp-session-id` here. */
  headers: http.IncomingHttpHeaders;
}

/**
 * A route handler. `body` is the parsed JSON body, or undefined when the request had none
 * (always for GET). It returns a JSON-serialisable result (sent with status 200), or a
 * BridgeResponse for another status or extra headers, or throws:
 *  - a BridgeError to answer with its status and message (e.g. 400 for a bad field),
 *  - anything else to answer 500 "Internal error" (the details go to `onError`, never to the client).
 */
export type RouteHandler = (body: unknown, request: BridgeRequest) => unknown;

/** Thrown by a handler to answer with a given status and a short message: `{ "error": message }`. */
export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

/**
 * Returned by a handler that needs a status other than 200 or extra headers, e.g. 202 with
 * no body for an MCP notification, or an `Mcp-Session-Id` header. `body` undefined sends no body.
 */
export class BridgeResponse {
  constructor(
    readonly status: number,
    readonly body?: unknown,
    readonly headers: Record<string, string> = {},
  ) {}
}

/** Settings for a bridge. */
export interface BridgeOptions {
  /** The workspace folder this window serves; reported by /health and keys the discovery file. */
  folder: string;
  /** The extension's version, reported by /health. */
  version: string;
  /**
   * The `bridges` folder for the discovery file (see discovery.ts). Leave it out to write
   * no file (some tests do).
   */
  discoveryDir?: string;
  /** Defaults: MAX_BODY_BYTES and REQUEST_TIMEOUT_MS. Tests make them small. */
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
  /** Told about handler errors that became a 500, so the extension can log them. */
  onError?: (error: unknown, request: BridgeRequest) => void;
}

/** What `start()` returns and `info` holds once the bridge runs. */
export interface BridgeInfo extends DiscoveryInfo {
  /** The discovery file's path, or undefined when no `discoveryDir` was given. */
  discoveryFile?: string;
}

/** The shape of GET /health's answer. */
export interface HealthResult {
  ok: true;
  name: 'vibe-review';
  version: string;
  pid: number;
  folder: string;
}

/**
 * The local bridge: a small HTTP server inside the extension that tools on the same machine
 * talk to. Claude Code hook scripts will POST events to it (step 13) and the MCP endpoint
 * will live on it (step 14); both register their routes with `route()`.
 *
 * Security rules (any local program can try to connect, and so can web pages, through the
 * browser):
 *  - It listens on 127.0.0.1 only, on a port the OS picks, so nothing outside this machine
 *    can reach it.
 *  - Every request must carry `Authorization: Bearer <token>`. The token is 32 random bytes,
 *    new on every start, and only written to the discovery file in the user's profile.
 *    It is compared in constant time (timingSafeEqual). Missing or wrong: 401.
 *  - DNS rebinding: a web page could point a name it controls at 127.0.0.1 and make the
 *    browser talk to us. Such a request has a foreign `Host` header, so anything but
 *    `127.0.0.1:<port>` or `localhost:<port>` gets 403. Browsers also send `Origin`; hook
 *    scripts and MCP clients normally don't, so an `Origin` that is present and not one of
 *    those two gets 403 too. Both are checked before the token.
 *  - Bodies over 1 MB get 413, and a client that does not finish its request within
 *    REQUEST_TIMEOUT_MS is cut off (node answers 408), so nobody can hold a socket forever.
 *  - Errors inside handlers answer 500 with a short message, never a stack trace.
 *
 * JSON in and out (`Content-Type: application/json`); errors are `{ "error": "<message>" }`.
 *
 * Plain TypeScript without the `vscode` module, unit tested in test/BridgeServer.test.ts.
 */
export class BridgeServer {
  /** Routes by path, then by method. */
  private readonly routes = new Map<string, Map<BridgeMethod, RouteHandler>>();
  private server?: http.Server;
  private running?: BridgeInfo;
  private disposed?: Promise<void>;
  private readonly maxBodyBytes: number;
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: BridgeOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;

    // Built in: lets a tool (or a person with curl) check it found the right window.
    this.route('GET', '/health', (): HealthResult => ({
      ok: true,
      name: 'vibe-review',
      version: options.version,
      pid: process.pid,
      folder: options.folder,
    }));
  }

  /**
   * Answer `method path` with `handler`. Registering the same method and path again
   * replaces the handler. Routes may be added before or after `start()`.
   * Returns a disposable that removes the route again.
   */
  route(method: BridgeMethod, path: string, handler: RouteHandler): { dispose(): void } {
    let byMethod = this.routes.get(path);
    if (!byMethod) {
      byMethod = new Map();
      this.routes.set(path, byMethod);
    }
    byMethod.set(method, handler);
    return {
      dispose: () => {
        if (byMethod.get(method) === handler) {
          byMethod.delete(method);
        }
      },
    };
  }

  /** The port, token and discovery file once started; undefined before and after. */
  get info(): BridgeInfo | undefined {
    return this.running;
  }

  /** What the server is bound to (address, family, port); undefined when not listening. */
  address(): AddressInfo | undefined {
    const address = this.server?.address();
    return address && typeof address === 'object' ? address : undefined;
  }

  /**
   * Starts listening on 127.0.0.1 on a free port, with a new token, and writes the
   * discovery file. A bridge starts once; a stopped one cannot start again (make a new one).
   */
  async start(): Promise<BridgeInfo> {
    if (this.server || this.disposed) {
      throw new Error('The bridge was already started.');
    }
    const token = randomBytes(32).toString('hex');

    const server = http.createServer(
      {
        // The whole request (headers and body) must arrive within this time, else node
        // answers 408 and closes the socket. It does not limit how long *we* take to answer,
        // so a long-lived response (MCP's event stream, step 14) is not cut off.
        requestTimeout: this.requestTimeoutMs,
        headersTimeout: this.requestTimeoutMs,
        // How often node checks for those timeouts (default 30 s, too coarse for short limits).
        connectionsCheckingInterval: Math.max(50, Math.min(1000, Math.floor(this.requestTimeoutMs / 2))),
      },
      (request, response) => {
        void this.handle(request, response, token);
      },
    );
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      // Port 0: the OS picks a free port. 127.0.0.1 only: unreachable from other machines.
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const content: DiscoveryInfo = {
      port: (server.address() as AddressInfo).port,
      token,
      pid: process.pid,
      folder: this.options.folder,
      startedAt: new Date().toISOString(),
    };
    const info: BridgeInfo = { ...content };
    // Set before the file is written, so dispose() can clean up even if writing fails.
    this.running = info;

    const dir = this.options.discoveryDir;
    if (dir) {
      try {
        info.discoveryFile = await writeDiscoveryFile(dir, content);
      } catch (error) {
        // Nobody could find a bridge without its file: stop it rather than run it hidden.
        await this.dispose();
        throw error;
      }
      if (this.disposed) {
        // dispose() ran while the file was being written; it found no file then, so delete it now.
        await removeDiscoveryFile(dir, content);
      }
    }
    return info;
  }

  /**
   * Stops the server, closes every open connection and deletes the discovery file if it is
   * still ours. Safe to call more than once, and before `start()`. Never rejects.
   */
  dispose(): Promise<void> {
    this.disposed ??= this.stop();
    return this.disposed;
  }

  private async stop(): Promise<void> {
    const server = this.server;
    const running = this.running;
    this.running = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // close() only stops new connections; this ends the open (keep-alive or stuck) ones.
        server.closeAllConnections();
      });
    }
    if (running && this.options.discoveryDir) {
      await removeDiscoveryFile(this.options.discoveryDir, running);
    }
  }

  /** Answers one request. Never throws: every failure becomes a JSON error response. */
  private async handle(request: http.IncomingMessage, response: http.ServerResponse, token: string): Promise<void> {
    const port = this.address()?.port;
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const method = (request.method ?? 'GET').toUpperCase() as BridgeMethod;
    const bridgeRequest: BridgeRequest = { method, path: url.pathname, query: url.searchParams, headers: request.headers };

    try {
      // 1. Is this a request from this machine's tools, not a web page (DNS rebinding)?
      if (!isAllowedHost(request.headers.host, port)) {
        return send(response, 403, { error: 'Forbidden host' });
      }
      const origin = request.headers.origin;
      if (origin !== undefined && !isAllowedOrigin(origin, port)) {
        return send(response, 403, { error: 'Forbidden origin' });
      }

      // 2. Does it know the token? Checked before routing, so strangers learn nothing about the routes.
      if (!hasToken(request.headers.authorization, token)) {
        return send(response, 401, { error: 'Missing or wrong token' }, { 'WWW-Authenticate': 'Bearer' });
      }

      // 3. Which handler?
      const byMethod = this.routes.get(url.pathname);
      if (!byMethod || byMethod.size === 0) {
        return send(response, 404, { error: 'Not found' });
      }
      const handler = byMethod.get(method);
      if (!handler) {
        return send(response, 405, { error: 'Method not allowed' }, { Allow: [...byMethod.keys()].join(', ') });
      }

      // 4. The body: at most maxBodyBytes, and JSON if there is one.
      const raw = await readBody(request, this.maxBodyBytes);
      if (raw === TOO_LARGE) {
        return send(response, 413, { error: `Body larger than ${this.maxBodyBytes} bytes` });
      }
      let body: unknown;
      if (method !== 'GET' && raw.length > 0) {
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          return send(response, 400, { error: 'Body is not valid JSON' });
        }
      }

      // 5. Run it.
      let result: unknown;
      try {
        result = await handler(body, bridgeRequest);
      } catch (error) {
        if (error instanceof BridgeError) {
          return send(response, error.status, { error: error.message });
        }
        this.options.onError?.(error, bridgeRequest);
        return send(response, 500, { error: 'Internal error' });
      }
      if (result instanceof BridgeResponse) {
        return send(response, result.status, result.body, result.headers);
      }
      return send(response, 200, result ?? null);
    } catch (error) {
      // Reading the body failed (the client went away) or the result is not serialisable.
      this.options.onError?.(error, bridgeRequest);
      if (!response.headersSent && !response.destroyed) {
        send(response, 500, { error: 'Internal error' });
      }
    }
  }
}

/** readBody's answer when the body is over the limit. */
const TOO_LARGE = Symbol('too large');

/**
 * Reads the whole request body, keeping at most `limit` bytes. Past the limit it keeps
 * reading but throws the bytes away, so the client gets to read our 413 answer instead of
 * a reset connection; the request timeout still bounds how long that can go on.
 */
function readBody(request: http.IncomingMessage, limit: number): Promise<Buffer | typeof TOO_LARGE> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = Number(request.headers['content-length']) > limit;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
      }
      if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    request.on('end', () => resolve(tooLarge ? TOO_LARGE : Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

/** Writes a JSON answer. `body` undefined sends no body (e.g. 202 or 204). */
function send(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? undefined : JSON.stringify(body);
  response.writeHead(status, {
    ...(text === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(text);
}

/** Only `127.0.0.1:<port>` and `localhost:<port>` (any case) are our own names. */
function isAllowedHost(host: string | undefined, port: number | undefined): boolean {
  if (!host || port === undefined) {
    return false;
  }
  const value = host.toLowerCase();
  return value === `127.0.0.1:${port}` || value === `localhost:${port}`;
}

/** The same two names, as a browser writes them in `Origin`. */
function isAllowedOrigin(origin: string, port: number | undefined): boolean {
  if (port === undefined) {
    return false;
  }
  const value = origin.toLowerCase();
  return value === `http://127.0.0.1:${port}` || value === `http://localhost:${port}`;
}

/**
 * True when the Authorization header is `Bearer <token>`. Both sides are hashed first, so
 * timingSafeEqual always compares two 32-byte buffers: neither the content nor the length
 * of a wrong guess changes how long the check takes.
 */
function hasToken(authorization: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? '');
  if (!match) {
    return false;
  }
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(match[1]), digest(token));
}
