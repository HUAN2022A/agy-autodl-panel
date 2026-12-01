#!/usr/bin/env node
import { startWebServer } from './server.mjs';

function printHelp() {
  console.log(`AutoDL 算力面板 - 独立本地 Web 服务

用法:
  agy-autodl-panel [选项]
  node adapters/web/cli.mjs [选项]

选项:
  --port, -p <port>   监听端口 (默认: 17890，传 0 使用随机端口)
  --host, -H <host>   监听地址 (默认: 127.0.0.1)
  --no-open           启动后不自动打开系统浏览器
  --help, -h          显示此帮助信息
`);
}

function parseArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    port: 17890,
    openBrowser: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--no-open') {
      opts.openBrowser = false;
    } else if (arg === '--port' || arg === '-p') {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error('缺少 --port 参数值');
      }
      opts.port = parsePort(next);
    } else if (arg.startsWith('--port=')) {
      opts.port = parsePort(arg.slice('--port='.length));
    } else if (arg === '--host' || arg === '-H') {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error('缺少 --host 参数值');
      }
      opts.host = next;
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  return opts;
}

function parsePort(value) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`无效的端口号: ${value}（需要 0-65535 的整数）`);
  }
  return num;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[agy-autodl-panel] ${err.message}`);
    console.error('使用 --help 查看可用选项。');
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const { url, close } = await startWebServer({
    host: opts.host,
    port: opts.port,
    openBrowser: opts.openBrowser,
  });

  console.log(`[agy-autodl-panel] 本地 Web 面板已启动: ${url}`);
  console.log('[agy-autodl-panel] 按 Ctrl+C 停止服务。');

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n[agy-autodl-panel] 收到 ${signal}，正在优雅关闭服务...`);
    try {
      await close();
    } catch (err) {
      console.error('[agy-autodl-panel] 关闭服务时出错:', err?.message || err);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[agy-autodl-panel] 启动失败:', err?.message || err);
  process.exit(1);
});
