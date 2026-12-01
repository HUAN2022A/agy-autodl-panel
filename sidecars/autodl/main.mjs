import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SidecarApp } from 'sidecar_sdk';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(__dirname, 'index.html');

const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-autodl-panel');
fs.mkdirSync(DATA_DIR, { recursive: true });

const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const GLOBAL_MCP_CONFIG_PATH = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
const AUTODL_BASE = 'https://www.autodl.com';

const CAPACITY_MESSAGES = [
  '无空闲机器',
  '没有空闲机器',
  '暂无空闲机器',
  '无空闲GPU',
  '没有空闲GPU',
  '暂无空闲GPU',
  '空闲GPU不足',
  '空闲机器不足',
  '无可用GPU',
  '暂无可用GPU',
];

const TERMINAL_CODES = {
  AuthorizeFailed: '登录凭证已失效，请重新复制 AutoDL 控制台 Token',
  TORecharge: '账户余额不足，请前往 AutoDL 充值后重试',
  TORealName: '账号需要先完成实名认证',
};

// ==================== 配置与 Token 持久化 ====================

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode });
  try {
    fs.chmodSync(filePath, mode);
  } catch {}
}

function normalizeToken(raw) {
  let tok = String(raw || '').trim();
  if (/^bearer\s+/i.test(tok)) {
    tok = tok.replace(/^bearer\s+/i, '').trim();
  }
  return tok;
}

function maskToken(tok) {
  if (!tok) return '';
  if (tok.length <= 10) return `${tok.slice(0, 2)}…${tok.slice(-2)}`;
  return `${tok.slice(0, 6)}…${tok.slice(-4)}`;
}

function readPanelConfig() {
  const saved = readJsonSafe(CONFIG_PATH, {}) || {};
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
  const mcpCfg = readJsonSafe(GLOBAL_MCP_CONFIG_PATH, null);
  const mcpTok = normalizeToken(mcpCfg?.mcpServers?.autodl?.env?.AUTODL_TOKEN);
  if (mcpTok) {
    return { token: mcpTok, source: '全局 MCP 配置自动复用' };
  }
  return { token: '', source: '未配置' };
}

function savePanelConfig({ token: rawToken, use_doh: useDoh, syncMcp = true } = {}) {
  const existing = readJsonSafe(CONFIG_PATH, {}) || {};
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
  writeJsonSafe(CONFIG_PATH, next, 0o600);

  if (hasNewToken && syncMcp) {
    const mcpCfg = readJsonSafe(GLOBAL_MCP_CONFIG_PATH, null);
    if (mcpCfg?.mcpServers?.autodl) {
      mcpCfg.mcpServers.autodl.env = mcpCfg.mcpServers.autodl.env || {};
      mcpCfg.mcpServers.autodl.env.AUTODL_TOKEN = token;
      try {
        fs.writeFileSync(GLOBAL_MCP_CONFIG_PATH, JSON.stringify(mcpCfg, null, 2), 'utf8');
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
    if (fs.existsSync(CONFIG_PATH)) fs.unlinkSync(CONFIG_PATH);
  } catch {}
}

function openExternalUrl(url) {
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

// ==================== AutoDL API 请求封装 ====================

class AutoDLError extends Error {
  constructor(kind, message, { retryAfter = null } = {}) {
    super(message);
    this.kind = kind;
    this.retryAfter = retryAfter;
  }
}

async function autodlRequest(method, endpoint, body = null, { mutation = false } = {}) {
  const { token } = resolveToken();
  if (!token) {
    throw new AutoDLError('auth', '尚未配置 AutoDL Token，请点击右上角「配置」填入');
  }

  let url = `${AUTODL_BASE}${endpoint}`;
  const init = {
    method,
    headers: {
      Authorization: token,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(25000),
  };

  if (method === 'GET' && body && typeof body === 'object') {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const qStr = qs.toString();
    if (qStr) url += `?${qStr}`;
  } else if (body !== null) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new AutoDLError('network', '无法连接到 AutoDL 服务器，请检查网络');
  }

  if (res.status === 401 || res.status === 403) {
    throw new AutoDLError('auth', 'AutoDL 拒绝访问，Token 可能已过期，请重新获取并更新');
  }
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after')) || null;
    throw new AutoDLError('rate_limit', 'AutoDL 请求限流，稍后自动重试', { retryAfter });
  }
  if (res.status >= 500) {
    throw new AutoDLError('network', `AutoDL 服务暂时不可用 (HTTP ${res.status})`);
  }
  if (!res.ok) {
    throw new AutoDLError('http', `AutoDL 返回异常状态 (HTTP ${res.status})`);
  }

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new AutoDLError('protocol', 'AutoDL 返回非 JSON 响应');
  }

  if (!payload || typeof payload.code !== 'string') {
    throw new AutoDLError('protocol', 'AutoDL 响应格式异常');
  }
  if (payload.code === 'Success') {
    return payload.data;
  }
  if (TERMINAL_CODES[payload.code]) {
    throw new AutoDLError(
      payload.code === 'AuthorizeFailed' ? 'auth' : 'business',
      TERMINAL_CODES[payload.code]
    );
  }

  const msg = typeof payload.msg === 'string' ? payload.msg : '';
  const normalized = msg.toUpperCase().replace(/\s+/g, '');
  if (
    mutation &&
    endpoint.endsWith('/power_on') &&
    body?.payload !== 'non_gpu' &&
    CAPACITY_MESSAGES.some((phrase) => normalized.includes(phrase))
  ) {
    throw new AutoDLError('capacity', '当前宿主机无空闲 GPU，等待资源释放');
  }

  throw new AutoDLError('business', msg || `操作被拒绝 (${payload.code})`);
}

async function fetchHardwareSnapshot(uuid) {
  try {
    const data = await autodlRequest('GET', '/api/v1/instance/snapshot', { instance_uuid: uuid });
    if (!data || typeof data !== 'object') return {};
    const machine = data.machine_info_snapshot && typeof data.machine_info_snapshot === 'object'
      ? data.machine_info_snapshot
      : {};
    const gpuType = machine.gpu_type && typeof machine.gpu_type === 'object' ? machine.gpu_type : {};
    const memBytes = gpuType.memory;
    const gpuMemoryGb =
      typeof memBytes === 'number' && Number.isFinite(memBytes) && memBytes >= 0
        ? Math.round((memBytes / 1024 ** 3) * 10) / 10
        : null;
    const cpuCores =
      typeof machine.cpu_used === 'number' && Number.isInteger(machine.cpu_used) && machine.cpu_used >= 0
        ? machine.cpu_used
        : null;
    const gpuName =
      typeof data.snapshot_gpu_alias_name === 'string' && data.snapshot_gpu_alias_name.trim()
        ? data.snapshot_gpu_alias_name.trim()
        : null;
    return { gpu_name: gpuName, gpu_memory_gb: gpuMemoryGb, cpu_cores: cpuCores };
  } catch {
    return {};
  }
}

async function fetchAllInstances() {
  const data = await autodlRequest('POST', '/api/v1/instance', {
    page_index: 1,
    page_size: 100,
    status: [],
    charge_type: [],
    sub_name: '',
    unbind_sub_user: false,
  });

  const rows = Array.isArray(data?.list) ? data.list : [];
  const enriched = [];
  const concurrency = 5;

  for (let i = 0; i < rows.length; i += concurrency) {
    const batch = rows.slice(i, i + concurrency);
    const items = await Promise.all(
      batch.map(async (row) => {
        const uuid = String(row.uuid || '');
        const hw = uuid ? await fetchHardwareSnapshot(uuid) : {};
        return {
          uuid,
          name: String(row.machine_alias || row.instance_name || uuid.slice(0, 10)),
          region: String(row.region_name || row.region_sign || ''),
          status: String(row.status || 'unknown'),
          sub_status: row.sub_status ? String(row.sub_status) : null,
          start_mode: row.start_mode ? String(row.start_mode) : null,
          charge_type: row.charge_type ? String(row.charge_type) : null,
          gpu_name: hw.gpu_name || row.snapshot_gpu_alias_name || row.gpu_name || null,
          gpu_memory_gb: hw.gpu_memory_gb ?? null,
          cpu_cores: hw.cpu_cores ?? null,
          gpu_num: typeof row.req_gpu_amount === 'number' ? row.req_gpu_amount : null,
          ssh_command: typeof row.ssh_command === 'string' ? row.ssh_command : null,
          expired_at: row.expired_at || null,
        };
      })
    );
    enriched.push(...items);
  }

  return enriched;
}

// ==================== 租卡市场空余显卡查询（带短缓存） ====================

const HOT_GPU_FILTERS = [
  'RTX 4090',
  'RTX 4090D',
  'RTX 3090',
];

const marketCache = new Map();
const MARKET_CACHE_TTL_MS = 60_000;

async function fetchMarketMachines(gpuName = '') {
  const cacheKey = gpuName || '__ALL__';
  const cached = marketCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < MARKET_CACHE_TTL_MS) {
    return cached.data;
  }

  let rawRows = [];
  if (gpuName) {
    const data = await autodlRequest('POST', '/api/v1/user/machine/list', {
      charge_type: 'payg',
      region_sign: '',
      gpu_type_name: [gpuName],
      gpu_idle_num: 1,
      default_order: true,
      page_index: 1,
      page_size: 80,
    });
    rawRows = Array.isArray(data?.list) ? data.list : [];
  } else {
    const seen = new Set();
    const queries = [
      { gpu_type_name: [], page_size: 100 },
      ...HOT_GPU_FILTERS.map((g) => ({ gpu_type_name: [g], page_size: 30 })),
    ];
    for (let idx = 0; idx < queries.length; idx += 1) {
      if (idx > 0) await sleep(250);
      try {
        const res = await autodlRequest('POST', '/api/v1/user/machine/list', {
          charge_type: 'payg',
          region_sign: '',
          gpu_type_name: queries[idx].gpu_type_name,
          gpu_idle_num: 1,
          default_order: true,
          page_index: 1,
          page_size: queries[idx].page_size,
        });
        const list = Array.isArray(res?.list) ? res.list : [];
        for (const row of list) {
          const id = row.machine_id || `${row.region_sign}:${row.machine_alias}:${row.gpu_name}`;
          if (seen.has(id)) continue;
          seen.add(id);
          rawRows.push(row);
        }
      } catch {
        // 单个热门卡查询失败不影响其他结果
      }
    }
  }

  const idleMachines = rawRows
    .filter(
      (r) =>
        typeof r.gpu_order_num === 'number' &&
        r.gpu_order_num > 0 &&
        r.payg !== false
    )
    .map((r) => {
      const memBytes = typeof r.gpu_memory === 'number' ? r.gpu_memory : null;
      const gpuMemoryGb = memBytes && memBytes > 0 ? Math.round(memBytes / 1024 ** 3) : null;
      const priceMilli = typeof r.payg_price === 'number' && r.payg_price > 0 ? r.payg_price : null;
      return {
        machine_id: String(r.machine_id || ''),
        machine_alias: String(r.machine_alias || r.machine_name || ''),
        region_name: String(r.region_name || r.region_sign || ''),
        gpu_name: String(r.gpu_name || '未知显卡'),
        gpu_memory_gb: gpuMemoryGb,
        gpu_idle_num: r.gpu_order_num,
        gpu_total_num: typeof r.gpu_number === 'number' ? r.gpu_number : null,
        cpu_per_gpu: typeof r.cpu_per_gpu === 'number' ? r.cpu_per_gpu : null,
        mem_per_gpu_gb:
          typeof r.mem_per_gpu === 'number' && r.mem_per_gpu > 0
            ? Math.round(r.mem_per_gpu / 1024 ** 3)
            : null,
        cuda: r.highest_cuda_version ? String(r.highest_cuda_version) : null,
        payg_yuan_per_hour: priceMilli !== null ? Math.round(priceMilli) / 1000 : null,
      };
    });

  const byGpu = new Map();
  for (const m of idleMachines) {
    const entry = byGpu.get(m.gpu_name) || {
      gpu_name: m.gpu_name,
      gpu_memory_gb: m.gpu_memory_gb,
      idle_gpus: 0,
      machine_count: 0,
      min_price: null,
      regions: new Set(),
    };
    entry.idle_gpus += m.gpu_idle_num;
    entry.machine_count += 1;
    if (m.gpu_memory_gb && !entry.gpu_memory_gb) entry.gpu_memory_gb = m.gpu_memory_gb;
    if (m.payg_yuan_per_hour !== null) {
      entry.min_price =
        entry.min_price === null ? m.payg_yuan_per_hour : Math.min(entry.min_price, m.payg_yuan_per_hour);
    }
    if (m.region_name) entry.regions.add(m.region_name);
    byGpu.set(m.gpu_name, entry);
  }

  const summary = Array.from(byGpu.values())
    .map((e) => ({
      gpu_name: e.gpu_name,
      gpu_memory_gb: e.gpu_memory_gb,
      idle_gpus: e.idle_gpus,
      machine_count: e.machine_count,
      min_price: e.min_price,
      regions: Array.from(e.regions).slice(0, 4),
    }))
    .sort((a, b) => b.idle_gpus - a.idle_gpus);

  idleMachines.sort((a, b) => {
    const pa = a.payg_yuan_per_hour ?? 9999;
    const pb = b.payg_yuan_per_hour ?? 9999;
    if (pa !== pb) return pa - pb;
    return b.gpu_idle_num - a.gpu_idle_num;
  });

  const result = {
    summary,
    machines: idleMachines.slice(0, 25),
    total_idle_gpus: summary.reduce((acc, s) => acc + s.idle_gpus, 0),
    total_idle_machines: idleMachines.length,
    fetched_at: new Date().toISOString(),
  };

  marketCache.set(cacheKey, { ts: Date.now(), data: result });
  return result;
}

// ==================== SSH 实时硬件监控（显存/GPU/RAM/磁盘） ====================

const metricsCache = new Map();
const METRICS_CACHE_TTL_MS = 15_000;
const dohCache = new Map();
const DOH_CACHE_TTL_MS = 10 * 60_000;
const IS_WIN = process.platform === 'win32';
const SSH_BIN = IS_WIN ? 'ssh' : (fs.existsSync('/usr/bin/ssh') ? '/usr/bin/ssh' : 'ssh');
const CONTROL_DIR = IS_WIN ? '' : '/tmp/ag-adl';
if (!IS_WIN) {
  try {
    fs.mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });
  } catch {}
}

function resolveDefaultSshKey() {
  const sshDir = path.join(os.homedir(), '.ssh');
  for (const name of ['id_ed25519', 'id_rsa']) {
    const keyPath = path.join(sshDir, name);
    if (fs.existsSync(keyPath)) return keyPath;
  }
  return null;
}

function parseSshCommand(sshCmd) {
  const raw = String(sshCmd || '').trim();
  const portMatch = raw.match(/-p\s+(\d{1,5})/);
  const targetMatch = raw.match(/([a-zA-Z0-9._-]+)@([a-zA-Z0-9._-]+)/);
  if (!targetMatch) return null;
  const port = portMatch ? portMatch[1] : '22';
  const user = targetMatch[1];
  const host = targetMatch[2];
  const target = `${user}@${host}`;
  const copyIdCmd = IS_WIN
    ? `type $env:USERPROFILE\\.ssh\\id_ed25519.pub | ssh -p ${port} ${target} "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"`
    : `ssh-copy-id -i ~/.ssh/id_ed25519.pub -p ${port} ${target}`;
  return {
    port,
    user,
    host,
    target,
    copy_id_cmd: copyIdCmd,
  };
}

async function resolveRealIpv4ViaDoH(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
  const cached = dohCache.get(host);
  if (cached && Date.now() - cached.ts < DOH_CACHE_TTL_MS) {
    return cached.ip;
  }
  try {
    const res = await fetch(`https://dns.alidns.com/resolve?name=${encodeURIComponent(host)}&type=A`, {
      signal: AbortSignal.timeout(3000),
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const json = await res.json();
      const answers = Array.isArray(json?.Answer) ? json.Answer : [];
      const ip = answers.find((a) => a.type === 1 && typeof a.data === 'string' && !a.data.startsWith('198.18.'))?.data;
      if (ip) {
        dohCache.set(host, { ts: Date.now(), ip });
        return ip;
      }
    }
  } catch {}
  return null;
}

function buildSshArgs(port, connectTarget, remoteCmd, { useIpFallback = false } = {}) {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'PreferredAuthentications=publickey',
    '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=2',
  ];
  if (!IS_WIN) {
    args.push(
      '-o', 'ControlMaster=auto',
      '-o', 'ControlPersist=120',
      '-o', `ControlPath=${path.join(CONTROL_DIR, 'ctl-%C')}`
    );
  }
  if (useIpFallback) {
    args.push('-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${IS_WIN ? 'NUL' : '/dev/null'}`);
  } else {
    args.push('-o', 'StrictHostKeyChecking=accept-new');
  }
  const defaultKey = resolveDefaultSshKey();
  if (defaultKey) {
    args.push('-i', defaultKey, '-o', 'IdentitiesOnly=yes');
  }
  args.push('-p', port, connectTarget, remoteCmd);
  return args;
}

async function probeInstanceMetrics(uuid, sshCmd, { force = false } = {}) {
  const key = uuid || sshCmd;
  const cached = metricsCache.get(key);
  if (!force && cached && Date.now() - cached.ts < METRICS_CACHE_TTL_MS) {
    return cached.data;
  }

  const parsed = parseSshCommand(sshCmd);
  if (!parsed) {
    return { ssh_ok: false, ssh_state: 'no_ssh', ssh_error: '实例未提供 SSH 地址' };
  }

  const remoteCmd = [
    'PATH=$PATH:/usr/local/nvidia/bin:/usr/bin; nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null || echo NO_GPU',
    'echo "===RAM==="',
    'if [ -r /sys/fs/cgroup/memory.current ] && [ -r /sys/fs/cgroup/memory.max ]; then cur=$(cat /sys/fs/cgroup/memory.current); lim=$(cat /sys/fs/cgroup/memory.max); if [ "$lim" != "max" ] && [ "$lim" -gt 0 ] 2>/dev/null; then echo "$((cur/1048576)) $((lim/1048576))"; else free -m 2>/dev/null | awk \'/Mem:/ {print $3,$2}\'; fi; else free -m 2>/dev/null | awk \'/Mem:/ {print $3,$2}\'; fi',
    'echo "===DISK==="',
    'df -BG --output=target,used,size / /root/autodl-tmp 2>/dev/null | tail -n +2',
    'echo "===UPTIME==="',
    'uptime -p 2>/dev/null || true',
  ].join('; ');

  try {
    // 根据配置决定是否先通过阿里 DoH 解析真实国内 IP，绕过本机代理 Fake-IP (198.18.x.x)
    const useDoh = readPanelConfig().use_doh;
    const realIp = useDoh ? await resolveRealIpv4ViaDoH(parsed.host) : null;
    const connectTarget = realIp ? `${parsed.user}@${realIp}` : parsed.target;
    const useIpFallback = Boolean(realIp);

    let stdout;
    try {
      ({ stdout } = await execFileAsync(
        SSH_BIN,
        buildSshArgs(parsed.port, connectTarget, remoteCmd, { useIpFallback }),
        { timeout: 18000, maxBuffer: 256 * 1024 }
      ));
    } catch (firstErr) {
      if (useIpFallback) {
        // 真实 IP 失败时回退原域名重试一次
        ({ stdout } = await execFileAsync(
          SSH_BIN,
          buildSshArgs(parsed.port, parsed.target, remoteCmd, { useIpFallback: false }),
          { timeout: 15000, maxBuffer: 256 * 1024 }
        ));
      } else {
        throw firstErr;
      }
    }

    const sections = String(stdout || '').split(/===(?:RAM|DISK|UPTIME)===/);
    const gpuRaw = (sections[0] || '').trim();
    const ramRaw = (sections[1] || '').trim();
    const diskRaw = (sections[2] || '').trim();
    const uptimeRaw = (sections[3] || '').trim();

    const gpus = [];
    if (gpuRaw && !gpuRaw.startsWith('NO_GPU')) {
      for (const line of gpuRaw.split('\n')) {
        const parts = line.split(',').map((s) => s.trim());
        if (parts.length >= 4) {
          const util = Number(parts[1]);
          const usedMb = Number(parts[2]);
          const totalMb = Number(parts[3]);
          const temp = parts.length >= 5 ? Number(parts[4]) : null;
          gpus.push({
            name: parts[0],
            util_pct: Number.isFinite(util) ? util : null,
            mem_used_mb: Number.isFinite(usedMb) ? usedMb : null,
            mem_total_mb: Number.isFinite(totalMb) ? totalMb : null,
            temp_c: Number.isFinite(temp) ? temp : null,
          });
        }
      }
    }

    let ram = null;
    const ramParts = ramRaw.split(/\s+/).map(Number);
    if (ramParts.length >= 2 && Number.isFinite(ramParts[0]) && Number.isFinite(ramParts[1]) && ramParts[1] > 0) {
      ram = { used_mb: ramParts[0], total_mb: ramParts[1] };
    }

    const disks = [];
    const seenMounts = new Set();
    for (const line of diskRaw.split('\n')) {
      const m = line.trim().match(/^(\S+)\s+(\d+)G\s+(\d+)G$/);
      if (m && !seenMounts.has(m[1])) {
        seenMounts.add(m[1]);
        disks.push({ mount: m[1], used_gb: Number(m[2]), total_gb: Number(m[3]) });
      }
    }

    const data = {
      ssh_ok: true,
      ssh_state: 'connected',
      gpus,
      ram,
      disks,
      uptime: uptimeRaw.replace(/^up\s+/i, ''),
      fetched_at: new Date().toISOString(),
    };
    metricsCache.set(key, { ts: Date.now(), data });
    return data;
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '').trim();
    const isAuth = /permission denied|publickey/i.test(stderr);
    const isFakeIp = /198\.18\./.test(stderr);
    const shortErr = stderr.split('\n').filter((l) => !l.startsWith('Warning:')).pop() || '连接超时或不可达';
    const data = {
      ssh_ok: false,
      ssh_state: isAuth ? 'unpaired' : 'unreachable',
      ssh_error: isAuth
        ? 'SSH 未配置免密登录'
        : isFakeIp
          ? '被本机代理 Fake-IP 阻断，请将 seetacloud.com 设为直连'
          : `SSH 异常: ${shortErr.slice(0, 60)}`,
      copy_id_cmd: parsed.copy_id_cmd,
      fetched_at: new Date().toISOString(),
    };
    metricsCache.set(key, { ts: Date.now(), data });
    return data;
  }
}

// ==================== 后台缺货排队抢卡队列 ====================

const queueState = {
  running: false,
  run_id: 0,
  acquired_seq: 0,
  target_uuid: '',
  target_label: '',
  base_interval: 30,
  current_interval: 30,
  attempts: 0,
  next_retry_at: null,
  status_text: '空闲',
  last_error: '',
  logs: [],
};

function pushLog(message, level = 'info') {
  const time = new Date().toTimeString().slice(0, 8);
  queueState.logs.unshift({ time, level, message });
  if (queueState.logs.length > 40) queueState.logs.length = 40;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sleepInterruptible(seconds, runId) {
  const end = Date.now() + seconds * 1000;
  queueState.next_retry_at = end;
  while (Date.now() < end) {
    if (!queueState.running || queueState.run_id !== runId) {
      queueState.next_retry_at = null;
      return false;
    }
    await sleep(500);
  }
  queueState.next_retry_at = null;
  return queueState.running && queueState.run_id === runId;
}

async function runQueueLoop(uuid, label, baseInterval, runId) {
  let interval = baseInterval;
  queueState.current_interval = interval;
  pushLog(`开始对 ${label} 排队抢 GPU（间隔 ${baseInterval}s）`, 'info');

  while (queueState.running && queueState.run_id === runId) {
    queueState.attempts += 1;
    const attempt = queueState.attempts;
    queueState.status_text = `第 ${attempt} 次尝试开机...`;

    try {
      await autodlRequest('POST', '/api/v1/instance/power_on', { instance_uuid: uuid }, { mutation: true });
      queueState.running = false;
      queueState.acquired_seq += 1;
      queueState.next_retry_at = null;
      queueState.last_error = '';
      queueState.status_text = '已成功触发 GPU 开机';
      pushLog(`第 ${attempt} 次成功抢到 GPU！实例 ${label} 正在开机`, 'success');
      return;
    } catch (err) {
      const kind = err instanceof AutoDLError ? err.kind : 'unknown';
      const msg = err?.message || String(err);
      queueState.last_error = msg;

      if (kind === 'auth' || kind === 'business') {
        queueState.running = false;
        queueState.next_retry_at = null;
        queueState.status_text = `已停止：${msg}`;
        pushLog(`第 ${attempt} 次终止：${msg}`, 'error');
        return;
      }

      if (kind === 'capacity' || kind === 'rate_limit') {
        interval = Math.min(300, Math.max(baseInterval, err.retryAfter || Math.round(interval * 1.4)));
        queueState.current_interval = interval;
        queueState.status_text = `暂无空闲 GPU，${interval}s 后重试`;
        pushLog(`第 ${attempt} 次未抢到：${msg}（${interval}s 后重试）`, 'warn');
      } else {
        interval = Math.min(300, Math.max(baseInterval, interval));
        queueState.current_interval = interval;
        queueState.status_text = `请求异常，${interval}s 后重试`;
        pushLog(`第 ${attempt} 次失败：${msg}`, 'warn');
      }
    }

    const cont = await sleepInterruptible(interval, runId);
    if (!cont) return;
  }
}

function stopQueue(reason = '已手动停止排队') {
  if (!queueState.running) return;
  queueState.running = false;
  queueState.run_id += 1;
  queueState.next_retry_at = null;
  queueState.status_text = reason;
  pushLog(reason, 'info');
}

// ==================== SidecarApp HTTP 路由 ====================

const app = new SidecarApp();

app.page('/', () => fs.readFileSync(INDEX_HTML_PATH, 'utf8'));

app.api('/api/state', async () => {
  const tokInfo = resolveToken();
  const panelCfg = readPanelConfig();
  const base = {
    ok: true,
    authenticated: Boolean(tokInfo.token),
    token_masked: maskToken(tokInfo.token),
    token_source: tokInfo.source,
    use_doh: panelCfg.use_doh,
    instances: [],
    error: '',
    queue: queueState,
    fetched_at: new Date().toISOString(),
  };

  if (!tokInfo.token) {
    return base;
  }

  try {
    base.instances = await fetchAllInstances();
  } catch (err) {
    base.error = err?.message || String(err);
    if (err instanceof AutoDLError && err.kind === 'auth') {
      base.auth_expired = true;
    }
  }
  return base;
});

app.api('/api/config/save', async (data = {}) => {
  try {
    const info = savePanelConfig({
      token: data.token,
      use_doh: data.use_doh,
      syncMcp: data.sync_mcp !== false,
    });
    if (info.doh_updated) {
      metricsCache.clear();
    }
    if (info.token_updated) {
      pushLog('已更新 AutoDL Token 配置', 'info');
    } else if (info.doh_updated) {
      pushLog(`已${info.use_doh ? '启用' : '关闭'} DoH 直连解析`, 'info');
    }
    return { ok: true, ...info };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

app.api('/api/config/clear', async () => {
  stopQueue('已清除本地 Token，排队停止');
  clearTokenConfig();
  return { ok: true };
});

app.api('/api/instance/power_on', async (data = {}) => {
  const uuid = String(data.uuid || '').trim();
  const noGpu = Boolean(data.no_gpu);
  if (!uuid) return { ok: false, error: '缺少实例 UUID' };

  try {
    const body = noGpu ? { instance_uuid: uuid, payload: 'non_gpu' } : { instance_uuid: uuid };
    await autodlRequest('POST', '/api/v1/instance/power_on', body, { mutation: true });
    pushLog(`已请求${noGpu ? '无卡模式' : 'GPU '}开机：${uuid.slice(0, 10)}`, 'success');
    return { ok: true };
  } catch (err) {
    const kind = err instanceof AutoDLError ? err.kind : 'unknown';
    const msg = err?.message || String(err);
    pushLog(`开机失败 (${uuid.slice(0, 10)})：${msg}`, 'warn');
    return { ok: false, kind, error: msg };
  }
});

app.api('/api/instance/power_off', async (data = {}) => {
  const uuid = String(data.uuid || '').trim();
  if (!uuid) return { ok: false, error: '缺少实例 UUID' };

  if (queueState.running && queueState.target_uuid === uuid) {
    stopQueue('执行关机，自动停止当前实例的抢卡排队');
  }

  try {
    await autodlRequest('POST', '/api/v1/instance/power_off', { instance_uuid: uuid }, { mutation: true });
    pushLog(`已请求关机：${uuid.slice(0, 10)}`, 'info');
    return { ok: true };
  } catch (err) {
    const msg = err?.message || String(err);
    pushLog(`关机失败 (${uuid.slice(0, 10)})：${msg}`, 'error');
    return { ok: false, error: msg };
  }
});

app.api('/api/queue/start', async (data = {}) => {
  const uuid = String(data.uuid || '').trim();
  if (!uuid) return { ok: false, error: '请选择要排队抢卡的实例' };
  const label = String(data.label || uuid.slice(0, 10));
  const interval = Math.max(15, Math.min(300, Number(data.interval || 30)));

  queueState.run_id += 1;
  const runId = queueState.run_id;
  queueState.running = true;
  queueState.target_uuid = uuid;
  queueState.target_label = label;
  queueState.base_interval = interval;
  queueState.current_interval = interval;
  queueState.attempts = 0;
  queueState.next_retry_at = null;
  queueState.last_error = '';
  queueState.status_text = '准备排队...';

  runQueueLoop(uuid, label, interval, runId).catch((err) => {
    queueState.running = false;
    queueState.status_text = `异常退出：${err?.message || err}`;
    pushLog(`排队异常退出：${err?.message || err}`, 'error');
  });

  return { ok: true, queue: queueState };
});

app.api('/api/queue/stop', async () => {
  stopQueue('已手动停止排队');
  return { ok: true, queue: queueState };
});

app.api('/api/open-console', async (data = {}) => {
  const target = data?.page === 'market'
    ? 'https://www.autodl.com/market/list'
    : 'https://www.autodl.com/console/instance/list';
  openExternalUrl(target);
  return { ok: true };
});

app.api('/api/market', async (data = {}) => {
  const gpuName = String(data?.gpu_name || '').trim();
  if (data?.force) {
    marketCache.delete(gpuName || '__ALL__');
  }
  try {
    const market = await fetchMarketMachines(gpuName);
    return { ok: true, gpu_filter: gpuName, ...market };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

app.api('/api/instance/metrics', async (data = {}) => {
  const uuid = String(data?.uuid || '').trim();
  const sshCommand = String(data?.ssh_command || '').trim();
  if (!sshCommand) return { ok: false, error: '缺少 SSH 地址' };
  const metrics = await probeInstanceMetrics(uuid, sshCommand, { force: Boolean(data?.force) });
  return { ok: true, uuid, metrics };
});

app.run();
