import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeError, BridgeResponse, BridgeServer, type BridgeOptions } from '../src/bridge/BridgeServer';
import { discoveryFilePath, folderId, normaliseFolderPath, writeDiscoveryFile } from '../src/bridge/discovery';

const FOLDER = path.join(tmpdir(), 'vibe-review-bridge-test-project');

/** Everything a test starts, disposed after it. */
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) {
    await step();
  }
});

async function startBridge(options: Partial<BridgeOptions> = {}): Promise<BridgeServer> {
  const bridge = new BridgeServer({ folder: FOLDER, version: '1.2.3', ...options });
  cleanup.push(() => bridge.dispose());
  await bridge.start();
  return bridge;
}

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'vibe-review-bridges-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

/**
 * One request with node:http, so the Host and Origin headers can be set freely (fetch
 * forbids changing Host). `token: null` sends no Authorization header.
 */
function call(
  bridge: BridgeServer,
  options: { method?: string; path?: string; token?: string | null; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<Reply> {
  const info = bridge.info!;
  const token = options.token === undefined ? info.token : options.token;
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: info.port,
        method: options.method ?? 'GET',
        path: options.path ?? '/health',
        agent: false, // a fresh connection per request, so dispose() never waits on a kept-alive socket
        headers: {
          ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json });
        });
      },
    );
    request.on('error', reject);
    request.end(options.body);
  });
}

describe('BridgeServer', () => {
  it('answers /health with the right token', async () => {
    const bridge = await startBridge();
    const reply = await call(bridge);
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toMatch(/^application\/json/);
    expect(reply.json).toEqual({ ok: true, name: 'vibe-review', version: '1.2.3', pid: process.pid, folder: FOLDER });
  });

  it('accepts localhost as the host name too', async () => {
    const bridge = await startBridge();
    const reply = await call(bridge, { headers: { Host: `LocalHost:${bridge.info!.port}` } });
    expect(reply.status).toBe(200);
  });

  it('refuses a request without a token or with a wrong one (401)', async () => {
    const bridge = await startBridge();
    expect((await call(bridge, { token: null })).status).toBe(401);
    expect((await call(bridge, { token: 'nope' })).status).toBe(401);
    // Same length as the real one, one character off.
    const real = bridge.info!.token;
    const wrong = (real[0] === 'a' ? 'b' : 'a') + real.slice(1);
    const reply = await call(bridge, { token: wrong });
    expect(reply.status).toBe(401);
    expect(reply.json).toEqual({ error: 'Missing or wrong token' });
    // Not a Bearer header at all.
    expect((await call(bridge, { token: null, headers: { Authorization: real } })).status).toBe(401);
  });

  it('refuses a foreign Host header (403), even with the right token', async () => {
    const bridge = await startBridge();
    const port = bridge.info!.port;
    expect((await call(bridge, { headers: { Host: `evil.example:${port}` } })).status).toBe(403);
    expect((await call(bridge, { headers: { Host: '127.0.0.1' } })).status).toBe(403); // no port
    expect((await call(bridge, { headers: { Host: `127.0.0.1:${port + 1}` } })).status).toBe(403);
  });

  it('refuses a foreign Origin (403) but accepts its own', async () => {
    const bridge = await startBridge();
    const port = bridge.info!.port;
    expect((await call(bridge, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect((await call(bridge, { headers: { Origin: 'null' } })).status).toBe(403);
    expect((await call(bridge, { headers: { Origin: `http://localhost:${port}` } })).status).toBe(200);
  });

  it('answers 404 for an unknown path and 405 for a wrong method', async () => {
    const bridge = await startBridge();
    const missing = await call(bridge, { path: '/nothing-here' });
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: 'Not found' });
    const wrongMethod = await call(bridge, { method: 'POST', body: '{}' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.allow).toBe('GET');
  });

  it('hands a POST route the parsed body and returns its result', async () => {
    const bridge = await startBridge();
    const seen: unknown[] = [];
    bridge.route('POST', '/echo', (body, request) => {
      seen.push(body);
      return { got: body, path: request.path, q: request.query.get('q') };
    });
    const reply = await call(bridge, { method: 'POST', path: '/echo?q=1', body: JSON.stringify({ a: [1, 'two'] }) });
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({ got: { a: [1, 'two'] }, path: '/echo', q: '1' });
    expect(seen).toEqual([{ a: [1, 'two'] }]);
  });

  it('lets a handler choose the status and headers, or fail with a BridgeError', async () => {
    const bridge = await startBridge();
    bridge.route('POST', '/accepted', () => new BridgeResponse(202, undefined, { 'X-Test': 'yes' }));
    bridge.route('POST', '/refuse', () => {
      throw new BridgeError(422, 'file is required');
    });
    const accepted = await call(bridge, { method: 'POST', path: '/accepted', body: '{}' });
    expect(accepted.status).toBe(202);
    expect(accepted.headers['x-test']).toBe('yes');
    expect(accepted.text).toBe('');
    const refused = await call(bridge, { method: 'POST', path: '/refuse', body: '{}' });
    expect(refused.status).toBe(422);
    expect(refused.json).toEqual({ error: 'file is required' });
  });

  it('removes a route when its disposable is disposed', async () => {
    const bridge = await startBridge();
    const registration = bridge.route('POST', '/temp', () => 'ok');
    expect((await call(bridge, { method: 'POST', path: '/temp', body: '{}' })).json).toBe('ok');
    registration.dispose();
    expect((await call(bridge, { method: 'POST', path: '/temp', body: '{}' })).status).toBe(404);
  });

  it('answers 400 for a body that is not JSON', async () => {
    const bridge = await startBridge();
    bridge.route('POST', '/echo', (body) => body);
    const reply = await call(bridge, { method: 'POST', path: '/echo', body: '{"a":' });
    expect(reply.status).toBe(400);
    expect(reply.json).toEqual({ error: 'Body is not valid JSON' });
  });

  it('answers 413 for a body over 1 MB', async () => {
    const bridge = await startBridge();
    let called = false;
    bridge.route('POST', '/echo', () => {
      called = true;
    });
    const body = Buffer.alloc(1024 * 1024 + 1, 0x20); // spaces: valid JSON whitespace, but too much of it
    const reply = await call(bridge, { method: 'POST', path: '/echo', body });
    expect(reply.status).toBe(413);
    expect(called).toBe(false);
    // Exactly at the limit is still fine (it parses as `1` plus whitespace).
    const atLimit = Buffer.alloc(1024 * 1024, 0x20);
    atLimit[0] = 0x31;
    expect((await call(bridge, { method: 'POST', path: '/echo', body: atLimit })).status).toBe(200);
  });

  it('answers 500 without a stack trace when a handler throws, and reports the error', async () => {
    const errors: unknown[] = [];
    const bridge = await startBridge({ onError: (error) => errors.push(error) });
    bridge.route('POST', '/boom', () => {
      throw new Error('secret detail at C:\\some\\path');
    });
    bridge.route('GET', '/async-boom', async () => {
      await Promise.resolve();
      throw new TypeError('also secret');
    });
    for (const request of [
      { method: 'POST', path: '/boom', body: '{}' },
      { method: 'GET', path: '/async-boom' },
    ]) {
      const reply = await call(bridge, request);
      expect(reply.status).toBe(500);
      expect(reply.json).toEqual({ error: 'Internal error' });
      expect(reply.text).not.toMatch(/secret|at |stack/);
    }
    expect(errors).toHaveLength(2);
  });

  it('cuts off a client that never finishes its request', async () => {
    const bridge = await startBridge({ requestTimeoutMs: 300 });
    bridge.route('POST', '/echo', (body) => body);
    const started = Date.now();
    const outcome = await new Promise<string>((resolve) => {
      const request = http.request({
        host: '127.0.0.1',
        port: bridge.info!.port,
        method: 'POST',
        path: '/echo',
        agent: false,
        headers: { Authorization: `Bearer ${bridge.info!.token}`, 'Content-Length': '100' },
      });
      request.on('response', (response) => resolve(`status ${response.statusCode}`));
      request.on('error', () => resolve('closed'));
      request.write('{"a":'); // and then nothing more
    });
    // Node answers 408 (or just closes the socket); either way, well before the test timeout.
    expect(['status 408', 'closed']).toContain(outcome);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('listens on 127.0.0.1 only', async () => {
    const bridge = await startBridge();
    const address = bridge.address()!;
    expect(address.address).toBe('127.0.0.1');
    expect(address.family).toBe('IPv4');
    expect(address.port).toBe(bridge.info!.port);
    expect(address.port).toBeGreaterThan(0);
  });

  it('gives two bridges different ports and tokens', async () => {
    const a = await startBridge();
    const b = await startBridge();
    expect(a.info!.port).not.toBe(b.info!.port);
    expect(a.info!.token).not.toBe(b.info!.token);
    expect(a.info!.token).toMatch(/^[0-9a-f]{64}$/);
    // Each only accepts its own token.
    expect((await call(a, { token: b.info!.token })).status).toBe(401);
  });

  it('stops listening and closes open connections on dispose', async () => {
    const bridge = await startBridge();
    const port = bridge.info!.port;
    // A kept-alive connection that would otherwise hold the server open.
    const agent = new http.Agent({ keepAlive: true });
    cleanup.push(() => agent.destroy());
    await new Promise<void>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/health', agent, headers: { Authorization: `Bearer ${bridge.info!.token}` } }, (r) => {
          r.resume();
          r.on('end', resolve);
        })
        .on('error', reject);
    });
    await bridge.dispose();
    expect(bridge.info).toBeUndefined();
    expect(bridge.address()).toBeUndefined();
    await bridge.dispose(); // twice is fine
    await expect(bridge.start()).rejects.toThrow(/already started/);
  });
});

describe('discovery file', () => {
  it('is written with the bridge details under the folder id, and removed on dispose', async () => {
    const dir = tempDir();
    const bridge = await startBridge({ discoveryDir: dir });
    const info = bridge.info!;
    const file = path.join(dir, `${folderId(FOLDER)}.json`);
    expect(info.discoveryFile).toBe(file);
    expect(discoveryFilePath(dir, FOLDER)).toBe(file);

    const content = JSON.parse(readFileSync(file, 'utf8'));
    expect(content).toEqual({ port: info.port, token: info.token, pid: process.pid, folder: FOLDER, startedAt: info.startedAt });
    expect(Number.isNaN(Date.parse(content.startedAt))).toBe(false);
    // Only the file itself: no temp file left behind.
    expect(readdirSync(dir)).toEqual([`${folderId(FOLDER)}.json`]);

    await bridge.dispose();
    expect(existsSync(file)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('is readable by its owner only', async () => {
    const dir = tempDir();
    const bridge = await startBridge({ discoveryDir: dir });
    expect(statSync(bridge.info!.discoveryFile!).mode & 0o777).toBe(0o600);
  });

  it('is replaced atomically by a newer write, leaving no temp files', async () => {
    const dir = tempDir();
    const base = { pid: 1, folder: FOLDER, startedAt: new Date().toISOString() };
    const writes = Array.from({ length: 10 }, (_, i) => writeDiscoveryFile(dir, { ...base, port: 1000 + i, token: `t${i}` }));
    await Promise.all(writes);
    expect(readdirSync(dir)).toEqual([`${folderId(FOLDER)}.json`]);
    // Whichever rename came last, the file is one whole, valid write.
    const content = JSON.parse(readFileSync(discoveryFilePath(dir, FOLDER), 'utf8'));
    expect(content.token).toBe(`t${content.port - 1000}`);
  });

  it('is left alone on dispose when another bridge on the same folder replaced it', async () => {
    const dir = tempDir();
    const first = await startBridge({ discoveryDir: dir });
    const second = await startBridge({ discoveryDir: dir });
    const file = discoveryFilePath(dir, FOLDER);
    expect(second.info!.discoveryFile).toBe(file);
    expect(JSON.parse(readFileSync(file, 'utf8')).token).toBe(second.info!.token);

    await first.dispose();
    expect(JSON.parse(readFileSync(file, 'utf8')).token).toBe(second.info!.token); // the last writer's file stays

    await second.dispose();
    expect(existsSync(file)).toBe(false);
  });
});

describe('folder id', () => {
  it('normalises Windows paths: forward slashes, all lower case, no trailing slash', () => {
    expect(normaliseFolderPath('C:\\Users\\Me\\App', 'win32')).toBe('c:/users/me/app');
    expect(normaliseFolderPath('c:/Users/Me/App/', 'win32')).toBe('c:/users/me/app');
    expect(normaliseFolderPath('C:\\Users\\Me\\App\\\\', 'win32')).toBe('c:/users/me/app');
    expect(normaliseFolderPath('C:\\', 'win32')).toBe('c:/');
    expect(normaliseFolderPath('\\\\Server\\Share\\App', 'win32')).toBe('//server/share/app');
  });

  it('normalises POSIX paths: only the trailing slash goes', () => {
    expect(normaliseFolderPath('/home/me/app/', 'linux')).toBe('/home/me/app');
    expect(normaliseFolderPath('/home/me/app//', 'darwin')).toBe('/home/me/app');
    expect(normaliseFolderPath('/', 'linux')).toBe('/');
    // Case matters on POSIX, and a backslash is part of a file name there.
    expect(normaliseFolderPath('/Home/Me', 'linux')).toBe('/Home/Me');
    expect(normaliseFolderPath('/home/a\\b', 'linux')).toBe('/home/a\\b');
  });

  it('gives the same id to every spelling of one folder and different ids to different folders', () => {
    const id = folderId('C:\\Users\\Me\\App', 'win32');
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(folderId('c:/Users/Me/App/', 'win32')).toBe(id);
    expect(folderId('c:\\Users\\Me\\App\\', 'win32')).toBe(id);
    expect(folderId('C:\\Users\\Me\\Other', 'win32')).not.toBe(id);
  });

  it('ignores case beyond the drive letter on Windows, but not on Linux', () => {
    // VS Code's fsPath and Claude Code's cwd may spell the same Windows folder differently.
    expect(folderId('C:\\Users\\omartrabulsi\\x', 'win32')).toBe(folderId('c:\\Users\\OmarTrabulsi\\x', 'win32'));
    expect(folderId('/Users/omartrabulsi/x', 'linux')).not.toBe(folderId('/Users/OmarTrabulsi/x', 'linux'));
  });

  it('gives the same id to trailing-slash spellings on POSIX', () => {

    expect(folderId('/home/me/app', 'linux')).toBe(folderId('/home/me/app/', 'linux'));
    expect(folderId('/home/me/app', 'linux')).not.toBe(folderId('/home/me/App', 'linux'));
  });

  it('is the first 16 hex characters of sha256 of the normalised path', async () => {
    const { createHash } = await import('node:crypto');
    const expected = createHash('sha256').update('c:/users/me/app').digest('hex').slice(0, 16);
    expect(folderId('C:\\Users\\Me\\App\\', 'win32')).toBe(expected);
  });
});
