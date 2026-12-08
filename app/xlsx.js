/* ============================================================================
 * xlsx.js —— 极简 .xlsx 生成器（零依赖）
 *
 * 为什么要手写：本项目是零依赖的静态页面（没有打包、没有 npm 依赖），而导出的
 * 表格要能在 Excel / WPS / Numbers 里正常打开。常见做法是把 HTML 存成 .xls，
 * 但新版 Excel 会弹「文件格式与扩展名不匹配」的警告，体验不好。
 * 所以这里直接拼一个合法的 xlsx —— 它本质就是 zip + 几段 XML。
 *
 * 实现取舍：
 *   · ZIP 用 **store（不压缩）**：省掉 deflate 依赖，文件只有几 KB；
 *   · 字符串用 inlineStr，省掉 sharedStrings.xml；
 *   · UTF-8 自己编码，不依赖 TextEncoder（测试用的 vm 沙箱里没有这个全局）。
 *
 * 只用 JS 内建对象（Uint8Array / DataView），因此浏览器和 Node 都能跑。
 * ==========================================================================*/

/* ---------------------------------------------------------------- 编码工具 */

/** 字符串 → UTF-8 字节 */
function _xlsxUtf8(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff) {
      // 代理对（emoji 等）合成一个码点
      const c2 = str.charCodeAt(++i);
      const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/** XML 文本转义 + 去掉 XML 1.0 不允许的控制字符 */
function _xlsxEsc(value) {
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 0 → A, 25 → Z, 26 → AA */
function _xlsxColName(index) {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/* -------------------------------------------------------------------- ZIP */

let _xlsxCrcTable = null;

function _xlsxCrc32(buf) {
  if (!_xlsxCrcTable) {
    _xlsxCrcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      _xlsxCrcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = _xlsxCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** files: [{ name: string, data: Uint8Array }] → zip 字节（store，不压缩） */
function _xlsxZip(files) {
  const parts = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const name = _xlsxUtf8(f.name);
    const data = f.data;
    const crc = _xlsxCrc32(data);

    const lh = new Uint8Array(30 + name.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); // 本地文件头签名
    lv.setUint16(4, 20, true); // 需要版本
    lv.setUint16(6, 0x0800, true); // 文件名 UTF-8
    lv.setUint16(8, 0, true); // 压缩方式：store
    lv.setUint16(10, 0, true); // 修改时间
    lv.setUint16(12, 0x21, true); // 修改日期（1980-01-01）
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    lh.set(name, 30);
    parts.push(lh, data);

    const ch = new Uint8Array(46 + name.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); // 中央目录签名
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(name, 46);
    central.push(ch);

    offset += lh.length + data.length;
  }

  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  parts.push(...central, eocd);

  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/* ------------------------------------------------------------------ 样式 */

/* cellXfs 下标，与 _xlsxStyles() 里的顺序严格对应 */
const XLSX_STYLE = { header: 1, text: 2, int: 3, money: 4, price: 5, totalText: 6, totalInt: 7, totalMoney: 8 };

function _xlsxCellStyle(type, kind) {
  if (kind === "header") return XLSX_STYLE.header;
  if (kind === "total") {
    if (type === "int") return XLSX_STYLE.totalInt;
    if (type === "money" || type === "price") return XLSX_STYLE.totalMoney;
    return XLSX_STYLE.totalText;
  }
  if (type === "int") return XLSX_STYLE.int;
  if (type === "money") return XLSX_STYLE.money;
  if (type === "price") return XLSX_STYLE.price;
  return XLSX_STYLE.text;
}

function _xlsxStyles() {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="3">' +
    '<numFmt numFmtId="164" formatCode="#,##0.00"/>' +
    '<numFmt numFmtId="165" formatCode="0.0#"/>' +
    '<numFmt numFmtId="166" formatCode="#,##0"/>' +
    "</numFmts>" +
    '<fonts count="2">' +
    '<font><sz val="11"/><color theme="1"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/></font>' +
    "</fonts>" +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor indexed="64"/></patternFill></fill>' +
    "</fills>" +
    '<borders count="2">' +
    "<border><left/><right/><top/><bottom/><diagonal/></border>" +
    '<border><left style="thin"><color rgb="FFD0D0D0"/></left><right style="thin"><color rgb="FFD0D0D0"/></right>' +
    '<top style="thin"><color rgb="FFD0D0D0"/></top><bottom style="thin"><color rgb="FFD0D0D0"/></bottom><diagonal/></border>' +
    "</borders>" +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="9">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="166" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="164" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    "</cellXfs>" +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    "</styleSheet>"
  );
}

/* --------------------------------------------------------------- 工作表 */

function _xlsxRow(values, types, rowNum, kind) {
  const cells = values
    .map((v, ci) => {
      const ref = _xlsxColName(ci) + rowNum;
      const style = _xlsxCellStyle(types[ci] || "text", kind);
      if (v === null || v === undefined || v === "") return `<c r="${ref}" s="${style}"/>`;
      if (typeof v === "number" && isFinite(v)) return `<c r="${ref}" s="${style}"><v>${v}</v></c>`;
      return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${_xlsxEsc(v)}</t></is></c>`;
    })
    .join("");
  const height = kind === "header" ? ' ht="22" customHeight="1"' : "";
  return `<row r="${rowNum}"${height}>${cells}</row>`;
}

/**
 * 生成 xlsx 字节。
 * @param {object} opts
 * @param {string} opts.sheetName            工作表名（≤31 字符，不能含 []:*?/\）
 * @param {Array}  opts.columns              [{ title, type: "text"|"int"|"money"|"price", width }]
 * @param {Array<Array>} opts.rows           数据行，值为 string / number / null
 * @param {Array}  [opts.total]              合计行（可选，样式加粗）
 * @returns {Uint8Array}
 */
function xlsxBuild(opts) {
  const columns = opts.columns || [];
  const rows = opts.rows || [];
  const types = columns.map((c) => c.type || "text");
  const sheetName = String(opts.sheetName || "Sheet1").replace(/[\[\]:*?/\\]/g, "_").slice(0, 31) || "Sheet1";

  const cols = columns
    .map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 14}" customWidth="1"/>`)
    .join("");

  const header = _xlsxRow(columns.map((c) => c.title), types, 1, "header");
  const body = rows.map((r, i) => _xlsxRow(r, types, i + 2, "data")).join("");
  const total = opts.total ? _xlsxRow(opts.total, types, rows.length + 2, "total") : "";

  const sheet =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    (cols ? `<cols>${cols}</cols>` : "") +
    `<sheetData>${header}${body}${total}</sheetData>` +
    "</worksheet>";

  const files = [
    {
      name: "[Content_Types].xml",
      data: _xlsxUtf8(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
          "</Types>"
      ),
    },
    {
      name: "_rels/.rels",
      data: _xlsxUtf8(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          "</Relationships>"
      ),
    },
    {
      name: "xl/workbook.xml",
      data: _xlsxUtf8(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
          'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          `<sheets><sheet name="${_xlsxEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
          "</workbook>"
      ),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: _xlsxUtf8(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
          "</Relationships>"
      ),
    },
    { name: "xl/styles.xml", data: _xlsxUtf8(_xlsxStyles()) },
    { name: "xl/worksheets/sheet1.xml", data: _xlsxUtf8(sheet) },
  ];

  return _xlsxZip(files);
}
