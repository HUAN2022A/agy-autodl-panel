import { AutoDLError } from './autodl-api.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createMarketWatcher({ fetchMarketMachines } = {}) {
  const watchState = {
    running: false,
    run_id: 0,
    found_seq: 0,
    gpu_name: '',
    region_name: '',
    min_gpus: 1,
    max_price: null,
    interval: 15,
    current_interval: 15,
    attempts: 0,
    next_retry_at: null,
    status_text: '空闲',
    last_error: '',
    matched_machines: [],
    logs: [],
  };

  function pushLog(message, level = 'info') {
    const time = new Date().toTimeString().slice(0, 8);
    watchState.logs.unshift({ time, level, message });
    if (watchState.logs.length > 30) watchState.logs.length = 30;
  }

  async function sleepInterruptible(seconds, runId) {
    const end = Date.now() + Math.round(seconds * 1000);
    watchState.next_retry_at = end;
    while (Date.now() < end) {
      if (!watchState.running || watchState.run_id !== runId) {
        watchState.next_retry_at = null;
        return false;
      }
      await sleep(Math.min(500, Math.max(10, end - Date.now())));
    }
    watchState.next_retry_at = null;
    return watchState.running && watchState.run_id === runId;
  }

  async function runWatchLoop({ gpuName, regionName, minGpus, maxPrice, baseInterval, runId }) {
    let currentInterval = baseInterval;
    watchState.current_interval = currentInterval;
    const regionHint = regionName ? ` · ${regionName}` : '';
    const priceHint = maxPrice !== null ? ` · <=¥${maxPrice}/h` : '';
    pushLog(`开始盯梢市场空卡：${gpuName}${regionHint}${priceHint}（间隔 ${baseInterval}s）`, 'info');

    while (watchState.running && watchState.run_id === runId) {
      watchState.attempts += 1;
      const attempt = watchState.attempts;
      let sleepSeconds = currentInterval;

      try {
        watchState.status_text = `第 ${attempt} 轮查询 ${gpuName} 空卡...`;
        const market = await fetchMarketMachines(gpuName, { force: true });

        // 请求成功，若此前处于 429 退避则恢复恒定 baseInterval
        currentInterval = baseInterval;
        watchState.current_interval = currentInterval;

        const machines = Array.isArray(market?.machines) ? market.machines : [];
        const regionNeedle = regionName.toLowerCase();
        const matched = machines.filter((m) => {
          if (typeof m?.gpu_idle_num !== 'number' || m.gpu_idle_num < minGpus) return false;
          if (regionNeedle && !String(m?.region_name || '').toLowerCase().includes(regionNeedle)) {
            return false;
          }
          if (maxPrice !== null) {
            if (typeof m?.payg_yuan_per_hour !== 'number' || m.payg_yuan_per_hour > maxPrice) {
              return false;
            }
          }
          return true;
        });

        if (matched.length > 0) {
          watchState.running = false;
          watchState.found_seq += 1;
          watchState.matched_machines = matched.slice(0, 5);
          watchState.next_retry_at = null;
          watchState.last_error = '';
          watchState.status_text = '发现可用空卡！请尽快前往租用/克隆';
          pushLog(`第 ${attempt} 轮命中 ${matched.length} 台可用 ${gpuName} 空卡！`, 'success');
          return;
        }

        watchState.last_error = '';
        watchState.status_text = `盯梢中 · 暂无符合条件的 ${gpuName} 空卡（${baseInterval}s 后再查）`;
        if (attempt === 1 || attempt % 20 === 0) {
          pushLog(`市场盯梢 #${attempt}：暂无符合条件的 ${gpuName} 空卡，保持 ${baseInterval}s 盯梢`, 'info');
        }
        sleepSeconds = currentInterval + Math.random() * 2;
      } catch (err) {
        const kind = err instanceof AutoDLError ? err.kind : 'unknown';
        const msg = err?.message || String(err);
        watchState.last_error = msg;

        if (kind === 'auth') {
          watchState.running = false;
          watchState.next_retry_at = null;
          watchState.status_text = `已停止：${msg}`;
          pushLog(`第 ${attempt} 轮终止：${msg}`, 'error');
          return;
        }

        if (kind === 'rate_limit') {
          currentInterval = Math.min(300, Math.max(30, err.retryAfter || Math.round(currentInterval * 2)));
          watchState.current_interval = currentInterval;
          watchState.status_text = `触发限流，${currentInterval}s 后退避重试`;
          pushLog(`第 ${attempt} 轮触发限流退避：${msg}（${currentInterval}s 后重试）`, 'warn');
          sleepSeconds = currentInterval;
        } else {
          watchState.status_text = `查询异常，${currentInterval}s 后重试`;
          pushLog(`第 ${attempt} 轮查询失败：${msg}`, 'warn');
          sleepSeconds = currentInterval;
        }
      }

      const cont = await sleepInterruptible(sleepSeconds, runId);
      if (!cont) return;
    }
  }

  function startWatch({ gpu_name, region_name = '', min_gpus = 1, max_price = null, interval = 15 } = {}) {
    const cleanGpu = String(gpu_name || '').trim();
    if (!cleanGpu) {
      return { ok: false, error: '请先选择要盯梢的具体显卡型号' };
    }
    const cleanRegion = String(region_name || '').trim();
    const resolvedMinGpus =
      min_gpus !== undefined && min_gpus !== null && min_gpus !== '' && Number.isFinite(Number(min_gpus))
        ? Math.max(1, Math.min(8, Math.floor(Number(min_gpus))))
        : 1;
    const rawPrice =
      max_price !== undefined && max_price !== null && max_price !== '' ? Number(max_price) : null;
    const resolvedMaxPrice =
      rawPrice !== null && Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null;
    const resolvedInterval =
      interval !== undefined && interval !== null && interval !== '' && Number.isFinite(Number(interval))
        ? Math.max(10, Math.min(300, Number(interval)))
        : 15;

    watchState.run_id += 1;
    const runId = watchState.run_id;
    watchState.running = true;
    watchState.gpu_name = cleanGpu;
    watchState.region_name = cleanRegion;
    watchState.min_gpus = resolvedMinGpus;
    watchState.max_price = resolvedMaxPrice;
    watchState.interval = resolvedInterval;
    watchState.current_interval = resolvedInterval;
    watchState.attempts = 0;
    watchState.next_retry_at = null;
    watchState.last_error = '';
    watchState.matched_machines = [];
    watchState.status_text = '准备盯梢市场空卡...';

    runWatchLoop({
      gpuName: cleanGpu,
      regionName: cleanRegion,
      minGpus: resolvedMinGpus,
      maxPrice: resolvedMaxPrice,
      baseInterval: resolvedInterval,
      runId,
    }).catch((err) => {
      watchState.running = false;
      watchState.status_text = `异常退出：${err?.message || err}`;
      pushLog(`市场盯梢异常退出：${err?.message || err}`, 'error');
    });

    return { ok: true, market_watch: watchState };
  }

  function stopWatch(reason = '已手动停止市场盯梢') {
    if (!watchState.running) return;
    watchState.running = false;
    watchState.run_id += 1;
    watchState.next_retry_at = null;
    watchState.status_text = reason;
    pushLog(reason, 'info');
  }

  return {
    state: watchState,
    pushLog,
    startWatch,
    stopWatch,
  };
}
