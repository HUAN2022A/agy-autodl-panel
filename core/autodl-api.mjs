export const AUTODL_BASE = 'https://www.autodl.com';

export const CAPACITY_MESSAGES = [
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

export const TERMINAL_CODES = {
  AuthorizeFailed: '登录凭证已失效，请重新复制 AutoDL 控制台 Token',
  TORecharge: '账户余额不足，请前往 AutoDL 充值后重试',
  TORealName: '账号需要先完成实名认证',
};

export const HOT_GPU_FILTERS = [
  'RTX 4090',
  'RTX 4090D',
  'RTX 3090',
];

export const MARKET_CACHE_TTL_MS = 60_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class AutoDLError extends Error {
  constructor(kind, message, { retryAfter = null } = {}) {
    super(message);
    this.kind = kind;
    this.retryAfter = retryAfter;
  }
}

export function createAutoDLClient({ resolveToken }) {
  const marketCache = new Map();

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
      const machine =
        data.machine_info_snapshot && typeof data.machine_info_snapshot === 'object'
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
            gpu_idle_num: typeof row.gpu_idle_num === 'number' ? row.gpu_idle_num : null,
            gpu_all_num: typeof row.gpu_all_num === 'number' ? row.gpu_all_num : null,
            ssh_command: typeof row.ssh_command === 'string' ? row.ssh_command : null,
            expired_at: row.expired_at || null,
          };
        })
      );
      enriched.push(...items);
    }

    return enriched;
  }

  async function fetchInstanceHostAvailability(uuid) {
    const data = await autodlRequest('POST', '/api/v1/instance', {
      page_index: 1,
      page_size: 100,
      status: [],
      charge_type: [],
      sub_name: '',
      unbind_sub_user: false,
    });
    const rows = Array.isArray(data?.list) ? data.list : [];
    const row = rows.find((r) => String(r?.uuid || '') === uuid);
    if (!row) {
      return { found: false };
    }
    return {
      found: true,
      status: String(row.status || 'unknown'),
      start_mode: row.start_mode ? String(row.start_mode) : null,
      gpu_idle_num: typeof row.gpu_idle_num === 'number' ? row.gpu_idle_num : null,
      gpu_all_num: typeof row.gpu_all_num === 'number' ? row.gpu_all_num : null,
      req_gpu_amount: typeof row.req_gpu_amount === 'number' && row.req_gpu_amount > 0 ? row.req_gpu_amount : 1,
      machine_alias: String(row.machine_alias || ''),
    };
  }

  function clearMarketCache(gpuName = null) {
    if (gpuName === null) {
      marketCache.clear();
    } else {
      marketCache.delete(gpuName || '__ALL__');
    }
  }

  async function fetchMarketMachines(gpuName = '', { force = false } = {}) {
    const cacheKey = gpuName || '__ALL__';
    if (force) {
      marketCache.delete(cacheKey);
    }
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

  return {
    autodlRequest,
    fetchHardwareSnapshot,
    fetchAllInstances,
    fetchInstanceHostAvailability,
    fetchMarketMachines,
    clearMarketCache,
  };
}
