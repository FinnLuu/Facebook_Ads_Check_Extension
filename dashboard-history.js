const historyUiDb = window.AdsCommanderHistoryDb;
const historyMetricCards = [
  { key: "spend", label: "Chi tiêu" },
  { key: "costPerMessageStart", label: "Cost/Msg" },
  { key: "cpa", label: "CPA" },
  { key: "roas", label: "ROAS" }
];
const historyRetentionDays = 60;
let historyChartCache = { key: null, groups: new Map(), dates: [] };
let historyViewRevision = 0;
let historyDialogItem = null;
let historyDefaultDates = null;

function showHistory(store) {
  return store.settings.historyEnabled || store.historyStatus?.accountId === store.settings.adAccountId;
}

function bindHistoryView() {
  const clear = document.getElementById("history-clear");
  clear.addEventListener("click", withErrors(async () => {
    const account = latestStore.settings.adAccountId;
    if (!window.confirm("Xóa lịch sử của tài khoản này và hủy backfill đang chạy?")) return;
    clear.disabled = true;
    try {
      await sendMessage({ type: "clear-history", accountId: account });
      historyChartCache = { key: null, groups: new Map(), dates: [] };
      document.getElementById("history-dialog").close();
      historyDialogItem = null;
      await refresh();
      toast("Đã xóa lịch sử và hủy backfill.");
    } finally {
      clear.disabled = !historyUiDb.scopeFor(latestStore.settings.adAccountId);
    }
  }));

  const exportButton = document.getElementById("history-export");
  exportButton.addEventListener("click", withErrors(async () => {
    exportButton.disabled = true;
    try {
      await downloadHistoryCsv(latestStore);
    } finally {
      exportButton.disabled = false;
    }
  }));

  document.getElementById("history-dialog-close").addEventListener("click", () => {
    document.getElementById("history-dialog").close();
  });
  document.getElementById("history-dialog").addEventListener("close", () => { historyDialogItem = null; });

  for (const [table, level] of [["adset-table", "adset"], ["campaign-table", "campaign"]]) {
    document.getElementById(table).addEventListener("click", (event) => {
      const row = event.target.closest("[data-history-row]");
      if (!row || event.target.closest("button:not([data-history-open]), select, input, a, label, details")) return;
      historyDialogItem = { level, id: row.dataset.historyRow, name: row.dataset.historyName };
      renderHistoryDetail(latestStore);
      const dialog = document.getElementById("history-dialog");
      if (!dialog.open) dialog.showModal();
    });
  }
}

function historyDate(store) {
  return window.AdsCommanderShared.accountClock(store.accountTimeZone).date;
}

function renderHistoryStatus(store) {
  const section = document.getElementById("history-section");
  section.hidden = !showHistory(store);
  if (section.hidden) return;
  const settings = store.settings;
  const status = store.historyStatus?.accountId === settings.adAccountId ? store.historyStatus : null;
  const now = historyDate(store);
  const scope = historyUiDb.scopeFor(settings.adAccountId);
  const done = status?.days || 0;
  const progress = document.getElementById("history-progress");
  progress.value = done;
  document.getElementById("history-progress-label").textContent = done + " / 30 ngày đã nạp";
  const messages = [];
  if (!scope) messages.push("Cần cấu hình tài khoản quảng cáo.");
  else if (!settings.historyEnabled) messages.push("Lưu lịch sử đang tắt.");
  else if (status?.cleared) messages.push("Backfill đã hủy. Để nạp lại 30 ngày, hãy tắt rồi bật Lưu lịch sử trong Thiết lập.");
  else if (done < 30) messages.push("Nạp lịch sử trong nền theo chu kỳ đồng bộ.");
  if (status?.retryAt && status.retryAt > Date.now()) {
    messages.push("Meta giới hạn request. Thử lại từ " + formatDateTime(status.retryAt, store.accountTimeZone) + ".");
  }
  if (Number.isFinite(status?.bytes)) messages.push("Dung lượng ước tính " + formatHistorySize(status.bytes) + ".");
  document.getElementById("history-state").textContent = messages.join(" ");
  const warning = document.getElementById("history-warning");
  warning.textContent = [status?.issue, status?.quotaWarning].filter(Boolean).join(" ");
  warning.hidden = !warning.textContent;
  document.getElementById("history-clear").disabled = !scope;
  document.getElementById("history-export").disabled = !scope;
  const dateKey = scope + "/" + now;
  if (historyDefaultDates !== dateKey) {
    historyDefaultDates = dateKey;
    document.getElementById("history-start").value = window.AdsCommanderShared.offsetDateString(now, -29);
    document.getElementById("history-end").value = now;
  }
  loadHistoryCharts(store, status, scope, now).catch(() => {
    if (latestStore !== store) return;
    warning.hidden = false;
    warning.textContent = [warning.textContent, "Không đọc được biểu đồ lịch sử trong IndexedDB."].filter(Boolean).join(" ");
  });
}

async function loadHistoryCharts(store, status, scope, today) {
  if (!scope) return;
  const revision = ++historyViewRevision;
  const cacheKey = [scope, today, status?.generation, status?.measuredAt].join("/");
  if (historyChartCache.key !== cacheKey) {
    const offset = window.AdsCommanderShared.offsetDateString;
    const dates = Array.from({ length: 21 }, (_, index) => offset(today, index - 21));
    const rows = await historyUiDb.readRows(scope, "daily", dates[0], dates.at(-1));
    if (revision !== historyViewRevision || latestStore !== store) return;
    const groups = new Map();
    for (const row of rows) {
      const key = row.level + "/" + row.id;
      if (!groups.has(key)) groups.set(key, new Map());
      groups.get(key).set(row.date, row);
    }
    historyChartCache = { key: cacheKey, groups, dates };
  }
  if (revision !== historyViewRevision || latestStore !== store) return;
  for (const node of document.querySelectorAll("[data-history-series]")) {
    node.innerHTML = historySparks(node.dataset.historySeries);
  }
  const dialog = document.getElementById("history-dialog");
  if (dialog.open) renderHistoryDetail(store);
}

function formatHistorySize(bytes) {
  const units = ["B", "KiB", "MiB", "GiB"];
  let amount = bytes;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return amount.toLocaleString("vi-VN", { maximumFractionDigits: 1 }) + " " + units[index];
}

function historyValue(row, key) {
  if (!row) return null;
  switch (key) {
    case "costPerMessageStart": return costPerResult(row.spend, row.messageStarts);
    case "cpa": return costPerResult(row.spend, row.purchases);
    case "roas": return row.spend > 0 ? row.purchaseValue / row.spend : null;
    default: return row.spend;
  }
}

function historyPoints(groupKey, metric, dates) {
  const rows = historyChartCache.groups.get(groupKey);
  return dates.map((date) => historyValue(rows?.get(date), metric));
}

function sparkSvg(points, width, height, comparison = null) {
  const valid = points.filter(Number.isFinite);
  if (!valid.length && !Number.isFinite(comparison)) return "—";
  const max = Math.max(1, ...valid, comparison ?? 0);
  const inset = 4;
  const y = (value) => (height - inset - value / max * (height - inset * 2)).toFixed(1);
  const x = (index) => (inset + index * (width - inset * 2) / Math.max(points.length - 1, 1)).toFixed(1);
  let connected = false;
  const path = points.map((value, index) => {
    if (!Number.isFinite(value)) { connected = false; return ""; }
    const command = (connected ? "L" : "M") + x(index) + " " + y(value);
    connected = true;
    return command;
  }).join(" ");
  const markers = points.map((value, index) => Number.isFinite(value)
    ? '<circle cx="' + x(index) + '" cy="' + y(value) + '" r="1.5"></circle>' : "").join("");
  const baseline = Number.isFinite(comparison)
    ? '<line x1="' + inset + '" x2="' + (width - inset) + '" y1="' + y(comparison) + '" y2="' + y(comparison) + '"></line>' : "";
  return '<svg viewBox="0 0 ' + width + ' ' + height + '" aria-hidden="true">'
    + baseline + '<path d="' + path + '"></path>' + markers + '</svg>';
}

function historySparks(groupKey) {
  const dates = historyChartCache.dates.slice(-14);
  if (!historyChartCache.groups.has(groupKey)) return "—";
  return '<div class="history-sparks">' + historyMetricCards.map(({ key, label }) =>
    '<span><small>' + label + '</small>' + sparkSvg(historyPoints(groupKey, key, dates), 56, 22) + '</span>'
  ).join("") + '</div>';
}

function renderHistoryDetail(store) {
  if (!historyDialogItem) return;
  const { level, id, name } = historyDialogItem;
  document.getElementById("history-dialog-title").textContent = name || id;
  const groupKey = level + "/" + id;
  const dates = historyChartCache.dates;
  const display = dates.slice(-14);
  const earlier = dates.slice(0, -14);
  const target = document.getElementById("history-detail-charts");
  if (!historyChartCache.groups.has(groupKey)) {
    target.textContent = "Chưa có dữ liệu ngày cho mục này.";
    return;
  }
  const currency = store.settings.currency;
  const format = (value, key) => key === "roas" && Number.isFinite(value) ? value.toFixed(2) : formatMoney(value, currency);
  target.innerHTML = historyMetricCards.map(({ key, label }) => {
    const points = historyPoints(groupKey, key, display);
    const valid = historyPoints(groupKey, key, earlier).filter(Number.isFinite);
    const average = valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null;
    const stats = "Trung bình 7 ngày trước · " + format(average, key) + " (" + valid.length + "/7 ngày có số liệu)";
    return '<section><strong>' + label + '</strong><small>' + escapeHtml(stats) + '</small>'
      + sparkSvg(points, 320, 64, average)
      + '<div class="history-dates"><small>' + escapeHtml(formatDate(display[0])) + '</small><small>'
      + escapeHtml(formatDate(display.at(-1))) + '</small></div>'
      + '<details><summary>Số liệu từng ngày</summary><ul>' + display.map((date, index) =>
        '<li>' + escapeHtml(formatDate(date) + " · " + format(points[index], key)) + '</li>').join("") + '</ul></details></section>';
  }).join("");
}

const HISTORY_CSV_HEADER = "loai,ad_account_id,cap,doi_tuong_id,campaign_id,ngay,gio_dia_phuong,mui_gio,moc_mau_utc,chi_tieu,hien_thi,click,bat_dau_chat,luot_mua,doanh_thu_pixel,trang_thai";
const CSV_HISTORY_STATUS = new Set([
  "ACTIVE", "PAUSED", "CAMPAIGN_PAUSED", "ARCHIVED", "DELETED", "WITH_ISSUES", "IN_PROCESS", "LEARNING", "LEARNING_LIMITED", "UNKNOWN"
]);

function historyCsvRow(account, row, lane) {
  const id = (value) => /^\d+$/.test(String(value ?? "")) ? String(value) : "";
  const amount = (value) => Number.isFinite(value) ? String(value) : "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : "";
  const hourly = lane === "hourly";
  let zone = "";
  if (hourly && typeof row.timeZone === "string") {
    try { zone = new Intl.DateTimeFormat("en", { timeZone: row.timeZone }).resolvedOptions().timeZone; } catch (_error) { /* Blank invalid zone. */ }
  }
  const time = hourly && Number.isFinite(row.at) ? new Date(row.at) : null;
  const iso = time && Number.isFinite(time.getTime()) ? time.toISOString() : "";
  return [
    hourly ? "snapshot_gio" : "tong_ngay", id(account), hourly ? "adset" : row.level === "campaign" ? "campaign" : "adset",
    id(row.id), id(row.campaignId), date,
    hourly && Number.isInteger(row.hour) && row.hour >= 0 && row.hour < 24 ? row.hour : "", zone, iso,
    ...["spend", "impressions", "clicks", "messageStarts", "purchases", "purchaseValue"].map((key) => amount(row[key])),
    hourly && CSV_HISTORY_STATUS.has(row.status) ? row.status : ""
  ].join(",");
}

async function downloadHistoryCsv(store) {
  const account = store.settings.adAccountId;
  const scope = historyUiDb.scopeFor(account);
  if (!scope) throw new Error("Chưa chọn tài khoản quảng cáo.");
  const range = buildTimeRange("custom", document.getElementById("history-start").value,
    document.getElementById("history-end").value, store.accountTimeZone);
  const offset = window.AdsCommanderShared.offsetDateString;
  const today = historyDate(store);
  const from = [range.since, offset(today, 1 - historyRetentionDays)].sort().at(-1);
  const to = [range.until, today].sort()[0];
  const generation = (await historyUiDb.getJob(scope))?.generation;
  const parts = ["\uFEFF" + HISTORY_CSV_HEADER + "\r\n"];
  for (let date = from; date <= to; date = offset(date, 1)) {
    const [daily, hourly] = await Promise.all(["daily", "hourly"].map((lane) => historyUiDb.readRows(scope, lane, date, date)));
    const lines = daily.map((row) => historyCsvRow(account, row, "daily"))
      .concat(hourly.map((row) => historyCsvRow(account, row, "hourly")));
    if (lines.length) parts.push(lines.join("\r\n") + "\r\n");
  }
  if (latestStore.settings.adAccountId !== account) throw new Error("Tài khoản đã đổi trong lúc xuất CSV.");
  if ((await historyUiDb.getJob(scope))?.generation !== generation) {
    throw new Error("Lịch sử đã đổi trong lúc xuất CSV. Hãy thử lại.");
  }
  const file = new Blob(parts, { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = "ads-commander-lich-su-" + range.since + "-" + range.until + ".csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
}

function historyRowAttributes(id, name) {
  return ' data-history-row="' + escapeHtml(id) + '" data-history-name="' + escapeHtml(name) + '"';
}

function historyOpenButton(name) {
  return '<button class="history-open" type="button" data-history-open>' + escapeHtml(name) + '</button>';
}

function historySeriesCell(level, id) {
  const key = level + "/" + id;
  return '<td data-history-series="' + escapeHtml(key) + '">' + historySparks(key) + '</td>';
}
