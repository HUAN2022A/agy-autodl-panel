import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const METRICS_CACHE_TTL_MS = 15_000;
export const DOH_CACHE_TTL_MS = 10 * 60_000;

const IS_WIN = process.platform === 'win32';
const SSH_BIN = IS_WIN ? 'ssh' : (fs.existsSync('/usr/bin/ssh') ? '/usr/bin/ssh' : 'ssh');
const CONTROL_DIR = IS_WIN ? '' : '/tmp/ag-adl';

if (!IS_WIN) {
  try {
    fs.mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });
  } catch {}
}

export function resolveDefaultSshKey() {
  const sshDir = path.join(os.homedir(), '.ssh');
  for (const name of ['id_ed25519', 'id_rsa']) {
    const keyPath = path.join(sshDir, name);
    if (fs.existsSync(keyPath)) return keyPath;
  }
  return null;
}

export function resolveDefaultSshPubKey() {
  const sshDir = path.join(os.homedir(), '.ssh');
  for (const name of ['id_ed25519.pub', 'id_rsa.pub']) {
    const pubPath = path.join(sshDir, name);
    if (fs.existsSync(pubPath)) return pubPath;
  }
  return null;
}

export function parseSshCommand(sshCmd) {
  if (typeof sshCmd !== 'string') return null;
  const raw = sshCmd.trim();
  if (!raw || /[\r\n\0]/.test(raw)) return null;
  // 严格白名单：仅允许标准 ssh 命令字符，拒绝任何 shell 元字符、引号、换行等
  if (!/^[a-zA-Z0-9._@\-\s]+$/.test(raw)) return null;

  const tokens = raw.split(/\s+/);
  let idx = 0;
  if (tokens[0] === 'ssh') {
    idx = 1;
  }

  let port = null;
  let targetToken = null;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === '-p') {
      if (port !== null || idx + 1 >= tokens.length) return null;
      const nextTok = tokens[idx + 1];
      if (!/^\d{1,5}$/.test(nextTok)) return null;
      port = nextTok;
      idx += 2;
    } else if (/^-p\d{1,5}$/.test(tok)) {
      if (port !== null) return null;
      port = tok.slice(2);
      idx += 1;
    } else if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(tok)) {
      if (targetToken !== null) return null;
      targetToken = tok;
      idx += 1;
    } else {
      // 拒绝任何多余参数或未知选项
      return null;
    }
  }

  if (!targetToken) return null;
  const finalPort = port || '22';
  const portNum = Number(finalPort);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;

  const [user, host] = targetToken.split('@');
  if (!user || !host || user.startsWith('-') || host.startsWith('-')) return null;

  const target = `${user}@${host}`;
  const existingPubKey = resolveDefaultSshPubKey();
  const pubKeyName = existingPubKey ? path.basename(existingPubKey) : 'id_ed25519.pub';
  const copyIdCmd = IS_WIN
    ? `type $env:USERPROFILE\\.ssh\\${pubKeyName} | ssh -p ${finalPort} ${target} "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"`
    : `ssh-copy-id -i ~/.ssh/${pubKeyName} -p ${finalPort} ${target}`;
  return {
    port: finalPort,
    user,
    host,
    target,
    copy_id_cmd: copyIdCmd,
  };
}

function findExecutableInPath(binName) {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function openSshInTerminal(sshCmd) {
  const parsed = parseSshCommand(sshCmd);
  if (!parsed) {
    return { ok: false, error: '无效的 SSH 连接地址' };
  }
  const { port, user, host, target } = parsed;
  if (
    !/^\d{1,5}$/.test(port) ||
    !/^[a-zA-Z0-9._-]+$/.test(user) ||
    !/^[a-zA-Z0-9._-]+$/.test(host) ||
    user.startsWith('-') ||
    host.startsWith('-')
  ) {
    return { ok: false, error: 'SSH 参数包含非法字符' };
  }

  const cleanCmd = `ssh -p ${port} ${target}`;

  try {
    if (process.platform === 'darwin') {
      const child = spawn(
        'osascript',
        [
          '-e', 'tell application "Terminal"',
          '-e', `do script "${cleanCmd}"`,
          '-e', 'activate',
          '-e', 'end tell',
        ],
        { detached: true, stdio: 'ignore' }
      );
      child.on('error', () => {});
      child.unref();
      return { ok: true, command: cleanCmd };
    }

    if (process.platform === 'win32') {
      const child = spawn(
        'cmd',
        ['/c', 'start', '', 'powershell', '-NoExit', '-Command', cleanCmd],
        { detached: true, stdio: 'ignore', windowsHide: true }
      );
      child.on('error', () => {});
      child.unref();
      return { ok: true, command: cleanCmd };
    }

    const linuxTerminals = [
      { bin: 'gnome-terminal', args: ['--', 'ssh', '-p', port, target] },
      { bin: 'konsole', args: ['-e', 'ssh', '-p', port, target] },
      { bin: 'xfce4-terminal', args: ['-e', cleanCmd] },
      { bin: 'xterm', args: ['-e', 'ssh', '-p', port, target] },
    ];
    for (const term of linuxTerminals) {
      const binPath = findExecutableInPath(term.bin);
      if (binPath) {
        const child = spawn(binPath, term.args, { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        return { ok: true, command: cleanCmd };
      }
    }

    return { ok: false, error: '未检测到可用的系统终端，请使用复制 SSH' };
  } catch (err) {
    return { ok: false, error: `无法打开系统终端: ${err?.message || String(err)}` };
  }
}

export function buildSshArgs(port, connectTarget, remoteCmd, { useIpFallback = false } = {}) {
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

export function createSshMetrics({ getUseDoh = () => true } = {}) {
  const metricsCache = new Map();
  const dohCache = new Map();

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
      const useDoh = Boolean(getUseDoh());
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
      const hasLocalKey = isAuth ? Boolean(resolveDefaultSshPubKey()) : undefined;
      const data = {
        ssh_ok: false,
        ssh_state: isAuth ? 'unpaired' : 'unreachable',
        ssh_error: isAuth
          ? (hasLocalKey ? 'SSH 未配置免密登录' : '本机尚未生成 SSH 密钥')
          : isFakeIp
            ? '被本机代理 Fake-IP 阻断，请将 seetacloud.com 设为直连'
            : `SSH 异常: ${shortErr.slice(0, 60)}`,
        ...(isAuth ? { has_local_key: hasLocalKey } : {}),
        ...(isAuth && !hasLocalKey ? { keygen_cmd: 'ssh-keygen -t ed25519' } : {}),
        copy_id_cmd: parsed.copy_id_cmd,
        fetched_at: new Date().toISOString(),
      };
      metricsCache.set(key, { ts: Date.now(), data });
      return data;
    }
  }

  function clearMetricsCache() {
    metricsCache.clear();
  }

  return {
    resolveRealIpv4ViaDoH,
    probeInstanceMetrics,
    clearMetricsCache,
  };
}
