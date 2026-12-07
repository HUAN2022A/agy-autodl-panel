import { AutoDLError } from './autodl-api.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const QUEUE_PRESETS = {
  turbo: {
    label: '极速',
    base_interval: 5,
    capacity_factor: 1.15,
    capacity_max: 30,
    jitter_max: 1.5,
    rate_limit_min: 30,
    rate_limit_max: 180,
  },
  balanced: {
    label: '标准',
    base_interval: 15,
    capacity_factor: 1.25,
    capacity_max: 90,
    jitter_max: 2,
    rate_limit_min: 30,
    rate_limit_max: 300,
  },
  safe: {
    label: '稳妥',
    base_interval: 30,
    capacity_factor: 1.4,
    capacity_max: 300,
    jitter_max: 3,
    rate_limit_min: 60,
    rate_limit_max: 300,
  },
};

export function createQueueManager({ autodlRequest }) {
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
    queueState.current_interval = interval;
    pushLog(`开始对 ${label} 排队抢 GPU [${presetCfg.label} · ${baseInterval}s]`, 'info');

    while (queueState.running && queueState.run_id === runId) {
      queueState.attempts += 1;
      const attempt = queueState.attempts;
      queueState.status_text = `第 ${attempt} 次尝试开机...`;

      let sleepSeconds = interval;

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

        if (kind === 'capacity') {
          interval = Math.min(
            presetCfg.capacity_max,
            Math.max(baseInterval, Math.round(interval * presetCfg.capacity_factor))
          );
          queueState.current_interval = interval;
          queueState.status_text = `暂无空闲 GPU，${interval}s 后重试`;
          pushLog(`第 ${attempt} 次未抢到：${msg}（${interval}s 后重试）`, 'warn');
          sleepSeconds = interval + Math.random() * presetCfg.jitter_max;
        } else if (kind === 'rate_limit') {
          interval = Math.min(
            presetCfg.rate_limit_max,
            Math.max(presetCfg.rate_limit_min, err.retryAfter || Math.round(interval * 2))
          );
          queueState.current_interval = interval;
          queueState.status_text = `触发限流，${interval}s 后退避重试`;
          pushLog(`第 ${attempt} 次触发限流退避：${msg}（${interval}s 后重试）`, 'warn');
          sleepSeconds = interval;
        } else {
          interval = Math.min(300, Math.max(baseInterval, interval));
          queueState.current_interval = interval;
          queueState.status_text = `请求异常，${interval}s 后重试`;
          pushLog(`第 ${attempt} 次失败：${msg}`, 'warn');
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
      ? Math.max(5, Math.min(300, Number(interval)))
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
