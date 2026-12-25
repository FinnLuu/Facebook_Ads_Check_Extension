const dashboardMonitoring = window.AdsCommanderMonitoringMetrics;
let monitorViewKey;
let monitorViewOwner;
let monitorViewData;
let monitorViewRequest = 0;

function monitorPercent(value) {
  return Number.isFinite(value) ? value.toLocaleString("vi-VN", { maximumFractionDigits: 2 }) + "%" : "—";
}

function monitorNumber(value) {
  return Number.isFinite(value) ? value.toLocaleString("vi-VN", { maximumFractionDigits: 2 }) : "—";
}

function monitorMoney(value, currency) {
  return Number.isFinite(value) && /^[A-Z]{3}$/.test(currency || "")
    ? new Intl.NumberFormat("vi-VN", { style: "currency", currency }).format(value) : "—";
}

function monitorDayRange(range) {
  return range ? formatDate(range.since) + " – " + formatDate(range.until) : "—";
}

function renderMonitoringDashboard(store, timeZone) {
  const settings = store.settings;
  const healthPanel = document.getElementById("account-health-panel");
  const creativePanel = document.getElementById("creative-monitoring-panel");
  healthPanel.hidden = !settings.accountHealthEnabled;
  creativePanel.hidden = !settings.creativeMonitoringEnabled;
  document.getElementById("creative-disabled").hidden = settings.creativeMonitoringEnabled;
  if (healthPanel.hidden && creativePanel.hidden) {
    document.getElementById("creative-alert-section").hidden = true;
    dashboardCreativeAlerts = [];
    updateDashboardQueueBadge();
    renderDashboardHealth(store,null);
    dashboardCharts.renderCreative([],{},null,null,false,false);
    monitorViewKey = null;
    monitorViewOwner = null;
    monitorViewData = null;
    monitorViewRequest += 1;
    return;
  }
  let range = null;
  if (settings.creativeMonitoringEnabled) {
    try {
      range = buildTimeRange(viewState.reportWindow, viewState.customStartDate, viewState.customEndDate, timeZone);
    } catch (_error) { /* Wait for a valid date selection. */ }
  }
  const owner = [settings.adAccountId, range?.since, range?.until, settings.creativeMonitoringEnabled, settings.accountHealthEnabled].join("/");
  if (monitorViewOwner !== owner) monitorViewData = null;
  monitorViewOwner = owner;
  renderMonitoringData(store, monitorViewData, range, timeZone);

  const status = store.monitoringStatus;
  const key = [owner, status?.updatedAt, store.lastSyncAt].join("/");
  if (!settings.adAccountId || monitorViewKey === key) return;
  monitorViewKey = key;
  const request = ++monitorViewRequest;
  sendMessage({ type: "get-monitoring", accountId: settings.adAccountId, range })
    .then((state) => {
      if (request !== monitorViewRequest) return;
      monitorViewData = state;
      renderMonitoringData(latestStore, state, range, timeZone);
    })
    .catch(() => {
      if (request !== monitorViewRequest) return;
      monitorViewKey = null;
      const target = settings.creativeMonitoringEnabled ? "creative-errors" : "account-health-errors";
      document.getElementById(target).textContent = "Chưa đọc được cache giám sát.";
    });
}

function renderMonitoringData(store, data, range, timeZone) {
  renderDashboardHealth(store,data?.health);
  if (store.settings.accountHealthEnabled) renderAccountHealth(data?.health, store, timeZone);
  if (store.settings.creativeMonitoringEnabled) renderCreativeAds(data, store, range, timeZone);
  else {
    document.getElementById("creative-alert-section").hidden = true;
    dashboardCreativeAlerts = [];
    updateDashboardQueueBadge();
    dashboardCharts.renderCreative([],{},null,null,false,false);
  }
}

function displayProblems(target, problems) {
  const lines = [...new Set(problems.map((item) => item.message + " · " + item.label))];
  document.getElementById(target).textContent = lines.join(" • ");
}

function renderAccountHealth(health, store, timeZone) {
  const account = health?.account;
  const time = health?.checkedAt;
  const checked = time ? "Kiểm tra lúc " + formatDateTime(new Date(time).toISOString(), timeZone) : "Chờ chu kỳ kiểm tra 15 phút.";
  const lastSuccess = health?.successfulAt && health.successfulAt !== time
    ? " · Đủ dữ liệu lần cuối " + formatDateTime(new Date(health.successfulAt).toISOString(), timeZone) : "";
  document.getElementById("account-health-time").textContent = checked + lastSuccess;
  const fields = [
    ["Trạng thái", dashboardMonitoring.accountStatusLabels[account?.accountStatus] || "—"],
    ["Lý do vô hiệu", dashboardMonitoring.disableReasonLabels[account?.disableReason] || "—"],
    ["Số tiền đến hạn", monitorMoney(account?.balance, account?.currency)],
    ["Hạn mức chi tiêu", account?.hasCap === false ? "Không đặt hạn mức" : monitorMoney(account?.spendCap, account?.currency)],
    ["Chi tiêu theo hạn mức", monitorMoney(account?.amountSpent, account?.currency)],
    ["Hạn mức đã dùng", monitorPercent(account?.usedPercent)],
    ["Múi giờ", account?.timeZone || "—"],
    ["Tiền tệ Meta", account?.currency || "—"],
    ["Ad set đang học", monitorNumber(health?.learning)]
  ];
  document.getElementById("account-health-facts").innerHTML = fields.map(([label, value]) =>
    "<div><dt>" + escapeHtml(label) + "</dt><dd>" + escapeHtml(value) + "</dd></div>").join("");
  const problems = health?.issues || (store.monitoringStatus?.problems || []).filter((item) => item.kind === "token");
  displayProblems("account-health-errors", problems);
  const active = Object.values(health?.active || {}).sort((a, b) => Number(b.level === "red") - Number(a.level === "red"));
  const recovered = (health?.transitions || []).filter((event) => event.type === "recovered").slice(0, 5);
  document.getElementById("account-health-incidents").innerHTML = [
    ...active.map((item) => "<li class=\"" + (item.level === "red" ? "red" : "yellow") + "\"><strong>"
      + (item.level === "red" ? "Đỏ" : "Vàng") + " · " + escapeHtml(item.label) + "</strong>"
      + (item.reason ? " · " + escapeHtml(item.reason) : "")
      + (item.lastSeenAt < time ? " · Chưa xác minh lại ở lượt này" : "") + "</li>"),
    ...recovered.map((item) => "<li class=\"recovered\">Đã khắc phục · " + escapeHtml(item.label)
      + " · " + escapeHtml(formatDateTime(new Date(item.at).toISOString(), timeZone)) + "</li>")
  ].join("");
}

function fatigueDetail(flag) {
  const metric = flag.metric === "hook" ? "Hook rate" : "CTR liên kết";
  return metric + " " + monitorPercent(flag.current) + " so với " + monitorPercent(flag.baseline)
    + " · giảm " + monitorPercent(flag.drop) + " · Frequency " + monitorNumber(flag.frequency);
}

function renderCreativeAds(data, store, range, timeZone) {
  const { settings } = store;
  const report = data?.report;
  const creative = data?.creative;
  const today = window.AdsCommanderShared.accountClock(timeZone).date;
  const expected = dashboardMonitoring.assessmentRanges(today, settings.monitoring.assessmentDays);
  const latestAssessment = creative?.assessment || expected.assessment;
  const latestBaseline = creative?.baseline || expected.baseline;
  const currentFlags = dashboardMonitoring.sameRange(creative?.assessment, expected.assessment)
    && settings.operationMode !== "view" ? creative.flags || {} : {};
  document.getElementById("creative-updated-at").textContent = report
    ? "Cập nhật lúc " + formatDateTime(new Date(report.at).toISOString(), timeZone)
    : "Chờ lần làm mới cache theo lịch 30 phút.";
  document.getElementById("creative-period").textContent = [
    "Kỳ hiển thị " + monitorDayRange(range),
    "Kỳ đánh giá độc lập " + monitorDayRange(latestAssessment),
    "Baseline " + monitorDayRange(latestBaseline),
    creative?.at && !dashboardMonitoring.sameRange(creative.assessment, expected.assessment)
      ? "Chờ đánh giá kỳ mới " + monitorDayRange(expected.assessment) : null
  ].filter(Boolean).join(" · ");
  displayProblems("creative-errors", (store.monitoringStatus?.problems || []).filter((item) =>
    item.kind === "token" || /creative|video|Báo cáo Ad|Danh sách ad|Cache 3B/i.test(item.label)));

  const currency = data?.health?.account?.currency || settings.currency;
  const rows = report?.rows || [];
  dashboardCharts.renderCreative(rows,currentFlags,creative?.daily,latestBaseline,true,Boolean(report));
  const visible = rows.filter(ad => {
    const campaign = viewState.campaign === "all" || viewState.campaign === ad.campaignId;
    const tag = viewState.tag === "all" || viewState.tag === (store.campaignTags?.[ad.campaignId] || "untagged");
    const running = ad.status === "ACTIVE";
    const tone = currentFlags[ad.id] ? "warn" : running ? "good" : "inactive";
    const status = viewState.status === "all" || (viewState.status === "running" ? running : !running);
    return campaign && tag && status && (viewState.tone === "all" || viewState.tone === tone)
      && matchesDashboardSearch(ad.name,ad.campaignName,ad.adSetName);
  });
  const columns = [["name","Creative"],["status","Trạng thái"],["spend","Chi tiêu"],["impressions","Hiển thị"],["reach","Tiếp cận"],
    ["frequency","Tần suất"],["linkCtr","CTR liên kết"],["cpm","CPM"],["messageStarts","Tin nhắn"],
    ["costPerMessage","Chi phí/tin"],["purchases","Đơn"],["hook","Hook rate"],["hold","Hold rate"]];
  document.getElementById("creative-header").innerHTML = columns.map(([key,label],index) =>
    dashboardSortHeader("creative-header",key,label,index>1)).join("") + '<th scope="col">Đánh giá creative</th>';
  document.getElementById("creative-rows").innerHTML = visible.length ? sortedDashboardRows(visible,"creative-header").map((ad) => {
    const flag = currentFlags[ad.id];
    return '<tr><td><strong>' + escapeHtml(ad.name || ad.id) + '</strong><small>'
      + escapeHtml(ad.adSetName || ad.adSetId || "—") + " · " + escapeHtml(ad.campaignName || ad.campaignId || "—")
      + '</small></td><td>' + escapeHtml(ad.status || "—") + '</td>'
      + [monitorMoney(ad.spend, currency), monitorNumber(ad.impressions), monitorNumber(ad.reach),
        monitorNumber(ad.frequency), monitorPercent(ad.linkCtr), monitorMoney(ad.cpm, currency),
        monitorNumber(ad.messageStarts), monitorMoney(ad.costPerMessage, currency), monitorNumber(ad.purchases),
        monitorPercent(ad.hook), monitorPercent(ad.hold)].map((value) => '<td class="num">' + escapeHtml(value) + "</td>").join("")
      + '<td>' + (flag ? '<details><summary class="fatigue-badge">Creative mệt</summary><small>'
        + escapeHtml(fatigueDetail(flag)) + '</small></details>' : "—") + '</td></tr>';
  }).join("") : '<tr><td colspan="14">' + (report ? "Không có ad trong kỳ." : "Chưa có cache cho kỳ hiển thị.") + '</td></tr>';

  dashboardCreativeAlerts = Object.entries(currentFlags).sort((a,b)=>b[1].drop-a[1].drop);
  updateDashboardQueueBadge();
}
