/* ============================================================================
 * 周期终点口径回归（列表页「周期内成功测量」少一次的那个 bug）
 *
 * 背景：接口的 EndDate 语义是「早于该时刻」。页面状态里的 endDate 是
 *       「该日 23:59:59」（用于显示/持久化），如果把它原样当 EndDate 发出去，
 *       落在 [D 日 23:59:59.000, D+1 日 00:00:00.000) 里的测量就查不到，
 *       表现为周期合计比实际少一次。趋势页（日/月桶）一直用「次日 00:00」，
 *       所以同一个库两处算法会差一次。
 *
 * 本套件锁的是**真正发出去的 URL**（打桩 fetch，其余走 api.js 真实逻辑），
 * 断言三件事：
 *   1. 终点是「次日 00:00:00」的开区间上界，且严格大于当天最后一毫秒；
 *   2. 页面状态（23:59:59）不受影响 —— 转换只发生在 API 层；
 *   3. 已经是 00:00 的入参不再加一天（幂等，防止区间被撑大）。
 *
 * 用法：node tests/period-end-boundary.test.js [appDir]
 * ==========================================================================*/
const { createHarness } = require("./harness");

const h = createHarness(process.argv[2] ? { appDir: process.argv[2] } : {});
const { get, run, check, sleep } = h;

/** 真正发出去的请求（解码后的上游 URL） */
const sent = [];

h.ctx.fetch = async (url) => {
  const raw = String(url);
  const m = /[?&]url=([^&]+)/.exec(raw);
  sent.push(m ? decodeURIComponent(m[1]) : raw);
  return { ok: true, status: 200, text: async () => JSON.stringify([{ TotalCount: 1, StudyID: "s1", StatusID: "COMPLETE" }]) };
};

h.load("model.js");
h.load("api.js");

/** 取某个查询参数（中继把内层 URL 编过一次，这里再解一次才能看到原值） */
const param = (u, name) => {
  const raw = (new RegExp(`[?&]${name}=([^&]*)`).exec(u) || [])[1];
  if (raw == null) return null;
  try {
    return decodeURIComponent(raw);
  } catch (e) {
    return raw;
  }
};

/** 只保留带 Date 的测量请求，返回 { date, endDate } */
function measureCalls() {
  return sent
    .filter((u) => u.includes("/organizations/measurements") && /[?&]Date=/.test(u))
    .map((u) => ({ url: u, date: param(u, "Date"), endDate: param(u, "EndDate") ?? null }));
}

async function callUpdate(endDate, startDate = new Date(2026, 8, 1)) {
  sent.length = 0;
  run(`
    SharedUsers.length = 0;
    APIClient.authHeader = () => ({ Authorization: "Bearer T" });
    globalThis.__dic = { k: [ new StudyResponse({ Created: 1757000000, ID: "s1", Name: "研究1", StatusID: "ACTIVE" }) ] };
  `);
  await get("APIClient").updateStudies(get("__dic"), null, startDate, endDate, () => {});
  await sleep(20);
  return measureCalls();
}

(async function main() {
  console.log("\n=== 周期终点 = 次日 00:00（开区间上界）===");

  const nextMidnight = get(`toUTCString(new Date(2026,9,1))`); // 2026-10-01 00:00 本地 → UTC
  const lastMs = get(`toUTCString(new Date(2026,8,30,23,59,59,999))`);

  /* ---- 1. 用户报的那个区间：2026.9.1 ~ 2026.9.30 ---- */
  const calls = await callUpdate(new Date(2026, 8, 30, 23, 59, 59));
  check("自定义 9.1~9.30·发出了 2 次测量请求(COMPLETE+PARTIAL)", calls.length, 2);
  check("自定义 9.1~9.30·起点=9/1 00:00（含）", calls[0]?.date, get(`toUTCString(new Date(2026,8,1))`));
  check("自定义 9.1~9.30·终点=10/1 00:00（不含）", calls[0]?.endDate, nextMidnight);
  check(
    "自定义 9.1~9.30·终点严格晚于 9/30 最后一毫秒（原来就栽在这里）",
    String(calls[0]?.endDate) > String(lastMs) && String(calls[0]?.endDate) !== String(lastMs),
    true
  );
  check("自定义 9.1~9.30·不再发出 23:59:59", calls[0]?.endDate === get(`toUTCString(new Date(2026,8,30,23,59,59))`), false);

  /* ---- 2. 其他 endOfDay 出来的周期同样收敛到次日零点 ---- */
  const yCalls = await callUpdate(new Date(2026, 8, 29, 23, 59, 59));
  check("昨天(9/29)·终点=9/30 00:00", yCalls[0]?.endDate, get(`toUTCString(new Date(2026,8,30))`));

  const lmCalls = await callUpdate(new Date(2026, 7, 31, 23, 59, 59));
  check("上月(8/31 止)·终点=9/1 00:00", lmCalls[0]?.endDate, get(`toUTCString(new Date(2026,8,1))`));

  /* ---- 3. 「至今」类终点：仍然覆盖到当前这一刻之后，不会漏秒 ---- */
  const now = new Date(2026, 8, 30, 11, 3, 20);
  const nowCalls = await callUpdate(now);
  check("至今·终点=次日 00:00", nowCalls[0]?.endDate, nextMidnight);
  check("至今·终点晚于 now（已发生的测量全在窗口内）", String(nowCalls[0]?.endDate) > String(get(`toUTCString(new Date(2026,8,30,11,3,20,500))`)), true);

  /* ---- 4. 幂等：调用方给的就是开区间上界时不再加一天 ---- */
  const idemCalls = await callUpdate(new Date(2026, 9, 1, 0, 0, 0, 0));
  check("已传次日00:00·不再加一天", idemCalls[0]?.endDate, nextMidnight);

  /* ---- 5. 账单内测量（只有 Date、无终点）不受影响 ---- */
  sent.length = 0;
  run(`
    SharedUsers.length = 0;
    APIClient.authHeader = () => ({ Authorization: "Bearer T" });
    globalThis.__dic2 = { k: [ new StudyResponse({ Created: 1757000000, ID: "s1", Name: "研究1", StatusID: "ACTIVE" }) ] };
  `);
  await get("APIClient").updateStudies(get("__dic2"), { k: new Date(2026, 0, 14) }, null, null, () => {});
  await sleep(20);
  const billingCalls = measureCalls();
  check("账单内测量·起点=计费日", billingCalls[0]?.date, get(`toUTCString(new Date(2026,0,14))`));
  check("账单内测量·不带 EndDate", billingCalls[0]?.endDate, null);

  const r = h.report();
  console.log(`\n周期终点口径：${r.text}`);
  if (r.failed) {
    console.log(h.results.filter((x) => x.startsWith("FAIL")).join("\n"));
    process.exit(1);
  }
})();
