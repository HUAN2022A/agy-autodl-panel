import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GLOBAL_MCP_CONFIG_PATH = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');

export function getDefaultDataDir() {
  return (
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-autodl-panel')
  );
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonSafe(filePath, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode });
  try {
    fs.chmodSync(filePath, mode);
  } catch {}
}

export function normalizeToken(raw) {
  let tok = String(raw || '').trim();
  if (/^bearer\s+/i.test(tok)) {
    tok = tok.replace(/^bearer\s+/i, '').trim();
  }
  return tok;
}

export function maskToken(tok) {
  if (!tok) return '';
  if (tok.length <= 10) return `${tok.slice(0, 2)}…${tok.slice(-2)}`;
  return `${tok.slice(0, 6)}…${tok.slice(-4)}`;
}

export function openExternalUrl(url) {
  try {
    let child;
    if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
  } catch {}
}

export function createConfigStore({
  dataDir = getDefaultDataDir(),
  mcpConfigPath = GLOBAL_MCP_CONFIG_PATH,
} = {}) {
  const resolvedDataDir = dataDir || getDefaultDataDir();
  fs.mkdirSync(resolvedDataDir, { recursive: true });
  const configPath = path.join(resolvedDataDir, 'config.json');

  function readPanelConfig() {
    const saved = readJsonSafe(configPath, {}) || {};
    return {
      token: normalizeToken(saved.token),
      use_doh: saved.use_doh !== false,
      updated_at: saved.updated_at || null,
    };
  }

  function resolveToken() {
    const saved = readPanelConfig();
    if (saved.token) {
      return { token: saved.token, source: '面板本地配置' };
    }
    const envTok = normalizeToken(process.env.AUTODL_TOKEN);
    if (envTok) {
      return { token: envTok, source: '环境变量 AUTODL_TOKEN' };
    }
    const mcpCfg = readJsonSafe(mcpConfigPath, null);
    const mcpTok = normalizeToken(mcpCfg?.mcpServers?.autodl?.env?.AUTODL_TOKEN);
    if (mcpTok) {
      return { token: mcpTok, source: '全局 MCP 配置自动复用' };
    }
    return { token: '', source: '未配置' };
  }

  function savePanelConfig({ token: rawToken, use_doh: useDoh, syncMcp = true } = {}) {
    const existing = readJsonSafe(configPath, {}) || {};
    const next = { ...existing };
    const hasNewToken = typeof rawToken === 'string' && normalizeToken(rawToken).length > 0;
    const hasDohUpdate = typeof useDoh === 'boolean';

    if (!hasNewToken && !hasDohUpdate) {
      throw new Error('Token 不能为空');
    }

    let token = normalizeToken(existing.token);
    if (hasNewToken) {
      token = normalizeToken(rawToken);
      next.token = token;
    }

    if (hasDohUpdate) {
      next.use_doh = useDoh;
    } else if (typeof next.use_doh !== 'boolean') {
      next.use_doh = true;
    }

    next.updated_at = new Date().toISOString();
    writeJsonSafe(configPath, next, 0o600);

    if (hasNewToken && syncMcp && mcpConfigPath) {
      const mcpCfg = readJsonSafe(mcpConfigPath, null);
      if (mcpCfg?.mcpServers?.autodl) {
        mcpCfg.mcpServers.autodl.env = mcpCfg.mcpServers.autodl.env || {};
        mcpCfg.mcpServers.autodl.env.AUTODL_TOKEN = token;
        try {
          fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpCfg, null, 2), 'utf8');
        } catch {}
      }
    }

    const resolved = resolveToken();
    return {
      token_masked: maskToken(resolved.token),
      source: resolved.source,
      use_doh: next.use_doh,
      token_updated: hasNewToken,
      doh_updated: hasDohUpdate,
    };
  }

  function clearTokenConfig() {
    try {
      if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
    } catch {}
  }

  return {
    dataDir: resolvedDataDir,
    configPath,
    readPanelConfig,
    resolveToken,
    savePanelConfig,
    clearTokenConfig,
  };
}
