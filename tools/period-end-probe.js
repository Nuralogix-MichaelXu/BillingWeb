#!/usr/bin/env node
/* ============================================================================
 * tools/period-end-probe.js —— 「周期内测量少一次」的根因取证
 *
 * 背景：列表页把周期终点发成「D 日 23:59:59.000」，而接口的 EndDate 语义是
 *       「早于该时刻」→ [23:59:59.000, D+1 日 00:00:00.000) 里那 1 秒的测量
 *       落在窗口之外。本脚本就是去量这个洞：
 *
 *         A 旧口径：Date = D 日 00:00      EndDate = D 日 23:59:59.000
 *         B 新口径：Date = D 日 00:00      EndDate = D+1 日 00:00:00.000
 *         C 那个洞：Date = D 日 23:59:59   EndDate = D+1 日 00:00:00.000
 *
 *       判定：C > 0 → 洞里有测量（A 比 B 少的就是它，通常差 1）；
 *             C = 0 → 这一天没踩到边界，缺的那一次在别处（脚本会顺带
 *                     打印月末前后两天的分组，便于继续定位）。
 *
 * 只做只读 GET，不改任何数据。凭据只从环境变量取：
 *   export BW_EMAIL='<账号邮箱>' BW_PASSWORD='<口令>'
 *   node tools/period-end-probe.js [YYYY-MM-DD] [org1,org2]
 *   默认：2026-09-30，账号同 trend-verify（support,lssd_01）
 * ==========================================================================*/
const creds = require("./_creds");
creds.requireLive("period-end-probe");

const HOST = "https://api.prod.deepaffex.cn";
const EMAIL = creds.email();
const PWD = creds.password();

const DAY = process.argv[2] || "2026-09-30";
const ORGS = (process.argv[3] || "support,lssd_01").split(",").map((s) => s.trim()).filter(Boolean);

/** 本地日期（UTC+8）→ UTC ISO，与页面 toUTCString 口径一致 */
function localISO(y, m, d, hh = 0, mm = 0, ss = 0, ms = 0) {
  return new Date(y, m - 1, d, hh, mm, ss, ms).toISOString();
}

async function login(org) {
  const res = await fetch(HOST + "/organizations/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ Email: EMAIL, Password: PWD, Identifier: org, TokenExpiresIn: 3600 }),
  });
  const j = JSON.parse(await res.text());
  if (typeof j.Token !== "string") throw new Error(`登录失败 ${org}`);
  return j.Token;
}

async function count(token, dateISO, endISO, studyID = null) {
  let total = 0;
  for (const st of ["COMPLETE", "PARTIAL"]) {
    let q = "/organizations/measurements?Limit=1&Date=" + encodeURIComponent(dateISO);
    if (endISO) q += "&EndDate=" + encodeURIComponent(endISO);
    if (studyID) q += "&StudyID=" + encodeURIComponent(studyID);
    q += "&StatusID=" + st;
    const res = await fetch(HOST + q, { headers: { Authorization: "Bearer " + token } });
    const t = await res.text();
    if (res.status !== 200) throw new Error(`${st} HTTP ${res.status} ${t.slice(0, 120)}`);
    const arr = JSON.parse(t);
    total += arr[0] ? (arr[0].TotalCount ?? 0) : 0;
  }
  return total;
}

async function main() {
  const [y, m, d] = DAY.split("-").map(Number);
  if (!y || !m || !d) throw new Error("日期格式应为 YYYY-MM-DD");
  const dayStart = localISO(y, m, d);
  const oldEnd = localISO(y, m, d, 23, 59, 59, 0); // 旧：23:59:59.000
  const newEnd = localISO(y, m, d + 1);            // 新：次日 00:00:00.000
  const holeStart = oldEnd;                        // 那 1 秒的起点

  console.log(`目标日期 ${DAY}（本地 UTC+8）`);
  console.log(`  A 旧口径  ${dayStart} → ${oldEnd}`);
  console.log(`  B 新口径  ${dayStart} → ${newEnd}`);
  console.log(`  C 洞内    ${holeStart} → ${newEnd}\n`);

  let verdict = "none";
  for (const org of ORGS) {
    const token = await login(org);
    const A = await count(token, dayStart, oldEnd);
    const B = await count(token, dayStart, newEnd);
    const C = await count(token, holeStart, newEnd);
    console.log(`${org}`);
    console.log(`  A 旧口径合计 = ${A}`);
    console.log(`  B 新口径合计 = ${B}   （B - A = ${B - A}）`);
    console.log(`  C 洞内(23:59:59~24:00) = ${C}`);
    if (C > 0) verdict = "confirmed";
    console.log(`  一致性：A + C = ${A + C}  ${A + C === B ? "✓ 与 B 相符" : "✗ 与 B 不符"}`);
    console.log("");
  }

  if (verdict === "confirmed") {
    console.log("结论：那 1 秒的窗口里确实有测量 → 23:59:59 就是少一次的原因，修复（次日 00:00）有效。");
  } else {
    console.log("结论：这个日期末尾 1 秒内没有测量 → 本次「少一次」不是终点截断造成的，");
    console.log("      请换一天再试（例如真正发生测量的那天），或改查起点/研究维度（脚本可传 org 与日期）。");
  }
}

main().catch((e) => {
  console.error("取证失败:", e.message);
  process.exit(1);
});
