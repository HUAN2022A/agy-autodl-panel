import * as vscode from 'vscode';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiHandlers } from '../../core/handlers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_HTML_PATH = path.resolve(__dirname, '../../ui/index.html');
const FALLBACK_UI_HTML_PATH = path.resolve(__dirname, '../../sidecars/autodl/index.html');

const VIEW_ID = 'agy-autodl-panel.view';

/**
 * Parse an SSH command string like `ssh -p 12345 root@connect.westb.seetacloud.com`
 * into `{ user, host, port }`.
 *
 * @param {string} sshCommand
 * @returns {{ user: string, host: string, port: string } | null}
 */
function parseSshCommand(sshCommand) {
  if (!sshCommand || typeof sshCommand !== 'string') return null;
  const trimmed = sshCommand.trim();

  const portMatch = trimmed.match(/(?:^|\s)-p\s*(\d+)/);
  const port = portMatch ? portMatch[1] : '22';

  const targetMatch = trimmed.match(/([a-zA-Z0-9._-]+)@([a-zA-Z0-9.-]+)/);
  if (!targetMatch) return null;

  return {
    user: targetMatch[1],
    host: targetMatch[2],
    port,
  };
}

async function readUiHtml() {
  let html;
  try {
    html = await fs.readFile(UI_HTML_PATH, 'utf8');
  } catch {
    html = await fs.readFile(FALLBACK_UI_HTML_PATH, 'utf8');
  }
  // Remove sidecar-only /preload.js tag so Webview does not attempt an invalid request
  return html.replace(/<script\s+src=["']\/preload\.js["']\s*><\/script>/gi, '');
}

async function handleOpenRemoteSsh(message) {
  const sshCommand = typeof message?.ssh_command === 'string' ? message.ssh_command.trim() : '';
  const parsed = parseSshCommand(sshCommand);

  if (!parsed) {
    if (sshCommand) {
      await vscode.env.clipboard.writeText(sshCommand);
      vscode.window.showInformationMessage(`无法自动解析 SSH 地址，已复制命令到剪贴板：${sshCommand}`);
    } else {
      vscode.window.showWarningMessage('未获取到有效的 SSH 连接命令。');
    }
    return;
  }

  const authorityHost = `${parsed.user}@${parsed.host}:${parsed.port}`;
  const hasRemoteSsh =
    Boolean(vscode.extensions.getExtension('ms-vscode-remote.remote-ssh')) ||
    Boolean(vscode.extensions.getExtension('anysphere.remote-ssh'));

  if (hasRemoteSsh) {
    try {
      await vscode.commands.executeCommand('vscode.newWindow', {
        remoteAuthority: `ssh-remote+${authorityHost}`,
        reuseWindow: false,
      });
      return;
    } catch {
      // Fall back to clipboard copy below
    }
  }

  await vscode.env.clipboard.writeText(sshCommand);
  vscode.window.showInformationMessage(
    `未检测到 Remote-SSH 扩展或直连未就绪，已复制 SSH 命令到剪贴板：${sshCommand}`
  );
}

class AutoDLWebviewViewProvider {
  constructor(handlers) {
    this.handlers = handlers;
  }

  async resolveWebviewView(webviewView) {
    webviewView.webview.options = {
      enableScripts: true,
    };

    try {
      webviewView.webview.html = await readUiHtml();
    } catch (err) {
      webviewView.webview.html = `<!doctype html><html><body><p>加载界面失败: ${String(err?.message || err)}</p></body></html>`;
      return;
    }

    webviewView.webview.onDidReceiveMessage(async (message) => {
      if (!message || typeof message !== 'object') return;

      if (message.type === 'api') {
        const { id, path: apiPath, body } = message;
        const handler = this.handlers[apiPath];
        if (typeof handler !== 'function') {
          webviewView.webview.postMessage({
            type: 'api_result',
            id,
            ok: false,
            error: `Unknown API endpoint: ${apiPath}`,
          });
          return;
        }

        try {
          const data = await handler(body || {});
          webviewView.webview.postMessage({
            type: 'api_result',
            id,
            ok: true,
            data,
          });
        } catch (err) {
          webviewView.webview.postMessage({
            type: 'api_result',
            id,
            ok: false,
            error: err?.message || String(err),
          });
        }
        return;
      }

      if (message.type === 'open_remote_ssh') {
        await handleOpenRemoteSsh(message);
      }
    });
  }
}

export function activate(context) {
  const handlers = createApiHandlers({});
  const provider = new AutoDLWebviewViewProvider(handlers);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
}

export function deactivate() {}
