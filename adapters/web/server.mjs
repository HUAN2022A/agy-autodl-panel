import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createApiHandlers } from '../../core/handlers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_HTML_PATH = path.resolve(__dirname, '../../ui/index.html');
const FALLBACK_UI_HTML_PATH = path.resolve(__dirname, '../../sidecars/autodl/index.html');

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function openUrlInBrowser(url) {
  try {
    let cmd;
    let args;
    if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else if (process.platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Ignore browser launch errors in headless environments
  }
}

async function readUiHtml() {
  try {
    return await fs.readFile(UI_HTML_PATH, 'utf8');
  } catch {
    return await fs.readFile(FALLBACK_UI_HTML_PATH, 'utf8');
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });

    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Start the standalone local Web server for AutoDL Panel.
 *
 * @param {object} [options]
 * @param {string} [options.host='127.0.0.1']
 * @param {number} [options.port=17890]
 * @param {boolean} [options.openBrowser=true]
 * @param {string} [options.dataDir]
 * @returns {Promise<{ server: http.Server, url: string, port: number, close: () => Promise<void> }>}
 */
export async function startWebServer({
  host = '127.0.0.1',
  port = 17890,
  openBrowser = true,
  dataDir,
} = {}) {
  const handlers = createApiHandlers(dataDir ? { dataDir } : {});

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = parsedUrl.pathname;

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = await readUiHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/preload.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end('// Standalone local Web mode: Sidecar preload is not required.\n');
        return;
      }

      if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/')) {
        const handler = handlers[pathname];
        if (typeof handler !== 'function') {
          sendJson(res, 404, { ok: false, error: `Unknown API endpoint: ${pathname}` });
          return;
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'Bad Request' });
          return;
        }

        const result = await handler(body);
        sendJson(res, 200, result ?? { ok: true });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `http://${displayHost}:${actualPort}`;

  const close = () =>
    new Promise((resolve, reject) => {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

  if (openBrowser) {
    openUrlInBrowser(url);
  }

  return { server, url, port: actualPort, close };
}
