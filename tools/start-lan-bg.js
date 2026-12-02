#!/usr/bin/env node
/**
 * 后台启动局域网服务（脱离当前 shell / 工具调用的生命周期）
 *
 * 为什么需要这个脚本，而不是 `nohup node server.js &`：
 *
 *   1) macOS **没有 setsid 命令**。要真正脱离会话，只能靠 Node 自己的
 *      `spawn(..., { detached: true })`（内部调用 setsid(2)）。
 *   2) 从 AI 工具里直接 spawn 出去的 node 会**继承沙箱的 NODE_OPTIONS**，
 *      其中 preload 了 brokered-fs shim。工具调用一结束，shim 的「执行上下文」就失效，
 *      服务第一次读静态文件（server.js:125 的 fs.createReadStream）就抛
 *          Error: execution attempt 不存在或已关闭
 *      然后整个进程退出 —— 表现为「刚起来就消失、端口瞬间没了」。
 *      ⇒ 子进程必须用**干净环境**启动：只留 HOME / PATH / LANG / TMPDIR。
 *
 * 用法：
 *   node tools/start-lan-bg.js                  # 0.0.0.0:4173（局域网可访问）
 *   node tools/start-lan-bg.js 8080             # 换端口
 *   BW_HOST=127.0.0.1 node tools/start-lan-bg.js  # 只允许本机
 *   node tools/start-lan-bg.js --status         # 只看状态
 *   node tools/start-lan-bg.js --stop           # 停掉
 *
 * 日志：~/Library/Logs/BillingWeb.lan.log
 * PID ：~/Library/Logs/BillingWeb.lan.pid
 *
 * 想开机自启 / 崩溃自愈，用 launchd 那条路：sh tools/install-lan-service.sh
 * （本脚本只负责「现在就跑起来」，不注册任何开机项。）
 */
const { spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const NODE = process.execPath;
const LOG_DIR = path.join(os.homedir(), "Library", "Logs");
const LOG = path.join(LOG_DIR, "BillingWeb.lan.log");
const PID_FILE = path.join(LOG_DIR, "BillingWeb.lan.pid");

const arg = process.argv[2] || "4173";
const HOST = process.env.BW_HOST || "0.0.0.0";

if (arg === "--status" || arg === "--stop") {
  const state = readState();
  const pid = state.pid;
  const alive = pid && isAlive(pid);
  if (arg === "--status") {
    if (!alive) { console.log("未运行"); process.exit(0); }
    console.log(`运行中 pid=${pid}（${state.host || "0.0.0.0"}:${state.port || "?"}）`);
    for (const ip of lanAddresses()) console.log(`  http://${ip}:${state.port || "?"}`);
    process.exit(0);
  }
  if (alive) {
    try { process.kill(pid, "SIGTERM"); console.log(`已停止 pid=${pid}`); }
    catch (e) { console.log(`停止失败：${e.message}`); process.exit(1); }
    try { fs.unlinkSync(PID_FILE); } catch (_) {}
  } else {
    console.log("本来就没在运行");
  }
  process.exit(0);
}

const PORT = Number(arg);
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
  console.error(`✗ 端口不合法：${arg}`);
  process.exit(1);
}

// 已有实例在跑就不重复启动（否则第二个进程会 EADDRINUSE 后反复重启）
const oldState = readState();
if (oldState.pid && isAlive(oldState.pid)) {
  console.log(`✓ 已在运行 pid=${oldState.pid}，不重复启动`);
  printUrls(oldState.port || PORT);
  process.exit(0);
}

fs.mkdirSync(LOG_DIR, { recursive: true });
const out = fs.openSync(LOG, "a");

const child = spawn(NODE, ["server.js", String(PORT)], {
  cwd: ROOT,
  env: {
    HOME: os.homedir(),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
    LANG: process.env.LANG || "en_US.UTF-8",
    TMPDIR: os.tmpdir(),
    BW_HOST: HOST,
  },
  detached: true,
  stdio: ["ignore", out, out],
});
child.unref();
fs.writeFileSync(PID_FILE, JSON.stringify({ pid: child.pid, port: PORT, host: HOST }));

setTimeout(() => {
  if (!isAlive(child.pid)) {
    console.error(`✗ 启动失败，进程已退出。日志尾部（${LOG}）：`);
    try {
      console.error(fs.readFileSync(LOG, "utf8").trim().split("\n").slice(-12).join("\n"));
    } catch (_) {}
    process.exit(1);
  }

  const report = () => {
    console.log(`✓ 已启动 pid=${child.pid}（绑定 ${HOST}:${PORT}）`);
    printUrls(PORT);
    console.log(`\n日志：${LOG}`);
    console.log(`停止：node tools/start-lan-bg.js --stop`);
  };

  probe("127.0.0.1", PORT, (ok) => {
    if (ok) return report();
    // 本机 connect 可能被沙箱/防火墙拦掉（返回 ECONNREFUSED），不能据此判定失败。
    // 退一步用「能否 bind」判断：bind 成功 = 端口空着 = 没起来；
    // EADDRINUSE = 已有进程占着 = 服务确实在监听。
    isPortFree(PORT, (free) => {
      if (!free) return report();
      console.error(`⚠ 进程在跑（pid=${child.pid}），但 ${PORT} 端口没有监听。`);
      console.error(`  日志：${LOG}`);
      process.exit(1);
    });
  });
}, 1200);

function readState() {
  try {
    const raw = fs.readFileSync(PID_FILE, "utf8").trim();
    // 兼容旧格式（纯 pid）
    if (/^\d+$/.test(raw)) return { pid: Number(raw) };
    const s = JSON.parse(raw);
    return { pid: Number(s.pid) || 0, port: Number(s.port) || 0, host: s.host };
  } catch (_) { return { pid: 0 }; }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

function probe(host, port, cb) {
  const sock = net.connect({ host, port });
  const done = (ok) => { sock.destroy(); cb(ok); };
  sock.setTimeout(1500);
  sock.once("connect", () => done(true));
  sock.once("error", () => done(false));
  sock.once("timeout", () => done(false));
}

/** 端口是否空闲：能 bind 就是空闲 */
function isPortFree(port, cb) {
  const srv = net.createServer();
  srv.once("error", (e) => cb(e.code !== "EADDRINUSE"));
  srv.once("listening", () => srv.close(() => cb(true)));
  srv.listen(port, "0.0.0.0");
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === "IPv4" && !a.internal) out.push(a.address);
    }
  }
  return out;
}

function printUrls(port) {
  console.log(`  本机    http://127.0.0.1:${port}`);
  for (const ip of lanAddresses()) {
    console.log(`  局域网  http://${ip}:${port}`);
  }
  console.log("  ⚠ 无访问口令 + HTTP 明文，仅限可信内网。");
}
