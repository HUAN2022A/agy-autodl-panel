import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp } from 'sidecar_sdk';
import { createApiHandlers } from '../../core/handlers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHARED_UI_HTML_PATH = path.resolve(__dirname, '../../ui/index.html');
const FALLBACK_UI_HTML_PATH = path.join(__dirname, 'index.html');

function resolveIndexHtmlPath() {
  return fs.existsSync(SHARED_UI_HTML_PATH) ? SHARED_UI_HTML_PATH : FALLBACK_UI_HTML_PATH;
}

const app = new SidecarApp();
const handlers = createApiHandlers();

app.page('/', () => fs.readFileSync(resolveIndexHtmlPath(), 'utf8'));

for (const [route, handler] of Object.entries(handlers)) {
  app.api(route, handler);
}

app.run();
