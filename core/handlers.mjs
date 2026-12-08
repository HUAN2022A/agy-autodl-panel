import { AutoDLError, createAutoDLClient } from './autodl-api.mjs';
import { createConfigStore, maskToken, openExternalUrl } from './config.mjs';
import { createMarketWatcher } from './market-watch.mjs';
import { createQueueManager } from './queue.mjs';
import { createSshMetrics, openSshInTerminal } from './ssh-metrics.mjs';

export function createApiHandlers({ dataDir } = {}) {
  const configStore = createConfigStore({ dataDir });
  const api = createAutoDLClient({ resolveToken: () => configStore.resolveToken() });
  const sshMetrics = createSshMetrics({ getUseDoh: () => configStore.readPanelConfig().use_doh });
  const queue = createQueueManager({
    autodlRequest: api.autodlRequest,
    fetchInstanceHostAvailability: api.fetchInstanceHostAvailability,
  });
  const marketWatcher = createMarketWatcher({
    fetchMarketMachines: api.fetchMarketMachines,
  });

  return {
    '/api/state': async () => {
      const tokInfo = configStore.resolveToken();
      const panelCfg = configStore.readPanelConfig();
      const base = {
        ok: true,
        authenticated: Boolean(tokInfo.token),
        token_masked: maskToken(tokInfo.token),
        token_source: tokInfo.source,
        use_doh: panelCfg.use_doh,
        instances: [],
        error: '',
        queue: queue.state,
        market_watch: marketWatcher.state,
        fetched_at: new Date().toISOString(),
      };

      if (!tokInfo.token) {
        return base;
      }

      try {
        base.instances = await api.fetchAllInstances();
      } catch (err) {
        base.error = err?.message || String(err);
        if (err instanceof AutoDLError && err.kind === 'auth') {
          base.auth_expired = true;
        }
      }
      return base;
    },

    '/api/config/save': async (data = {}) => {
      try {
        const info = configStore.savePanelConfig({
          token: data?.token,
          use_doh: data?.use_doh,
          syncMcp: data?.sync_mcp !== false,
        });
        if (info.doh_updated) {
          sshMetrics.clearMetricsCache();
        }
        if (info.token_updated) {
          queue.pushLog('已更新 AutoDL Token 配置', 'info');
        } else if (info.doh_updated) {
          queue.pushLog(`已${info.use_doh ? '启用' : '关闭'} DoH 直连解析`, 'info');
        }
        return { ok: true, ...info };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },

    '/api/config/clear': async () => {
      queue.stopQueue('已清除本地 Token，排队停止');
      marketWatcher.stopWatch('已清除本地 Token，市场盯梢停止');
      configStore.clearTokenConfig();
      return { ok: true };
    },

    '/api/instance/power_on': async (data = {}) => {
      const uuid = String(data?.uuid || '').trim();
      const noGpu = Boolean(data?.no_gpu);
      if (!uuid) return { ok: false, error: '缺少实例 UUID' };

      try {
        const body = noGpu ? { instance_uuid: uuid, payload: 'non_gpu' } : { instance_uuid: uuid };
        await api.autodlRequest('POST', '/api/v1/instance/power_on', body, { mutation: true });
        queue.pushLog(`已请求${noGpu ? '无卡模式' : 'GPU '}开机：${uuid.slice(0, 10)}`, 'success');
        return { ok: true };
      } catch (err) {
        const kind = err instanceof AutoDLError ? err.kind : 'unknown';
        const msg = err?.message || String(err);
        queue.pushLog(`开机失败 (${uuid.slice(0, 10)})：${msg}`, 'warn');
        return { ok: false, kind, error: msg };
      }
    },

    '/api/instance/power_off': async (data = {}) => {
      const uuid = String(data?.uuid || '').trim();
      if (!uuid) return { ok: false, error: '缺少实例 UUID' };

      if (queue.state.running && queue.state.target_uuid === uuid) {
        queue.stopQueue('执行关机，自动停止当前实例的抢卡排队');
      }

      try {
        await api.autodlRequest('POST', '/api/v1/instance/power_off', { instance_uuid: uuid }, { mutation: true });
        queue.pushLog(`已请求关机：${uuid.slice(0, 10)}`, 'info');
        return { ok: true };
      } catch (err) {
        const msg = err?.message || String(err);
        queue.pushLog(`关机失败 (${uuid.slice(0, 10)})：${msg}`, 'error');
        return { ok: false, error: msg };
      }
    },

    '/api/queue/start': async (data = {}) => {
      return queue.startQueue({
        uuid: data?.uuid,
        label: data?.label,
        preset: data?.preset,
        interval: data?.interval,
      });
    },

    '/api/queue/stop': async () => {
      queue.stopQueue('已手动停止排队');
      return { ok: true, queue: queue.state };
    },

    '/api/queue/status': async () => {
      return { ok: true, queue: queue.state };
    },

    '/api/open-console': async (data = {}) => {
      const target =
        data?.page === 'market'
          ? 'https://www.autodl.com/market/list'
          : 'https://www.autodl.com/console/instance/list';
      openExternalUrl(target);
      return { ok: true };
    },

    '/api/market': async (data = {}) => {
      const gpuName = String(data?.gpu_name || '').trim();
      try {
        const market = await api.fetchMarketMachines(gpuName, { force: Boolean(data?.force) });
        return { ok: true, gpu_filter: gpuName, ...market };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },

    '/api/market/watch/start': async (data = {}) => {
      return marketWatcher.startWatch({
        gpu_name: data?.gpu_name,
        region_name: data?.region_name,
        min_gpus: data?.min_gpus,
        max_price: data?.max_price,
        interval: data?.interval,
      });
    },

    '/api/market/watch/stop': async () => {
      marketWatcher.stopWatch('已手动停止市场盯梢');
      return { ok: true, market_watch: marketWatcher.state };
    },

    '/api/market/watch/status': async () => {
      return { ok: true, market_watch: marketWatcher.state };
    },

    '/api/instance/metrics': async (data = {}) => {
      const uuid = String(data?.uuid || '').trim();
      const sshCommand = String(data?.ssh_command || '').trim();
      if (!sshCommand) return { ok: false, error: '缺少 SSH 地址' };
      const metrics = await sshMetrics.probeInstanceMetrics(uuid, sshCommand, { force: Boolean(data?.force) });
      return { ok: true, uuid, metrics };
    },

    '/api/instance/open_ssh': async (data = {}) => {
      return openSshInTerminal(data?.ssh_command);
    },
  };
}
