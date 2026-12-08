/* ============================================================================
 * 研究表「下载表格」回归
 *
 * 覆盖：
 *   1. 导出列 = 页面展示的 9 列去掉「账单内测量 / 账单费用 / 研究ID」，剩 6 列；
 *   2. 每行取值与页面一致（日期、名称、状态、单价、周期内测量、周期费用）；
 *   3. 合计行（合计 (N) + 周期内测量/周期费用总计）；
 *   4. xlsx 结构：ZIP 签名 / 6 个部件 / 表头与数据真的写进去了 /
 *      被排除的列名**不出现**在文件里（这是需求的核心，单独断言）。
 *
 * 运行：node tests/study-export.test.js
 * 可选参数：<appDir> 指定被测目录（用于在未修复副本上确认测试抓得住缺陷）
 * ==========================================================================*/
const { createHarness } = require("./harness");

const h = createHarness(process.argv[2] ? { appDir: process.argv[2] } : {});
const { load, get, run, check, results } = h;

(async function main() {
  load("model.js");
  load("api.js");
  load("xlsx.js");
  load("app.js");

  run(`
    const d1 = Math.floor(new Date(2026, 11, 2).getTime() / 1000);
    const d2 = Math.floor(new Date(2026, 10, 25).getTime() / 1000);
    AppState.list.orgs = [ new OrgInfo({
      key: "xingchuangCN", region: "china", name: "xingchuang", successCount: 0,
      totalDeposits: 0, unitPrice: 2, periodSuccess: 70,
      billingDate: new Date(2026, 0, 15), startDate: null, endDate: null,
      studies: [
        new StudyResponse({ ID: "S1", Name: "MAI08A_安卓_高级指标", StatusID: "ACTIVE", Created: d1,
          unitPrice: 2, periodSuccessMeasurements: 50, billingSuccessMeasurements: 80 }),
        new StudyResponse({ ID: "S2", Name: "MAI08A_安卓_基础指标", StatusID: "ACTIVE", Created: d2,
          unitPrice: 1.5, periodSuccessMeasurements: 20, billingSuccessMeasurements: 30 }),
      ],
    }) ];
    AppState.list.selectedOrgIndex = 0;
  `);

  /* ---------------- 1. 导出列 ---------------- */
  const data = get("DetailPage.buildStudyExport()");
  const titles = data.columns.map((c) => c.title);
  check("导出列数 = 6", data.columns.length, 6);
  check(
    "导出列顺序与页面一致",
    titles.join("|"),
    "创建日期|研究名称|状态|单价(元/次)|周期内测量(次)|周期费用(元)"
  );
  check("不含 账单内测量", titles.some((t) => t.includes("账单内测量")), false);
  check("不含 账单费用", titles.some((t) => t.includes("账单费用")), false);
  check("不含 研究ID", titles.some((t) => t.includes("研究ID")), false);
  check("保留 周期费用", titles.includes("周期费用(元)"), true);

  /* ---------------- 2. 数据行 ---------------- */
  check("数据行数 = 研究数", data.rows.length, 2);
  check("首行内容", data.rows[0].join("|"), "2026-12-02|MAI08A_安卓_高级指标|有效|2|50|100");
  check("次行内容", data.rows[1].join("|"), "2026-11-25|MAI08A_安卓_基础指标|有效|1.5|20|30");
  check("数值是 number 而非字符串", typeof data.rows[0][5], "number");

  /* ---------------- 3. 合计行 ---------------- */
  check("合计行标题", data.total[0], "合计 (2)");
  check("合计行周期内测量", data.total[4], 70);
  check("合计行周期费用", data.total[5], 130);

  /* ---------------- 4. xlsx 结构 ---------------- */
  const bytes = run(`xlsxBuild({
    sheetName: "研究表",
    columns: DetailPage.buildStudyExport().columns,
    rows: DetailPage.buildStudyExport().rows,
    total: DetailPage.buildStudyExport().total,
  })`);
  const buf = Buffer.from(bytes);
  const text = buf.toString("utf8");

  check("是 ZIP（本地文件头）", buf.slice(0, 4).toString("hex"), "504b0304");
  check("是 ZIP（中央目录结束）", buf.slice(-22, -18).toString("hex"), "504b0506");
  check("部件数 = 6", buf.readUInt16LE(buf.length - 22 + 10), 6);
  check("包含 worksheet", text.includes("<worksheet"), true);
  check("包含 styles", text.includes("<styleSheet"), true);
  check("表头已写入", text.includes("研究名称") && text.includes("周期费用(元)"), true);
  check("数据已写入", text.includes("MAI08A_安卓_高级指标"), true);
  check("数值按数字写入", text.includes("<v>100</v>"), true);
  check("合计行已写入", text.includes("合计 (2)"), true);
  check("文件里不含 研究ID", text.includes("研究ID"), false);
  check("文件里不含 账单内测量", text.includes("账单内测量"), false);
  check("文件里不含 账单费用", text.includes("账单费用"), false);
  check("没有 undefined 漏进 XML", text.includes("undefined"), false);

  const failed = results.filter((x) => x.startsWith("FAIL"));
  console.log(results.join("\n"));
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error("测试执行异常:", e);
  process.exit(1);
});
