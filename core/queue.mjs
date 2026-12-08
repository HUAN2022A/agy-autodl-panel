import { AutoDLError } from './autodl-api.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const QUEUE_PRESETS = {
  turbo: {
    label: '极速',
    base_interval: 3,
    jitter_max: 0.8,
    rate_limit_min: 20,
    rate_limit_max: 180,
  },
  balanced: {
    label: '标准',
    base_interval: 8,
    jitter_max: 1.5,
    rate_limit_min: 30,
    rate_limit_max: 300,
  },
  safe: {
    label: '稳妥',
    base_interval: 20,
    jitter_max: 2.5,
    rate_limit_min: 60,
    rate_limit_max: 300,
  },
};

export function createQueueManager({ autodlRequest, fetchInstanceHostAvailability } = {}) {
  const queueState = {
    running: false,
    run_id: 0,
    acquired_seq: 0,
    target_uuid: '',
    target_label: '',
    preset: 'balanced',
    preset_label: QUEUE_PRESETS.balanced.label,
    base_interval: QUEUE_PRESETS.balanced.base_interval,
    current_interval: QUEUE_PRESETS.balanced.base_interval,
    attempts: 0,
    power_attempts: 0,
    host_idle_gpus: null,
    host_total_gpus: null,
    req_gpu_amount: 1,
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

  async function sleepInterruptible(seconds, runId) {
    const end = Date.now() + Math.round(seconds * 1000);
    queueState.next_retry_at = end;
    while (Date.now() < end) {
      if (!queueState.running || queueState.run_id !== runId) {
        queueState.next_retry_at = null;
        return false;
      }
      await sleep(Math.min(500, Math.max(10, end - Date.now())));
    }
    queueState.next_retry_at = null;
    return queueState.running && queueState.run_id === runId;
  }

  async function runQueueLoop(uuid, label, baseInterval, presetCfg, runId) {
    let interval = baseInterval;
    let lastLoggedIdle;
    queueState.current_interval = interval;
    pushLog(`开始对 ${label} 排队抢 GPU [${presetCfg.label} · ${baseInterval}s]`, 'info');

    while (queueState.running && queueState.run_id === runId) {
      queueState.attempts += 1;
      const attempt = queueState.attempts;
      let sleepSeconds = interval;
      let struckThisRound = false;

      try {
        if (typeof fetchInstanceHostAvailability === 'function') {
          queueState.status_text = `第 ${attempt} 轮盯梢宿主机空卡...`;
          const info = await fetchInstanceHostAvailability(uuid);

          // 请求恢复正常，若之前处于 429 退避则立即恢复恒定 baseInterval
          interval = baseInterval;
          queueState.current_interval = interval;

          if (!info || !info.found) {
            queueState.running = false;
            queueState.next_retry_at = null;
            queueState.last_error = '未找到该实例';
            queueState.status_text = '已停止：未找到该实例';
            pushLog(`第 ${attempt} 轮终止：未找到该实例`, 'error');
            return;
          }

          if (info.status === 'running' && info.start_mode !== 'non_gpu') {
            queueState.running = false;
            queueState.acquired_seq += 1;
            queueState.next_retry_at = null;
            queueState.last_error = '';
            queueState.status_text = '实例已在 GPU 模式运行中';
            pushLog(`实例 ${label} 已处于 GPU 运行中，排队自动完成`, 'success');
            return;
          }

          const idle = typeof info.gpu_idle_num === 'number' ? info.gpu_idle_num : null;
          const total = typeof info.gpu_all_num === 'number' ? info.gpu_all_num : null;
          const reqAmt =
            typeof info.req_gpu_amount === 'number' && info.req_gpu_amount > 0 ? info.req_gpu_amount : 1;

          queueState.host_idle_gpus = idle;
          queueState.host_total_gpus = total;
          queueState.req_gpu_amount = reqAmt;

          if (idle !== null && idle < reqAmt) {
            queueState.last_error = '';
            const totalStr = total !== null ? `/${total}` : '';
            queueState.status_text = `盯梢中 · 宿主机空闲 ${idle}${totalStr} 卡（${baseInterval}s 后再查）`;
            if (attempt === 1 || idle !== lastLoggedIdle || attempt % 20 === 0) {
              pushLog(`盯梢 #${attempt}：宿主机空闲 ${idle}${totalStr} 卡（需 ${reqAmt} 卡），保持 ${baseInterval}s 盯梢`, 'info');
              lastLoggedIdle = idle;
            }
            sleepSeconds = interval + Math.random() * presetCfg.jitter_max;
          } else {
            // 发现宿主机有足够空卡（或接口未返回空闲数时兜底），0 延迟立刻瞬发开机！
            struckThisRound = idle !== null;
            queueState.power_attempts += 1;
            if (struckThisRound) {
              const totalStr = total !== null ? `/${total}` : '';
              queueState.status_text = `发现空卡 ${idle}${totalStr}，瞬发 GPU 开机...`;
              pushLog(`第 ${attempt} 轮发现宿主机空闲 ${idle}${totalStr} 卡，立刻瞬发开机！`, 'info');
              lastLoggedIdle = idle;
            } else {
              queueState.status_text = `第 ${attempt} 次尝试开机...`;
            }

            await autodlRequest('POST', '/api/v1/instance/power_on', { instance_uuid: uuid }, { mutation: true });
            queueState.running = false;
            queueState.acquired_seq += 1;
            queueState.next_retry_at = null;
            queueState.last_error = '';
            queueState.status_text = '已成功触发 GPU 开机';
            pushLog(`第 ${attempt} 轮成功抢到 GPU！实例 ${label} 正在开机`, 'success');
            return;
          }
        } else {
          // 兼容退化模式：未注入 fetchInstanceHostAvailability 时直接 power_on
          queueState.power_attempts += 1;
          queueState.status_text = `第 ${attempt} 次尝试开机...`;
          await autodlRequest('POST', '/api/v1/instance/power_on', { instance_uuid: uuid }, { mutation: true });
          queueState.running = false;
          queueState.acquired_seq += 1;
          queueState.next_retry_at = null;
          queueState.last_error = '';
          queueState.status_text = '已成功触发 GPU 开机';
          pushLog(`第 ${attempt} 次成功抢到 GPU！实例 ${label} 正在开机`, 'success');
          return;
        }
      } catch (err) {
        const kind = err instanceof AutoDLError ? err.kind : 'unknown';
        const msg = err?.message || String(err);
        queueState.last_error = msg;

        if (kind === 'auth' || kind === 'business') {
          queueState.running = false;
          queueState.next_retry_at = null;
          queueState.status_text = `已停止：${msg}`;
          pushLog(`第 ${attempt} 轮终止：${msg}`, 'error');
          return;
        }

        if (kind === 'capacity') {
          interval = baseInterval;
          queueState.current_interval = interval;
          if (struckThisRound) {
            queueState.status_text = `瞬发开机被抢先，${interval}s 后继续盯梢`;
            pushLog(`第 ${attempt} 轮发现空卡但瞬发开机被抢先，继续盯梢…`, 'warn');
          } else {
            queueState.status_text = `暂无空闲 GPU，${interval}s 后重试`;
            pushLog(`第 ${attempt} 次未抢到：${msg}（${interval}s 后重试）`, 'warn');
          }
          sleepSeconds = interval + Math.random() * presetCfg.jitter_max;
        } else if (kind === 'rate_limit') {
          interval = Math.min(
            presetCfg.rate_limit_max,
            Math.max(presetCfg.rate_limit_min, err.retryAfter || Math.round(interval * 2))
          );
          queueState.current_interval = interval;
          queueState.status_text = `触发限流，${interval}s 后退避重试`;
          pushLog(`第 ${attempt} 轮触发限流退避：${msg}（${interval}s 后重试）`, 'warn');
          sleepSeconds = interval;
        } else {
          interval = Math.min(300, Math.max(baseInterval, interval));
          queueState.current_interval = interval;
          queueState.status_text = `请求异常，${interval}s 后重试`;
          pushLog(`第 ${attempt} 轮失败：${msg}`, 'warn');
          sleepSeconds = interval;
        }
      }

      const cont = await sleepInterruptible(sleepSeconds, runId);
      if (!cont) return;
    }
  }

  function startQueue({ uuid, label, preset = 'balanced', interval } = {}) {
    const cleanUuid = String(uuid || '').trim();
    if (!cleanUuid) {
      return { ok: false, error: '请选择要排队抢卡的实例' };
    }
    const presetKey = Object.prototype.hasOwnProperty.call(QUEUE_PRESETS, preset) ? preset : 'balanced';
    const presetCfg = QUEUE_PRESETS[presetKey];
    const resolvedLabel = String(label || cleanUuid.slice(0, 10));
    const hasExplicitInterval =
      interval !== undefined && interval !== null && interval !== '' && Number.isFinite(Number(interval));
    const resolvedInterval = hasExplicitInterval
      ? Math.max(3, Math.min(300, Number(interval)))
      : presetCfg.base_interval;

    queueState.run_id += 1;
    const runId = queueState.run_id;
    queueState.running = true;
    queueState.target_uuid = cleanUuid;
    queueState.target_label = resolvedLabel;
    queueState.preset = presetKey;
    queueState.preset_label = presetCfg.label;
    queueState.base_interval = resolvedInterval;
    queueState.current_interval = resolvedInterval;
    queueState.attempts = 0;
    queueState.power_attempts = 0;
    queueState.host_idle_gpus = null;
    queueState.host_total_gpus = null;
    queueState.req_gpu_amount = 1;
    queueState.next_retry_at = null;
    queueState.last_error = '';
    queueState.status_text = '准备排队...';

    runQueueLoop(cleanUuid, resolvedLabel, resolvedInterval, presetCfg, runId).catch((err) => {
      queueState.running = false;
      queueState.status_text = `异常退出：${err?.message || err}`;
      pushLog(`排队异常退出：${err?.message || err}`, 'error');
    });

    return { ok: true, queue: queueState };
  }

  function stopQueue(reason = '已手动停止排队') {
    if (!queueState.running) return;
    queueState.running = false;
    queueState.run_id += 1;
    queueState.next_retry_at = null;
    queueState.status_text = reason;
    pushLog(reason, 'info');
  }

  return {
    state: queueState,
    pushLog,
    startQueue,
    stopQueue,
  };
}
