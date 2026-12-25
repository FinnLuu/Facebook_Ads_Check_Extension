const {
  formatMoney,
  formatDateTime,
  formatDate,
  getAdSetTone,
  truncate,
  aggregateCampaigns,
  normalizeViewState,
  buildTimeRange,
  costPerResult,
  isRunning,
  OPERATION_MODES
} = window.AdsCommanderShared;

let latestStore = null;
let viewReport = null;
let viewIssue = null;
let viewZone = null;
let viewRequest = 0;
let stateRefreshTimer;
let undoExpiryTimer;
let viewState = {
  reportWindow: "today",
  customStartDate: "",
  customEndDate: "",
  campaign: "all",
  tag: "all",
  tone: "all",
  status: "all",
  search: ""
};

const METRICS = [
  { key: "spend", label: "Chi tiêu", type: "money" },
  { key: "messageStarts", label: "Tin nhắn", type: "number" },
  { key: "costPerMessageStart", label: "Chi phí/tin", type: "money" },
  { key: "purchases", label: "Đơn", type: "number" },
  { key: "cpa", label: "CPA", type: "money" },
  { key: "roas", label: "ROAS", type: "decimal" },
  { key: "ctr", label: "CTR", type: "percent" },
  { key: "cpc", label: "CPC", type: "money" },
  { key: "cpm", label: "CPM", type: "money" },
  { key: "clicks", label: "Click", type: "number" },
  { key: "impressions", label: "Hiển thị", type: "number" },
  { key: "purchaseValue", label: "Doanh thu Pixel", type: "money" }
];

document.addEventListener("DOMContentLoaded", withErrors(async () => {
  bindEvents();
  latestStore = await sendMessage({ type: "get-state" });
  Object.assign(viewState, normalizeViewState(latestStore.settings));
  syncFilterControls(viewState);
  await reloadView();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (Object.hasOwn(changes, "adsCommanderStore.taskDismissals")) refreshTodayTasks();
    const relevant = ["lastSyncAt", "lastSyncStatus", "syncIssue", "reportIssue", "settings", "deliveryIssues", "campaignTags", "pauseRecords", "operationHistory", "budgetLimitNotice", "historyStatus", "monitoringStatus", "crmAlerts", "scaleReport"];
    if (!relevant.some((key) => Object.hasOwn(changes, "adsCommanderStore." + key))) return;
    clearTimeout(stateRefreshTimer);
    stateRefreshTimer = setTimeout(withErrors(refresh), 50);
  });
}));

function activateDashboardTab(tab, focus = false) {
  for (const peer of tab.parentElement.querySelectorAll('[role="tab"]')) {
    const selected = peer === tab;
    peer.tabIndex = selected ? 0 : -1;
    peer.setAttribute("aria-selected", String(selected));
    document.getElementById(peer.getAttribute("aria-controls")).hidden = !selected;
  }
  if (focus) tab.focus();
}

function openDashboardSection(id) {
  const target = document.getElementById(id);
  if (!target) return;
  const panel = target.closest('[role="tabpanel"]');
  if (panel?.hidden) {
    const tab = document.getElementById(panel.getAttribute("aria-labelledby"));
    if (tab) activateDashboardTab(tab);
  }
  target.scrollIntoView({ block: "start" });
}

function bindDesktopControls() {
  const byId = id => document.getElementById(id);
  const links = [...document.querySelectorAll("#navigation a")];
  const toggle = byId("theme-toggle");
  const applyTheme = theme => {
    document.documentElement.dataset.theme = theme;
    toggle.setAttribute("aria-pressed", String(theme === "dark"));
    toggle.textContent = theme === "dark" ? "☀" : "☾";
  };
  if (typeof localStorage !== "undefined") {
    try { if (localStorage.getItem("ads-commander-theme") === "dark") applyTheme("dark"); }
    catch (_error) { /* Private browser profiles may disable local storage. */ }
  }
  toggle.addEventListener("click", () => {
    const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(theme);
    try { localStorage.setItem("ads-commander-theme",theme); }
    catch (_error) { /* The selected theme still applies for the current page. */ }
  });
  const paths = ["M3 11 12 3l9 8v9H3z M9 20v-6h6v6","M12 3 2 20h20z M12 9v4 M12 16h.01","M4 20V4 M4 20h16 M8 16l4-5 3 2 5-6","M3 5h18v14H3z M3 10h18 M9 10v9","M13 2 4 14h7l-1 8 10-12h-7z","M12 7v5l4 2 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z","M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8z M12 2v3 M12 19v3 M2 12h3 M19 12h3 M5 5l2 2 M17 17l2 2 M19 5l-2 2 M7 17l-2 2"];
  paths.splice(3,0,"M5 6h14v15l-3-2-4 2-4-2-3 2V6z M8 6V3h8v3 M8 11h8 M8 15h5");
  document.querySelectorAll("#navigation > *").forEach((node,i)=>
    node.insertAdjacentHTML("afterbegin",'<svg viewBox="0 0 24 24" aria-hidden="true"><path stroke="currentColor" fill="none" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="'+paths[i]+'"/></svg>'));
  if (links.length) {
    const spy = () => {
      const offset = Math.max(160, document.querySelector(".filters").offsetHeight + 36);
      const atBottom = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 3;
      const link = atBottom ? links.at(-1) : links.filter(item =>
        byId(item.hash.slice(1)).getBoundingClientRect().top <= offset).at(-1) || links[0];
      for (const item of links) {
        if (item === link) item.setAttribute("aria-current", "location");
        else item.removeAttribute("aria-current");
      }
    };
    window.addEventListener("scroll", spy, { passive: true });
    window.addEventListener("resize", spy, { passive: true });
  }
  byId("periods").addEventListener("click", event => {
    const period = event.target.closest("[data-period]")?.dataset.period;
    const apply = byId("apply-date-filter");
    if (!period || !latestStore || apply.disabled) return;
    byId("filter-report-window").value = period;
    toggleDateFields();
    if (period === "custom") byId("filter-start-date").focus();
    else apply.click();
  });
  for (const list of document.querySelectorAll('[role="tablist"]')) {
    activateDashboardTab(list.querySelector('[aria-selected="true"]'));
    list.addEventListener("click",event=>{
      const tab=event.target.closest('[role="tab"]');
      if(tab)activateDashboardTab(tab);
    });
    list.addEventListener("keydown",event=>{
      const tabs=[...list.querySelectorAll('[role="tab"]')];
      const index=tabs.indexOf(event.target);
      if(index<0)return;
      const next={ArrowRight:(index+1)%tabs.length,ArrowLeft:(index+tabs.length-1)%tabs.length,Home:0,End:tabs.length-1}[event.key];
      if(next===undefined)return;
      event.preventDefault();
      activateDashboardTab(tabs[next],true);
    });
  }
  byId("open-crm").addEventListener("click",()=>byId("crm-drawer").showModal());
  byId("attention").addEventListener("click",event=>{
    const section=event.target.closest("[data-dashboard-section]")?.dataset.dashboardSection;
    if(section)openDashboardSection(section);
  });
  document.querySelectorAll("[data-close]").forEach(button=>
    button.addEventListener("click",()=>byId(button.dataset.close).close()));
  for(const id of ["campaign-header","adset-header","creative-header"]){
    byId(id).addEventListener("click",event=>{
      const button=event.target.closest("[data-sort]");
      if(!button||!latestStore)return;
      const key=button.dataset.sort, previous=dashboardTableSort[id];
      dashboardTableSort[id]={key, ascending:previous?.key===key?!previous.ascending:["name","status","tone"].includes(key)};
      render(latestStore);
      [...byId(id).querySelectorAll("[data-sort]")].find(node=>node.dataset.sort===key)?.focus();
    });
  }
}

function bindEvents() {
  bindDesktopControls();
  dashboardCharts.bind();
  bindTodayTasks();
  bindCrmView();
  window.AdsOrders?.bind();
  bindScaleView();
  bindHistoryView();
  const emergency = document.getElementById("emergency-stop");
  const confirmation = document.getElementById("confirmation");
  emergency.addEventListener("click", () => {
    confirmation.returnValue = "cancel";
    confirmation.showModal();
  });
  confirmation.addEventListener("close", withErrors(async () => {
    if (confirmation.returnValue !== "stop") return;
    const button = emergency;
    button.disabled = true;
    try {
      await sendMessage({ type: "emergency-stop" });
      await refresh();
      toast("Đã dừng khẩn cấp. Chế độ hiện tại là Cảnh báo.");
    } finally {
      button.disabled = false;
    }
  }));
  for (const id of ["operation-date", "operation-rule"]) {
    document.getElementById(id).addEventListener("change", () => renderOperationHistory(latestStore));
  }
  document.getElementById("export-operations").addEventListener("click", withErrors(async () => {
    await refresh();
    downloadOperationsCsv(filteredOperations(latestStore));
  }));
  for (const id of ["operation-feed", "adset-table"]) {
    document.getElementById(id).addEventListener("click", withErrors(async (event) => {
      const button = event.target.closest("[data-restore]");
      if (!button) return;
      button.disabled = true;
      try {
        await sendMessage({
          type: button.dataset.restore, adSetId: button.dataset.adsetId, operationId: button.dataset.operationId
        });
        await refresh();
        if (!usingDefaultReport()) await reloadView();
        toast("Đã bật lại ad set.");
      } finally {
        button.disabled = false;
      }
    }));
  }
  document.getElementById("sync-now").addEventListener("click", withErrors(async () => {
    const result = await sendMessage({ type: "run-sync" });
    await refresh();
    if (!result.busy && !result.needsConfig && result.status !== "error" && !usingDefaultReport()) {
      await reloadView();
    }
    toast(result.busy ? "Đồng bộ đang chạy." : result.needsConfig ? "Cần cấu hình tài khoản Meta."
      : result.status === "error" ? result.issue?.message || "Không cập nhật được báo cáo." : result.superseded ? "Cấu hình đã đổi. Hãy làm mới lại."
        : "Đã làm mới dữ liệu.");
  }));

  document.getElementById("send-telegram-summary").addEventListener("click", withErrors(async () => {
    const payload = await sendMessage({ type: "send-telegram-summary" });
    toast(payload.sent ? "Đã gửi báo cáo Telegram." : "Chưa gửi được Telegram.");
  }));

  document.getElementById("export-json").addEventListener("click", withErrors(async () => {
    const payload = await sendMessage({ type: "export-json" });
    downloadJson(payload);
    toast("Đã xuất báo cáo JSON.");
  }));

  document.getElementById("open-settings").addEventListener("click", withErrors(async () => {
    await sendMessage({ type: "open-settings" });
  }));

  document.getElementById("filter-campaign").addEventListener("change", () => {
    viewState.campaign = document.getElementById("filter-campaign").value;
    render(latestStore);
  });

  document.getElementById("filter-tag").addEventListener("change", () => {
    viewState.tag = document.getElementById("filter-tag").value;
    render(latestStore);
  });

  document.getElementById("filter-tone").addEventListener("change", () => {
    viewState.tone = document.getElementById("filter-tone").value;
    render(latestStore);
  });

  document.getElementById("filter-status").addEventListener("change", () => {
    viewState.status = document.getElementById("filter-status").value;
    render(latestStore);
  });

  document.getElementById("filter-search").addEventListener("input", () => {
    viewState.search = document.getElementById("filter-search").value.trim().toLowerCase();
    render(latestStore);
  });

  document.getElementById("filter-report-window").addEventListener("change", toggleDateFields);

  document.getElementById("apply-date-filter").addEventListener("click", withErrors(async () => {
    const view = normalizeViewState({
      reportWindow: document.getElementById("filter-report-window").value,
      customStartDate: document.getElementById("filter-start-date").value,
      customEndDate: document.getElementById("filter-end-date").value
    });
    const error = document.getElementById("date-error");
    try {
      buildTimeRange(view.reportWindow, view.customStartDate, view.customEndDate, latestStore.accountTimeZone);
    } catch (issue) {
      error.textContent = issue.message;
      error.hidden = false;
      return;
    }
    error.hidden = true;
    Object.assign(viewState, view);
    viewReport = null;
    viewIssue = null;
    await reloadView();
    if (!viewIssue) toast("Đã áp dụng bộ lọc ngày.");
  }));
}

async function refresh() {
  const previousAccount = latestStore?.settings.adAccountId;
  latestStore = await sendMessage({ type: "get-state" });
  if (previousAccount !== latestStore.settings.adAccountId) {
    viewReport = null;
    viewIssue = null;
    viewZone = null;
    viewRequest += 1;
    document.getElementById("apply-date-filter").disabled = false;
    document.getElementById("view-loading").hidden = true;
  }
  render(latestStore);
}

function usingDefaultReport() {
  const context = latestStore?.reportContext;
  if (!context || context.accountId !== latestStore.settings.adAccountId) return false;
  const zone = latestStore.accountTimeZone;
  const range = buildTimeRange(viewState.reportWindow, viewState.customStartDate, viewState.customEndDate, zone);
  return range.since === context.range.since && range.until === context.range.until;
}

async function reloadView() {
  const request = ++viewRequest;
  if (!latestStore.settings.hasAccessToken || !latestStore.settings.adAccountId || usingDefaultReport()) {
    viewReport = null;
    viewIssue = null;
    viewZone = null;
    render(latestStore);
    return;
  }
  const button = document.getElementById("apply-date-filter");
  const loading = document.getElementById("view-loading");
  loading.hidden = false;
  button.disabled = true;
  try {
    const result = await sendMessage({ type: "get-report", viewState: normalizeViewState(viewState) });
    if (request !== viewRequest) return;
    viewReport = result.report || null;
    viewIssue = result.issue || null;
    viewZone = result.accountTimeZone || null;
    await refresh();
  } finally {
    if (request === viewRequest) {
      button.disabled = false;
      loading.hidden = true;
    }
  }
}

function renderIssues(store) {
  const banner = document.getElementById("sync-issue");
  const issues = [store.syncIssue, store.reportIssue, viewIssue, ...Object.values(store.deliveryIssues || {})]
    .filter(Boolean).map((issue) => issue.message);
  const messages = [...new Set(issues)];
  banner.hidden = messages.length === 0;
  banner.textContent = messages.join(" · ");
  const auth = [store.syncIssue, store.reportIssue, viewIssue].find((issue) =>
    issue?.kind === "token" || issue?.kind === "permission");
  renderDashboardHealth(store,null);
  document.getElementById("account-id-label").textContent = store.settings.adAccountId
    ? "ID " + store.settings.adAccountId : "Tài khoản Meta";
  document.getElementById("account-connection").textContent = auth?.kind === "token"
    ? "Token lỗi/hết hạn" : auth ? "Thiếu quyền Meta"
      : store.lastSyncAt ? "Tài khoản Meta" : "Chưa đồng bộ";
}

function render(store) {
  if (!store) {
    return;
  }

  const settings = store.settings || {};
  const report = usingDefaultReport() ? store : viewReport || {};
  const timeZone = report === store ? store.accountTimeZone : viewZone || store.accountTimeZone;
  const range = buildTimeRange(viewState.reportWindow, viewState.customStartDate, viewState.customEndDate, timeZone);
  const snapshots = report.snapshots || [];
  const tags = store.campaignTags || {};
  if (Array.isArray(report.snapshots)) renderCampaignFilterOptions(snapshots);
  renderTagFilterOptions(tags);
  const scopedSnapshots = applyFilters(snapshots, tags);
  const detailSnapshots = scopedSnapshots.filter(item => matchesDashboardSearch(item.name, item.campaignName));
  const campaigns = aggregateCampaigns(scopedSnapshots);
  const tableCampaigns = aggregateCampaigns(detailSnapshots.filter(item => matchesDashboardTone(item, getAdSetTone(item))));
  const tableRows = detailSnapshots.filter(item => matchesDashboardTone(item,getAdSetTone(item)));
  renderIssues(store);
  renderAutomationStatus(store);
  renderCrmSection(settings, report, timeZone, store.crmAlerts, dashboardCharts.updateCrm);
  renderScaleSection(store);
  document.getElementById("automation-empty").hidden = settings.scaleEnabled || (settings.crmEnabled && settings.adAccountId);
  refreshTodayTasks();

  document.getElementById("summary-risk").textContent = scopedSnapshots.filter(item => resolveTone(item,settings) === "risk").length;
  document.getElementById("summary-range").textContent = describeRange(viewState) + " · " + campaigns.length + " campaign";
  document.getElementById("last-sync").textContent = formatDateTime(store.lastSyncAt, timeZone);
  document.getElementById("mini-campaign-count").textContent = campaigns.length;
  document.getElementById("mini-adset-count").textContent = scopedSnapshots.length;
  document.getElementById("mini-best-roas").textContent = bestRoas(scopedSnapshots).toFixed(2);
  document.getElementById("mini-highest-spend").textContent = formatMoney(highestSpend(scopedSnapshots), settings.currency);

  renderMetricSelector(settings.selectedMetrics || []);
  dashboardCharts.render(store, report, scopedSnapshots, campaigns, range, timeZone, viewIssue || store.reportIssue);
  renderDashboardAlerts(scopedSnapshots, settings);
  const history = showHistory(store);
  renderCampaigns(tableCampaigns, settings, history);
  window.AdsOrders?.render(settings, aggregateCampaigns(snapshots), campaigns, range);
  renderTable(tableRows, settings, timeZone, history);
  renderOperationHistory(store);
  renderFeed("action-feed", store.actions || [], renderAction);
  renderFeed("log-feed", store.logs || [], renderLog);
  renderFeed("change-history-feed", store.changeHistory || [], renderChangeHistory);
  renderHistoryStatus(store);
  renderMonitoringDashboard(store, timeZone);
}
function syncFilterControls(settings) {
  document.getElementById("filter-report-window").value = settings.reportWindow || "today";
  document.getElementById("filter-start-date").value = settings.customStartDate || "";
  document.getElementById("filter-end-date").value = settings.customEndDate || "";
  toggleDateFields();
}

function toggleDateFields() {
  const selected = document.getElementById("filter-report-window").value;
  const custom = selected === "custom";
  document.getElementById("date-error").hidden = true;
  document.querySelectorAll("#periods button").forEach(button =>
    button.setAttribute("aria-pressed", String(button.dataset.period === selected)));
  document.querySelectorAll(".date-field").forEach((node) => {
    node.classList.toggle("hidden", !custom);
  });
}

function applyFilters(items, campaignTags) {
  return items.filter((item) => {
    const campaignMatch = viewState.campaign === "all" || item.campaignId === viewState.campaign;
    const currentTag = campaignTags[item.campaignId] || "untagged";
    const tagMatch = viewState.tag === "all" || currentTag === viewState.tag;
    return campaignMatch && tagMatch;
  });
}

function matchesDashboardSearch(...values) {
  const search = viewState.search;
  return !search || values.some(value => String(value || "").toLocaleLowerCase("vi").includes(search));
}

function matchesDashboardTone(item, tone) {
  return (viewState.tone === "all" || viewState.tone === tone)
    && (viewState.status === "all" || (viewState.status === "running" ? isRunning(item) : !isRunning(item)));
}

function renderCampaignFilterOptions(items) {
  const select = document.getElementById("filter-campaign");
  const current = viewState.campaign || "all";
  const campaigns = [...new Map(items.filter((item) => item.campaignId)
    .map((item) => [item.campaignId, item.campaignName])).entries()].sort((a, b) => a[1].localeCompare(b[1], "vi"));
  const names = new Map();
  for (const [, name] of campaigns) names.set(name, (names.get(name) || 0) + 1);
  select.innerHTML = '<option value="all">Tất cả</option>' + campaigns.map(([id, name]) =>
    '<option value="' + escapeHtml(id) + '">' + escapeHtml(names.get(name) > 1 ? name + " · " + id : name) + '</option>').join("");
  select.value = campaigns.some(([id]) => id === current) ? current : "all";
  viewState.campaign = select.value;
}

function renderTagFilterOptions(campaignTags) {
  const select = document.getElementById("filter-tag");
  const current = viewState.tag || "all";
  const values = Array.from(new Set(Object.entries(campaignTags).filter(([key, value]) => /^\d+$/.test(key) && value).map(([, value]) => value))).sort();
  select.innerHTML = [`<option value="all">Tất cả</option>`, `<option value="untagged">Chưa gắn tag</option>`, ...values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`)].join("");
  select.value = values.includes(current) || current === "untagged" ? current : "all";
  viewState.tag = select.value;
}

function renderMetricSelector(selectedMetrics) {
  const target = document.getElementById("metric-selector");
  target.innerHTML = METRICS.map((metric) => `
    <label class="metric-chip">
      <input type="checkbox" name="metric" value="${metric.key}" ${selectedMetrics.includes(metric.key) ? "checked" : ""} />
      <span>${metric.label}</span>
    </label>
  `).join("");

  target.querySelectorAll('input[name="metric"]').forEach((input) => {
    input.addEventListener("change", withErrors(async () => {
      const selected = Array.from(target.querySelectorAll('input[name="metric"]:checked')).map((node) => node.value);
      const payload = { selectedMetrics: selected.length ? selected : latestStore.settings.selectedMetrics };
      await sendMessage({ type: "save-settings", payload });
      await refresh();
    }));
  });
}

function renderDashboardHealth(store, health) {
  const status=document.getElementById("health");
  const incidents=Object.values(health?.active||{});
  const failed=store.syncIssue?.kind==="token"||store.syncIssue?.kind==="permission"
    || store.lastSyncStatus==="error";
  const warning=incidents.some(item=>item.level==="yellow")||store.syncIssue;
  const checked=health?.account?.accountStatus===1&&health?.checkedAt;
  const tone=failed||incidents.some(item=>item.level==="red")?"risk":warning?"warn":checked?"good":"inactive";
  status.className="pill "+tone;
  status.textContent="● "+(tone==="risk"?"Có sự cố":tone==="warn"?"Cần chú ý":tone==="good"?"Ổn định"
    :store.settings.accountHealthEnabled?"Chờ dữ liệu sức khỏe":"Giám sát sức khỏe đang tắt");
}

let dashboardAlertRows = [];
let dashboardCreativeAlerts = [];
let dashboardAlertSettings;

function updateDashboardQueueBadge() {
  const skip = new Set([...(todayTasksData?.tasks.map(task => task.key) || []), ...(todayTasksData?.dismissedKeys || [])]);
  const rows = dashboardAlertRows.filter(row => !skip.has("spend/" + row.id) && !skip.has("pause/" + row.id)).slice(0,5);
  const flags = dashboardCreativeAlerts.filter(([id]) => !skip.has("creative/" + id));
  const total = rows.length + flags.length + (todayTasksData?.tasks.length || 0);
  const alerts = document.getElementById("alert-panel");
  alerts.innerHTML = rows.length ? rows.map(item => {
    const tone = resolveTone(item,dashboardAlertSettings);
    return '<article class="alert-item"><span class="pill '+tone+'">'+(tone === "risk" ? "Rủi ro" : "Cần chú ý")+'</span>'
      +'<div><strong>'+escapeHtml(item.name)+'</strong><p>'+escapeHtml(item.reason || "Cần kiểm tra rule.")+'</p>'
      +'<p class="small">'+escapeHtml(item.campaignName || "Nhóm quảng cáo")+'</p>'
      +'<button type="button" data-open-adset="'+escapeHtml(item.id)+'">Mở chi tiết</button></div></article>';
  }).join("") : '<p class="state">Không có cảnh báo ad set bổ sung trong phạm vi này.</p>';
  document.getElementById("creative-alert-section").hidden = !flags.length;
  document.getElementById("creative-alert-list").innerHTML = flags.map(([,flag]) =>
    '<article class="alert-item"><span class="pill warn">Creative mệt</span><div><strong>'+escapeHtml(flag.name)
    +'</strong><p>'+escapeHtml(fatigueDetail(flag))+'</p><button type="button" data-dashboard-section="creative-monitoring-panel">Mở chi tiết</button></div></article>').join("");
  document.getElementById("alert-count").textContent = String(total);
  document.getElementById("queue-count").textContent = total + " việc";
}

function renderDashboardAlerts(snapshots, settings) {
  const urgent = {risk: 0, warn: 1};
  dashboardAlertSettings = settings;
  dashboardAlertRows = snapshots.filter(item => Object.hasOwn(urgent, resolveTone(item, settings)))
    .sort((a,b) => urgent[resolveTone(a,settings)] - urgent[resolveTone(b,settings)] || b.spend - a.spend);
  updateDashboardQueueBadge();
}

const dashboardTableSort = {};
const dashboardNameOrder = new Intl.Collator("vi", { numeric: true });
function sortedDashboardRows(rows,id) {
  const sort=dashboardTableSort[id];
  if(!sort)return rows;
  return [...rows].sort((a,b)=>{
    const av=a[sort.key],bv=b[sort.key];
    if(av==null||bv==null)return Number(av==null)-Number(bv==null);
    const delta=typeof av==="number"&&typeof bv==="number"?av-bv:dashboardNameOrder.compare(av,bv);
    return delta*(sort.ascending?1:-1);
  });
}

function dashboardSortHeader(id,key,label,numeric=false) {
  const sort=dashboardTableSort[id], active=sort?.key===key;
  return '<th scope="col"'+(numeric?' class="num"':'')
    +(active?' aria-sort="'+(sort.ascending?"ascending":"descending")+'"':'')+'>'
    +'<button type="button" data-sort="'+key+'">'+label+(active?(sort.ascending?" ↑":" ↓"):"")+'</button></th>';
}

function renderCampaigns(campaigns, settings, history) {
  const target = document.getElementById("campaign-table");
  const header = document.getElementById("campaign-header");
  const metrics = [
    { key: "messageStarts", label: "Số tin nhắn", type: "number" },
    { key: "costPerMessageStart", label: "Chi phí/tin", type: "money" },
    { key: "purchases", label: "Lượt mua", type: "number" },
    { key: "purchaseValue", label: "Giá trị lượt mua", type: "money" }
  ];
  const column = (key,label,numeric) => dashboardSortHeader("campaign-header",key,label,numeric);
  header.innerHTML = [column("name","Campaign"), '<th scope="col">Đơn khách</th>', column("status","Trạng thái"), '<th scope="col">Tag</th>',
    ...metrics.map(metric=>column(metric.key,metric.label,true)), column("adSetCount","Ad set",true),
    ...(history ? ['<th scope="col">Xu hướng 14 ngày</th>'] : []), '<th scope="col">Chi tiết</th>'].join("");

  if (!campaigns.length) {
    target.innerHTML = `<tr><td colspan="${metrics.length + 6 + Number(history)}">Chưa có dữ liệu campaign.</td></tr>`;
    return;
  }

  const tags = latestStore?.campaignTags || {};
  target.innerHTML = sortedDashboardRows(campaigns,"campaign-header")
    .map((campaign) => `
      <tr${history && campaign.id ? historyRowAttributes(campaign.id, campaign.name) : ""}>
        <td><div class="table-name">${history && campaign.id ? historyOpenButton(campaign.name) : "<strong>" + escapeHtml(campaign.name) + "</strong>"}</div></td>
        <td>${campaign.id ? '<button type="button" class="order-edit" data-orders="' + escapeHtml(campaign.id) + '">Nhập đơn</button>' : "—"}</td>
        <td>${escapeHtml(campaign.status)}</td>
        <td>${campaign.id ? renderTagSelect(campaign.id, tags[campaign.id] || "") : "—"}</td>
        ${metrics.map((metric) => `<td class="num">${formatMetric(campaign[metric.key], metric, settings.currency)}</td>`).join("")}
        <td class="num">${campaign.adSetCount}</td>
        ${history ? historySeriesCell("campaign", campaign.id) : ""}
        <td><details class="table-details"><summary>Xem chi tiết</summary><p>Chi tiêu ${dashboardCharts.moneyTitle(campaign.spend,settings.currency)}</p><p>CPA ${dashboardCharts.moneyTitle(campaign.cpa,settings.currency)} · ROAS ${campaign.roas}</p></details></td>
      </tr>
    `)
    .join("");

  target.querySelectorAll(".campaign-tag-select").forEach((select) => {
    select.addEventListener("change", withErrors(async (event) => {
      const node = event.currentTarget;
      await sendMessage({
        type: "set-campaign-tag",
        campaignId: node.dataset.campaignId,
        tag: node.value
      });
      await refresh();
    }));
  });
}

function renderTable(items, settings, timeZone, history) {
  const target = document.getElementById("adset-table");
  const header = document.getElementById("adset-header");
  const visibleMetrics = getVisibleMetrics(settings);
  const column = (key,label,numeric) => dashboardSortHeader("adset-header",key,label,numeric);
  header.innerHTML = [column("name","Campaign / Ad set"), column("status","Trạng thái"),
    ...visibleMetrics.map(metric=>column(metric.key,metric.label,true)), column("tone","Mức cảnh báo"),
    ...(history ? ['<th scope="col">Xu hướng 14 ngày</th>'] : []), '<th scope="col">Chi tiết</th>'].join("");

  if (!items.length) {
    target.innerHTML = `<tr><td colspan="${visibleMetrics.length + 4 + Number(history)}">Chưa có dữ liệu.</td></tr>`;
    return;
  }

  target.innerHTML = sortedDashboardRows(items,"adset-header").map((item) => {
    const tone = resolveTone(item, settings);
    const toneLabel = tone === "risk" ? "Rủi ro" : tone === "warn" ? "Cần chú ý" : tone === "inactive" ? "—" : "Ổn định";
    return `
      <tr${history && item.id ? historyRowAttributes(item.id, item.name) : ""}>
        <td>
          <div class="table-name">
            ${history && item.id ? historyOpenButton(item.name) : "<strong>" + escapeHtml(item.name) + "</strong>"}
            <span>${escapeHtml(item.campaignName)}</span>
          </div>
        </td>
        <td><div class="table-name">
          <strong>${escapeHtml(item.status || "UNKNOWN")}</strong>
          ${item.learningStatus && item.learningStatus !== item.status && item.learningStatus !== "SUCCESS"
            ? "<span>" + escapeHtml(item.learningStatus) + "</span>" : ""}
          ${item.campaignStatus !== "ACTIVE" ? "<span>Campaign · " + escapeHtml(item.campaignStatus || "UNKNOWN") + "</span>" : ""}
          ${item.extensionPausedAt ? "<span>Extension pause · " + escapeHtml(formatDateTime(item.extensionPausedAt, timeZone)) + "</span>" : ""}
          ${item.pauseOperationId ? restoreButton("resume-adset", item.id, item.pauseOperationId, settings.operationMode) : ""}
        </div></td>
        ${visibleMetrics.map((metric) => `<td class="num">${formatMetric(item[metric.key], metric, settings.currency)}</td>`).join("")}
        <td><span class="tone-pill ${tone}">${toneLabel}</span></td>
        ${history ? historySeriesCell("adset", item.id) : ""}
        <td><details class="table-details"><summary>Xem chi tiết</summary><p>${escapeHtml(item.reason || "Chưa có cảnh báo cho ad set này.")}</p></details></td>
      </tr>
    `;
  }).join("");
}

function resolveTone(item, settings) {
  return getAdSetTone(item);
}

function renderFeed(targetId, items, renderer) {
  const target = document.getElementById(targetId);
  if (!items.length) {
    target.innerHTML = `<div class="feed-item"><div class="feed-copy"><strong>Chưa có dữ liệu</strong></div></div>`;
    return;
  }
  target.innerHTML = items.slice(0, 10).map(renderer).join("");
}

function renderAutomationStatus(store) {
  const mode = store.settings.operationMode;
  document.getElementById("operation-mode").textContent = "Chế độ · " + (OPERATION_MODES[mode] || OPERATION_MODES.alert);
  const notice = document.getElementById("automation-issue");
  const messages = [
    store.settings.operationModeNeedsReview ? "Auto-pause cũ đã chuyển về Cảnh báo. Hãy chọn lại chế độ trong Thiết lập." : "",
    store.budgetLimitNotice ? "Vượt giới hạn tự động · " + store.budgetLimitNotice : ""
  ].filter(Boolean);
  notice.hidden = !messages.length;
  notice.textContent = messages.join(" ");
}

function filteredOperations(store) {
  const rule = document.getElementById("operation-rule").value || "all";
  const date = document.getElementById("operation-date").value;
  return (store.operationHistory || []).filter((item) => item.accountId === store.settings.adAccountId
    && (rule === "all" || item.ruleKey === rule) && (!date || item.day === date));
}

const operationTypes = { pause: "Pause", resume: "Bật lại", undo: "Hoàn tác", scale_increase: "Tăng ngân sách", scale_undo: "Hoàn tác ngân sách" };
const operationResults = {
  pending: "Chờ xác nhận API", succeeded: "Thành công", failed: "Meta từ chối",
  unknown: "Chưa xác minh được kết quả", cancelled: "Đã hủy", dryrun: "Dry-run"
};

function renderOperationHistory(store) {
  clearTimeout(undoExpiryTimer);
  const now = Date.now();
  let nextExpiry = Infinity;
  const select = document.getElementById("operation-rule");
  const selected = select.value || "all";
  const rules = [...new Set((store.operationHistory || []).map((item) => item.ruleKey).filter(Boolean))].sort();
  select.innerHTML = '<option value="all">Tất cả</option>' + rules.map((rule) =>
    '<option value="' + escapeHtml(rule) + '">' + escapeHtml(rule) + '</option>').join("");
  select.value = rules.includes(selected) ? selected : "all";
  const target = document.getElementById("operation-feed");
  const records = filteredOperations(store);
  target.innerHTML = records.length ? records.map((record) => {
    const isBudget = record.type === "scale_increase" || record.type === "scale_undo";
    const pause = store.pauseRecords?.[record.adSetId];
    const restoreUntil = Date.parse(pause?.at) + 30 * 60000;
    const showUndo = record.type === "pause" && record.result === "succeeded"
      && pause?.operationId === record.id && pause.pauseUpdatedTime && !pause.restorePending && now < restoreUntil;
    if (showUndo) nextExpiry = Math.min(nextExpiry, restoreUntil);
    const budgetUndoUntil = isBudget ? scaleUndoUntil(record, store, now) : null;
    if (budgetUndoUntil) nextExpiry = Math.min(nextExpiry, budgetUndoUntil);
    const title = (record.result === "dryrun" ? (isBudget ? "SẼ tăng ngân sách" : "SẼ pause") : operationTypes[record.type] || record.type)
      + " · " + record.adSetName;
    const budget = (amount) => scaleBudgetText(amount, record.currency, record.currencyOffset);
    const change = isBudget ? budget(record.before) + " → " + budget(record.after ?? record.intendedBudget)
      : record.before + " → " + (record.after || record.intendedStatus || "—");
    const status = [operationResults[record.result] || record.result,
      change, record.reason,
      record.api?.code ? "Meta " + record.api.code : ""].filter(Boolean).join(" · ");
    return '<article class="feed-item"><div class="feed-copy"><strong>' + escapeHtml(title)
      + '</strong><span>' + escapeHtml(record.campaignName + " · " + record.ruleKey + " · " + status)
      + '</span><small>' + escapeHtml(formatDateTime(record.at, store.accountTimeZone))
      + '</small><details><summary>Ngưỡng, số liệu và kết quả API</summary><pre>'
      + escapeHtml(JSON.stringify({ id: record.id, adSetId: record.adSetId, campaignId: record.campaignId,
        objectLevel: record.objectLevel, objectId: record.objectId, budgetField: record.budgetField,
        thresholds: record.thresholds, metrics: record.metrics, api: record.api }, null, 2))
      + '</pre></details>' + (showUndo ? restoreButton("undo-pause", record.adSetId, record.id, store.settings.operationMode) : "")
      + (budgetUndoUntil ? scaleUndoButton(record, store.settings.operationMode) : "") + '</div></article>';
  }).join("") : '<div class="feed-item"><div class="feed-copy"><span>Chưa có hành động phù hợp.</span></div></div>';
  if (Number.isFinite(nextExpiry)) {
    undoExpiryTimer = setTimeout(() => renderOperationHistory(latestStore), Math.max(0, nextExpiry - Date.now()));
  }
}

function restoreButton(type, id, operationId, mode) {
  return '<button type="button" class="action-button muted restore-button" data-restore="' + type
    + '" data-adset-id="' + escapeHtml(id) + '" data-operation-id="' + escapeHtml(operationId) + '"'
    + (mode === "auto" ? "" : ' disabled title="Chỉ khả dụng ở chế độ Tự động"') + '>'
    + (type === "undo-pause" ? "Hoàn tác" : "Bật lại") + "</button>";
}

function downloadOperationsCsv(records) {
  const fields = ["id", "type", "at", "day", "accountId", "adSetId", "adSetName", "campaignId", "campaignName",
    "ruleKey", "thresholds", "metrics", "dailyBudget", "before", "intendedStatus", "after", "result", "api", "sourceOperationId",
    "objectLevel", "objectId", "budgetField", "intendedBudget", "currency", "currencyOffset", "reason"];
  const cell = (value) => {
    let text = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    if (/^[\s]*[=+\-@]|^[\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  const rows = [fields, ...records.map((record) => fields.map((field) => record[field]))];
  const csv = "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
  const href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = href;
  link.download = "ads-commander-lich-su-hanh-dong.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 0);
}

function renderAction(item) {
  const tone = item.autoPaused ? "risk" : "warn";
  return `
    <article class="feed-item">
      <span class="feed-tone ${tone}"></span>
      <div class="feed-copy">
        <strong>${escapeHtml(item.adSetName)}</strong>
        <span>${escapeHtml(item.reason)}</span>
        <small>${formatDateTime(item.at)}</small>
      </div>
    </article>
  `;
}

function renderLog(item) {
  const tone = item.key.includes("failed") ? "risk" : item.key.includes("saved") ? "good" : "warn";
  return `
    <article class="feed-item">
      <span class="feed-tone ${tone}"></span>
      <div class="feed-copy">
        <strong>${escapeHtml(item.message)}</strong>
        <span>${escapeHtml([item.key, item.detail?.operation, item.detail?.code ? "Meta " + item.detail.code + (item.detail.subcode ? "/" + item.detail.subcode : "") : null].filter(Boolean).join(" · "))}</span>
        <small>${formatDateTime(item.at)}</small>
      </div>
    </article>
  `;
}

function renderChangeHistory(item) {
  const detail = formatChangeHistoryDetail(item.detail || {});
  return `
    <article class="feed-item">
      <span class="feed-tone ${changeHistoryTone(item.type)}"></span>
      <div class="feed-copy">
        <strong>${escapeHtml(item.title || item.type)}</strong>
        <span>${escapeHtml(detail)}</span>
        <small>${formatDateTime(item.at)}</small>
      </div>
    </article>
  `;
}

function getVisibleMetrics(settings) {
  const selected = Array.isArray(settings.selectedMetrics) ? settings.selectedMetrics : [];
  const metrics = METRICS.filter((metric) => selected.includes(metric.key));
  return metrics.length ? metrics : METRICS.slice(0, 6);
}

function formatMetric(value, metric, currency) {
  if (metric.type === "money") return dashboardCharts.moneyTitle(value, currency);
  if (metric.type === "percent") return `${Number(value || 0).toFixed(2)}%`;
  if (metric.type === "decimal") return Number(value || 0).toFixed(2);
  return Number(value || 0).toLocaleString("vi-VN");
}

function renderTagSelect(campaignId, value) {
  const tags = [...new Set(["", "scale", "không scale", "test", "test creative", "retarget", "camp chính", ...(latestStore?.settings.guardrails.exemptTags || []), value])];
  return `
    <select class="campaign-tag-select" data-campaign-id="${escapeHtml(campaignId)}">
      ${tags.map((tag) => `<option value="${escapeHtml(tag)}" ${value === tag ? "selected" : ""}>${escapeHtml(tag || "Chưa gắn")}</option>`).join("")}
    </select>
  `;
}

function sum(items, key) {
  return items.reduce((acc, item) => acc + Number(item[key] || 0), 0);
}

function bestRoas(items) {
  return items.reduce((best, item) => Math.max(best, Number(item.roas || 0)), 0);
}

function highestSpend(items) {
  return items.reduce((best, item) => Math.max(best, Number(item.spend || 0)), 0);
}

function describeRange(settings) {
  if (settings.reportWindow === "custom" && settings.customStartDate && settings.customEndDate) {
    return `${formatDate(settings.customStartDate)} - ${formatDate(settings.customEndDate)}`;
  }
  const labels = {
    today: "Hôm nay",
    yesterday: "Hôm qua",
    last_3d: "3 ngày gần nhất",
    last_7d: "7 ngày gần nhất",
    custom: "Tùy chỉnh ngày"
  };
  return labels[settings.reportWindow] || settings.reportWindow;
}

function changeHistoryTone(type) {
  if (type === "auto_pause") return "risk";
  if (type === "automation_alert") return "warn";
  return "good";
}

function formatChangeHistoryDetail(detail) {
  if (Array.isArray(detail.changes) && detail.changes.length) {
    return detail.changes.map((item) => `${item.label}: ${item.before} -> ${item.after}`).join(" | ");
  }
  if (detail.adSetName || detail.adSetId) {
    return [detail.campaignName, detail.adSetName, detail.metric, detail.reason].filter(Boolean).join(" | ");
  }
  if (detail.adSetId) {
    return `Ad set: ${detail.adSetId}`;
  }
  return "Đã cập nhật.";
}

function downloadJson(payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `ads-commander-report-${Date.now()}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

async function sendMessage(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response.ok) {
    throw new Error(response.error || "Request failed");
  }
  return response.data;
}

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 2200);
}

function withErrors(handler) {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (error) {
      toast(error.message || "Yêu cầu thất bại.");
    }
  };
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// Desktop charts use report data and the same local history database as the detail tables.
const dashboardCharts = (() => {
  const $ = id => document.getElementById(id);
  const shared = window.AdsCommanderShared;
  const fields = ["spend", "impressions", "clicks", "messageStarts", "purchases", "purchaseValue"];
  const metrics = [
    ["spend", "Chi tiêu", "summary-spend"], ["messageStarts", "Tin nhắn", "summary-messages"],
    ["costPerMessageStart", "Chi phí/tin", "summary-cpmg"], ["purchases", "Đơn", "summary-purchases"],
    ["cpa", "CPA", "summary-cpa"], ["roas", "ROAS", "summary-roas"]
  ];
  const labelOf = key => metrics.find(metric => metric[0] === key)?.[1] || key;
  const n = value => Number.isFinite(value) ? value.toLocaleString("vi-VN", { maximumFractionDigits: 1 }) : "—";
  const percent = value => Number.isFinite(value) ? n(value) + "%" : "—";
  const ratio = (num, den) => den > 0 ? num / den : null;
  const short = day => day.slice(8) + "/" + day.slice(5, 7);
  const offset = shared.offsetDateString;
  const panel = (message = "Chưa có dữ liệu cho phạm vi này.") => '<div class="state" role="status">' + escapeHtml(message) + '</div>';
  const bar = (value, tone = "") => '<span class="bar" aria-hidden="true"><i class="' + tone + '" style="width:' + Math.max(0, Math.min(100, value)) + '%"></i></span>';

  let current;
  let historyCache;
  let placementPlatform = "all";
  let creativePoints = [], creativeFlags = {}, creativeSeries, creativePeriod;
  const charts = new Map();

  function money(value, currency) {
    if (!Number.isFinite(value) || currency !== "VND") return formatMoney(value, currency);
    const magnitude = Math.abs(value);
    if (magnitude >= 1e9) return n(value / 1e9) + " tỷ";
    if (magnitude >= 1e6) return n(value / 1e6) + " tr";
    if (magnitude >= 1e3) return n(value / 1e3) + "k";
    return formatMoney(value, currency);
  }

  function totals(rows) {
    const summary = Object.fromEntries(fields.map(key => [key, sum(rows, key)]));
    return {
      ...summary, cpa: ratio(summary.spend, summary.purchases),
      costPerMessageStart: ratio(summary.spend, summary.messageStarts), roas: ratio(summary.purchaseValue, summary.spend)
    };
  }

  function rowWithRatios(row) {
    return {...row, cpa: ratio(row.spend, row.purchases),
      costPerMessageStart: ratio(row.spend, row.messageStarts), roas: ratio(row.purchaseValue, row.spend)};
  }

  function moneyTitle(value, currency) {
    return '<span title="' + escapeHtml(formatMoney(value, currency)) + '">' + escapeHtml(money(value, currency)) + '</span>';
  }

  function metricHtml(key, amount, currency) {
    if (["spend", "cpa", "costPerMessageStart"].includes(key)) return moneyTitle(amount, currency);
    return escapeHtml(key === "roas" && Number.isFinite(amount) ? n(amount) + "×" : n(amount));
  }

  function targetFor(key, settings) {
    return {cpa: settings.rules?.cpa3h?.threshold, costPerMessageStart: settings.rules?.messageStartCost?.threshold,
      roas: settings.rules?.roasLow?.threshold}[key];
  }

  function datesBetween(start, end, maxDays) {
    const days = [];
    for (let date = start; date <= end && days.length <= maxDays; date = offset(date, 1)) days.push(date);
    return days.length <= maxDays ? days : [];
  }

  function periodLabel(since, until) {
    return since === until ? short(until) : short(since) + "–" + short(until);
  }

  function pathFor(points) {
    return points.map((point, index) => point
      ? (index && points[index - 1] ? "L" : "M") + point[0].toFixed(1) + " " + point[1].toFixed(1) : "").join(" ");
  }

  function chart(label, width, height, body, fit = false) {
    return '<div class="chart-wrap' + (fit ? ' chart-fit' : '') + '"><div class="chart-scroll" tabindex="0" aria-label="Cuộn biểu đồ">'
      + '<svg role="group" aria-label="' + escapeHtml(label) + '" viewBox="0 0 ' + width + ' ' + height + '">' + body
      + '</svg></div><div class="chart-tooltip" aria-hidden="true" hidden></div></div>';
  }

  function hit(shape, attributes, label, extra = "") {
    const name = escapeHtml(label);
    return '<' + shape + ' ' + attributes + ' tabindex="0" data-tip="' + name + '" aria-label="' + name + '" ' + extra + '>'
      + '<title>' + name + '</title></' + shape + '>';
  }

  function grid(left, right, top, height, label) {
    return Array.from({length: 5}, (_, index) => {
      const y = top + height * index / 4;
      return '<line class="gridline" x1="' + left + '" x2="' + right + '" y1="' + y + '" y2="' + y + '"/>'
        + '<text x="' + (left - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + escapeHtml(label(1-index/4)) + '</text>';
    }).join("");
  }

  function paint(element) {
    const chartData = charts.get(element);
    const width = element.clientWidth;
    if (!chartData || !width) return;
    const height = chartData.fillHeight ? element.clientHeight - 6 : 0;
    const size = width + "/" + height;
    if (chartData.size !== size) {
      chartData.size = size;
      element.innerHTML = chartData.draw(width, height);
    }
  }

  function fit(id, draw, fillHeight = false) {
    const element = $(id);
    charts.set(element, {draw, fillHeight, size: ""});
    paint(element);
  }

  function empty(id, message) {
    const element = $(id);
    charts.delete(element);
    element.innerHTML = panel(message);
  }

  function reportProblem() {
    return current.issue ? "Chưa tải được báo cáo: " + current.issue.message : undefined;
  }

  function dailyRows(days, sameDay = true) {
    if (!current.scoped) {
      return days.map(date => {
        const row = current.trend.get(date);
        return row ? rowWithRatios(row) : null;
      });
    }
    const history = current.history;
    if (!current.campaignIds.size || current.campaigns.some(row => !row.id)) return days.map(() => null);
    return days.map(date => {
      if (sameDay && current.range.since === date && current.range.until === date) return totals(current.rows);
      const rows = [...current.campaignIds].map(id => history?.daily.get(id)?.get(date));
      return rows.every(Boolean) ? totals(rows) : null;
    });
  }

  function previousTotals() {
    if (!current.scoped) {
      const previous = current.report.comparisons?.previous;
      if (!previous) return null;
      return {...previous, roas: Number.isFinite(previous.purchaseValue) ? ratio(previous.purchaseValue, previous.spend) : null};
    }
    const days = datesBetween(current.previous.since, current.previous.until, 60);
    const rows = dailyRows(days, false);
    return rows.length && rows.every(Boolean) ? totals(rows) : null;
  }

  function renderKpis() {
    const {settings} = current.store;
    const currency = settings.currency;
    const previous = previousTotals();
    const actual = totals(current.rows);
    const hasReport = Array.isArray(current.report.snapshots);
    const previousLabel = periodLabel(current.previous.since, current.previous.until);
    const todayLabel = current.range.since === current.today && current.range.until === current.today;
    const baseline = todayLabel ? "So với hôm qua cả ngày" : "So với " + previousLabel + (current.previous.since === current.previous.until ? " cả ngày" : "");
    const days = datesBetween(offset(current.range.until, -13), current.range.until, 14);
    const daily = dailyRows(days);
    const margin = Number(settings.profitMarginPercent);
    for (const [key, label, id] of metrics) {
      const field = $(id);
      const value = hasReport ? actual[key] : null;
      field.textContent = ["spend","cpa","costPerMessageStart"].includes(key) ? money(value, currency)
        : n(value) + (key === "roas" && Number.isFinite(value) ? "×" : "");
      field.title = ["spend","cpa","costPerMessageStart"].includes(key) ? formatMoney(value, currency) : "";
      const base = previous?.[key];
      const change = Number.isFinite(base) && base !== 0 && Number.isFinite(value) ? (value - base) / base * 100 : null;
      const lower = ["cpa","costPerMessageStart"].includes(key);
      const tone = !change || key === "spend" ? "inactive" : (lower ? change < 0 : change > 0) ? "good" : "risk";
      const delta = change === null ? "Chưa có mốc so sánh" : (change > 0 ? "↑ " : change < 0 ? "↓ " : "– ") + percent(Math.abs(change));
      const goal = targetFor(key, settings);
      const targetTone = !Number.isFinite(value) ? "inactive" : (key === "roas" ? value >= goal : value <= goal) ? "good" : "risk";
      const series = daily.map(row => row?.[key]);
      const trend = series.some(Number.isFinite)
        ? '<div class="kpi-spark" role="img" aria-label="' + escapeHtml(label + " trong 14 ngày") + '">' + sparkSvg(series, 110, 28) + '</div>' : '';
      $(id + "-meta").innerHTML = '<span class="pill ' + tone + '">' + delta + '</span><span class="small kpi-baseline">'
        + escapeHtml(baseline) + '</span>' + trend
        + (Number.isFinite(goal) ? '<span class="pill ' + targetTone + '">Ngưỡng ' + metricHtml(key,goal,currency) + '</span>' : '')
        + (key === "roas" && margin > 0 ? '<span class="small">Hòa vốn ' + n(100 / margin) + '×</span>' : '');
    }
    $("comparison-range").textContent = previousLabel + (current.previous.since === current.previous.until ? " · Cả ngày" : " · Kỳ liền trước cùng số ngày");
    $("comparison-grid").innerHTML = previous
      ? '<div class="table-scroll"><table class="comparison-table"><thead><tr><th scope="col">Kỳ báo cáo</th>'
        + metrics.map(([,label])=>'<th scope="col" class="num">'+label+'</th>').join("")
        + '</tr></thead><tbody><tr><th scope="row">'+escapeHtml(previousLabel)+'</th>'
        + metrics.map(([key])=>'<td class="num">'+metricHtml(key,previous[key],currency)+'</td>').join("")
        + '</tr></tbody></table></div>'
      : panel(reportProblem() || (current.scoped ? "Chưa đủ lịch sử chiến dịch cho toàn bộ kỳ đối chiếu." : "Chưa có dữ liệu kỳ trước."));
  }
  function renderDaily() {
    const {settings} = current.store;
    const currency = settings.currency;
    const key = $("daily-metric").value || "costPerMessageStart";
    const count = Number($("daily-days").value) || 7;
    const days = datesBetween(offset(current.range.until,1-count),current.range.until,count);
    const rows = dailyRows(days);
    const threshold = targetFor(key,settings);
    $("metric-name").textContent = labelOf(key);
    $("metric-target").textContent = Number.isFinite(threshold) ? "Ngưỡng " + money(threshold,currency) : "Chưa có ngưỡng";
    $("metric-target").title = formatMoney(threshold,currency);
    $("daily-note").textContent = "Đến " + short(current.range.until) + " · Trục trái chi tiêu, trục phải " + labelOf(key)
      + (current.scoped ? " · Theo chiến dịch đã lọc" : " · Toàn tài khoản");
    if (!rows.some(Boolean)){
      empty("daily-performance-chart",reportProblem() || (current.scoped
        ? "Chưa có lịch sử theo ngày cho campaign đã lọc. Bật Lưu lịch sử trong Thiết lập để lưu dữ liệu." : undefined));
      return;
    }
    fit("daily-performance-chart",width=>{
      const left=60,right=width-57,top=20,height=188;
      const step=(right-left)/days.length;
      const maxSpend=Math.max(1,...rows.map(row=>row?.spend??0))*1.1;
      const maxCost=Math.max(1,threshold??0,...rows.map(row=>row?.[key]??0))*1.1;
      const x=i=>left+(i+.5)*step, sy=v=>top+height*(1-v/maxSpend), cy=v=>top+height*(1-v/maxCost);
      let body=grid(left,right,top,height,p=>money(p*maxSpend,currency));
      body+=Array.from({length:5},(_,i)=>'<text x="'+(right+6)+'" y="'+(top+height*i/4+4)+'">'+escapeHtml(money(maxCost*(1-i/4),currency))+'</text>').join("");
      if(Number.isFinite(threshold))body+='<line class="goal" x1="'+left+'" x2="'+right+'" y1="'+cy(threshold)+'" y2="'+cy(threshold)+'"/>';
      const tickEvery=Math.ceil(days.length/7);
      days.forEach((date,i)=>{
        if((i%tickEvery===0&&i<=days.length-1-tickEvery)||i===days.length-1)body+='<text x="'+x(i)+'" y="231" text-anchor="middle">'+short(date)+'</text>';
        const row=rows[i];
        if(!row)return;
        const w=Math.min(36,step*.56);
        body+='<rect x="'+(x(i)-w/2)+'" y="'+sy(row.spend)+'" width="'+w+'" height="'+(top+height-sy(row.spend))+'" rx="3" fill="var(--accent)" opacity=".8"/>';
      });
      body+='<path class="chart-line" d="'+pathFor(rows.map((row,i)=>Number.isFinite(row?.[key])?[x(i),cy(row[key])]:null))+'"/>';
      rows.forEach((row,i)=>{
        if(Number.isFinite(row?.[key]))body+='<circle cx="'+x(i)+'" cy="'+cy(row[key])+'" r="3" fill="var(--chart)"/>';
        const label=short(days[i])+(row?' · Chi tiêu '+formatMoney(row.spend,currency)+' · '+labelOf(key)+' '+formatMoney(row[key],currency):' · Chưa có dữ liệu');
        body+=hit("rect",'class="svg-hit" x="'+(left+i*step)+'" y="'+top+'" width="'+step+'" height="'+height+'"',label);
      });
      return chart("Chi tiêu và "+labelOf(key)+" theo ngày",width,241,body,true);
    });
  }

  function renderBubble() {
    const settings=current.store.settings,currency=settings.currency;
    const key=$("bubble-metric").value||"cpa";
    const caption=$("bubble-caption"),plot=$("bubble-plot"),note=$("bubble-note"),leaders=$("bubble-leaders"),status=$("bubble-status");
    const rows=current.campaigns.filter(row=>row.spend>0).map(rowWithRatios);
    const noData=!rows.length;
    for(const node of [caption,plot,note,leaders])node.hidden=noData;
    status.hidden=!noData;
    if(noData){
      charts.delete(plot);
      status.innerHTML=panel(reportProblem());
      return;
    }
    const ranked=[...rows].sort((a,b)=>b.spend-a.spend);
    const middle=Math.floor((ranked.length-1)/2);
    const spendCut=ranked.length===1?ranked[0].spend/2:(ranked[middle].spend+ranked[Math.ceil((ranked.length-1)/2)].spend)/2;
    const goal=targetFor(key,settings);
    const labels=key==="cpa"?["Sửa","Cắt","Giữ","Scale"]:["Giữ","Scale","Sửa","Cắt"];
    const metricValue=amount=>key==="cpa"?money(amount,currency):n(amount)+"×";
    caption.textContent=labelOf(key)+" · Ngưỡng "+metricValue(goal)+" · Chọn bóng để lọc";
    note.hidden=key!=="cpa"||!rows.some(row=>row.purchases===0);
    leaders.innerHTML=labels.map((label,i)=>{
      const row=ranked.find(candidate=>(candidate[key]===null||candidate[key]>goal?0:2)+(candidate.spend>=spendCut?1:0)===i);
      const name=row&&row.id?'<button type="button" data-campaign="'+escapeHtml(row.id)+'">'+escapeHtml(row.name)+'</button>'
        :row?'<strong>'+escapeHtml(row.name)+'</strong>':'<span class="small">Chưa có campaign</span>';
      return '<li><span class="small">'+label+' · Chi tiêu '+(i%2?"cao":"thấp")+'</span>'+name
        +(row?'<span class="small">'+moneyTitle(row.spend,currency)+' · '+labelOf(key)+' '+metricHtml(key,row[key],currency)+'</span>':'')+'</li>';
    }).join("");
    fit("bubble-plot",(width,height)=>{
      const left=60,right=width-24,top=24,plotHeight=height-69;
      const maxX=ranked[0].spend*1.12,maxY=Math.max(1,goal*1.25,...rows.map(row=>row[key]??0))*1.1;
      const x=v=>left+(right-left)*v/maxX,y=v=>top+plotHeight*(1-v/maxY);
      const midX=x(spendCut),midY=y(goal);
      let body=grid(left,right,top,plotHeight,part=>metricValue(part*maxY));
      body+='<line class="goal" x1="'+midX+'" x2="'+midX+'" y1="'+top+'" y2="'+(top+plotHeight)+'"/><line class="goal" x1="'+left+'" x2="'+right+'" y1="'+midY+'" y2="'+midY+'"/>';
      labels.forEach((label,i)=>body+='<text x="'+(i%2?midX+9:left+9)+'" y="'+(i<2?top+16:top+plotHeight-8)+'">'+label+'</text>');
      for(const row of rows){
        const good=key==="cpa"?row.cpa!==null&&row.cpa<=goal:row.roas>=goal;
        const color=good?"var(--good)":"var(--risk)";
        const label=row.name+" · "+formatMoney(row.spend,currency)+" · "+labelOf(key)+" "+(key==="cpa"?formatMoney(row.cpa,currency):metricValue(row.roas))+" · "+n(row.purchases)+" đơn";
        const attrs='cx="'+x(row.spend)+'" cy="'+(row[key]===null?top+7:y(row[key]))+'" r="'+(4+Math.min(14,Math.sqrt(row.purchases)*2.5))+'" fill="'+color+'" fill-opacity=".32" stroke="'+color+'"';
        body+=hit("circle",attrs,label,row.id?'role="button" data-campaign="'+escapeHtml(row.id)+'"':"");
      }
      body+='<text x="'+left+'" y="'+(height-23)+'">0</text><text x="'+midX+'" y="'+(height-23)+'" text-anchor="middle">'+escapeHtml(money(spendCut,currency))+'</text><text x="'+right+'" y="'+(height-23)+'" text-anchor="end">'+escapeHtml(money(maxX,currency))+'</text><text x="'+midX+'" y="'+(height-5)+'" text-anchor="middle">Chi tiêu →</text>';
      return chart("Chi tiêu, "+labelOf(key)+" và số đơn theo campaign",width,height,body,true);
    },true);
  }

  function renderBurn() {
    const {settings}=current.store,currency=settings.currency;
    const threshold=targetFor("cpa",settings);
    const eligible=current.rows.filter(row=>isRunning(row)&&row.spend>0)
      .sort((a,b)=>b.spend-a.spend);
    const ranked=eligible.slice(0,8);
    const noOrders=eligible.find(row=>row.purchases===0);
    if(noOrders&&!ranked.includes(noOrders))ranked[ranked.length-1]=noOrders;
    const max=ranked[0]?.spend||1;
    $("heat-map").innerHTML=ranked.length?ranked.map(row=>{
      const risk=row.purchases===0||row.cpa>threshold;
      return '<li><div class="head"><button type="button" data-open-adset="'+escapeHtml(row.id)+'">'+escapeHtml(row.name)+'</button>'
        +moneyTitle(row.spend,currency)+'</div>'+bar(row.spend/max*100,risk?"risk":"")
        +'<div class="small">'+n(row.purchases)+' đơn · CPA '+moneyTitle(row.cpa,currency)+'</div></li>';
    }).join(""):'<li>'+panel(reportProblem()||"Chưa có ad set đang chạy có chi tiêu.")+'</li>';
  }

  function renderFunnel() {
    const {settings}=current.store,currency=settings.currency;
    const rows=current.rows;
    if(!rows.length){
      empty("funnel-profit",reportProblem());
      return;
    }
    const metricsTotal=totals(rows);
    const stages=[["Hiển thị","impressions"],["Click","clicks"],["Tin nhắn","messageStarts"],["Mua","purchases"]];
    const funnel=stages.map(([label,key],i)=>{
      const value=metricsTotal[key];
      const converted=i?ratio(value,metricsTotal[stages[i-1][1]]):1;
      const loss=Number.isFinite(converted)&&converted<=1?" · Rơi "+percent((1-converted)*100):"";
      return '<div class="funnel-row"><strong>'+label+'</strong>'
        +bar(Math.sqrt(Math.sqrt(ratio(value,metricsTotal.impressions)||0))*100)+'<span><strong>'+n(value)
        +'</strong><br><small>'+percent(converted===null?null:converted*100)+loss+'</small></span></div>';
    }).join("");
    const campaignIds=current.campaigns.map(row=>row.id);
    const crm=current.crm;
    const byId=new Map((crm?.metrics||[]).map(row=>[row.id,row]));
    const crmComparable=campaignIds.length>0&&campaignIds.every(id=>Number.isFinite(byId.get(id)?.profit));
    const crmRevenue=crmComparable?campaignIds.reduce((amount,id)=>amount+byId.get(id).revenue,0):null;
    const crmGross=crmComparable?campaignIds.reduce((amount,id)=>amount+byId.get(id).profit+current.campaigns.find(row=>row.id===id).spend,0):null;
    const revenue=crmRevenue??(metricsTotal.purchaseValue||metricsTotal.purchases*settings.averageOrderValue);
    const gross=crmGross??revenue*settings.profitMarginPercent/100, spend=metricsTotal.spend;
    const profit=gross-spend;
    const levels=[0,revenue,gross,profit];
    const low=Math.min(...levels), high=Math.max(...levels,low+1), y=v=>24+(high-v)*130/(high-low);
    let svg='<line class="goal" x1="27" x2="413" y1="'+y(0)+'" y2="'+y(0)+'"/>';
    const names=["Doanh thu","Giá vốn","Chi tiêu",profit<0?"Lỗ":"Lãi"];
    const values=[revenue,gross-revenue,-spend,profit];
    names.forEach((name,i)=>{
      const a=i===3?0:levels[i],b=i===3?profit:levels[i+1],x=27+i*100;
      const color=i===3?(profit<0?"var(--risk)":"var(--good)"):i===0?"var(--chart)":"var(--accent)";
      svg+=hit("rect",'x="'+x+'" y="'+Math.min(y(a),y(b))+'" width="70" height="'+Math.max(2,Math.abs(y(a)-y(b)))+'" rx="4" fill="'+color+'"',name+" "+formatMoney(values[i],currency));
      svg+='<text x="'+(x+35)+'" y="175" text-anchor="middle">'+name+'</text><text x="'+(x+35)+'" y="194" text-anchor="middle">'+escapeHtml(money(values[i],currency))+'</text>';
      if(i<3)svg+='<line class="gridline" x1="'+(x+70)+'" x2="'+(x+100)+'" y1="'+y(b)+'" y2="'+y(b)+'"/>';
    });
    const comparison=current.campaigns.map(row=>{
      const entry=byId.get(row.id);
      const breakeven=Number.isFinite(entry?.profit)?ratio(entry.revenue,entry.profit+row.spend):ratio(100,settings.profitMarginPercent);
      return '<tr><th scope="row">'+escapeHtml(row.name)+'</th><td class="num">'+metricHtml("roas",row.roas,currency)
        +'</td><td class="num">'+metricHtml("roas",entry?.roas,currency)+'</td><td class="num">'+metricHtml("roas",breakeven,currency)+'</td></tr>';
    }).join("");
    $("funnel-profit").innerHTML='<div class="grid"><div><h3>Chuyển đổi từng bước</h3><div class="list" role="group" aria-label="Funnel">'+funnel+'</div></div><div><h3>Lợi nhuận ước tính</h3><p class="small">'
      +(crmComparable?"Nguồn CRM · Đủ độ phủ trong kỳ":metricsTotal.purchaseValue>0?"Nguồn Pixel · Giá vốn theo biên lợi nhuận cấu hình":"Doanh thu theo giá trị đơn cấu hình · Giá vốn ước tính")
      +'</p>'+chart("Waterfall doanh thu, giá vốn, chi tiêu và lợi nhuận",445,207,svg)+'</div></div>'
      +'<details><summary>So sánh ROAS theo campaign</summary><div class="table-scroll" tabindex="0" aria-label="So sánh ROAS"><table><thead><tr><th scope="col">Campaign</th><th scope="col" class="num">ROAS Pixel</th><th scope="col" class="num">ROAS CRM</th><th scope="col" class="num">Hòa vốn</th></tr></thead><tbody>'+comparison+'</tbody></table></div></details>';
  }
  const platformNames={facebook:"Facebook",instagram:"Instagram",messenger:"Messenger",audience_network:"Audience Network",unknown:"Chưa rõ"};
  const positionNames={feed:"Bảng tin",story:"Tin",reels:"Reels",facebook_reels:"Reels Facebook",instagram_reels:"Reels Instagram",
    marketplace:"Marketplace",right_hand_column:"Cột bên phải",instream_video:"Video trong luồng",search:"Kết quả tìm kiếm",
    messenger_inbox:"Hộp thư",explore:"Khám phá",profile_feed:"Bảng tin trang cá nhân",unknown:"Chưa rõ"};
  const platformName=key=>platformNames[key]||key.replaceAll("_"," ");
  const positionName=key=>positionNames[key]||key.replaceAll("_"," ");

  function renderPlacements() {
    const {settings}=current.store,currency=settings.currency;
    const original=current.report.placements||[];
    const platforms=["all",...new Set(original.map(row=>row.platform))];
    if(!platforms.includes(placementPlatform))placementPlatform="all";
    $("placement-tab-bar").innerHTML=platforms.length>1?platforms.map(key=>
      '<button type="button" class="segment" data-platform="'+escapeHtml(key)+'" aria-pressed="'+(key===placementPlatform)+'">'
      +escapeHtml(key==="all"?"Tất cả nền tảng":platformName(key))+'</button>').join(""):"";
    const columns=[["spend","Chi tiêu"],["impressions","Hiển thị"],["clicks","Click"],["ctr","CTR"],["cpm","CPM"],
      ["messageStarts","Tin nhắn"],["costPerMessageStart","Chi phí/tin"],["purchases","Đơn"],["cpa","CPA"],["roas","ROAS"]];
    $("placement-header").innerHTML='<th scope="col">Nền tảng</th><th scope="col">Vị trí</th>'
      +columns.map(([,label])=>'<th scope="col" class="num">'+label+'</th>').join("");
    const ranked=original.filter(row=>placementPlatform==="all"||row.platform===placementPlatform)
      .sort((a,b)=>b.spend-a.spend);
    if(!ranked.length){
      empty("placement-chart",reportProblem()||"Chưa có dữ liệu vị trí trong kỳ.");
      $("placement-table").innerHTML="";
      return;
    }
    const max=ranked[0].spend||1,threshold=targetFor("cpa",settings);
    const tone=row=>row.spend<=0?"inactive":row.purchases===0||row.cpa>threshold?"risk":"good";
    const top=ranked.slice(0,8);
    fit("placement-chart",width=>{
      const labelWidth=Math.floor(Math.min(208,width*.22)), barX=labelWidth+16, extent=width-barX-76;
      const body=top.map((row,i)=>{
        const y=7+i*25;
        const label=platformName(row.platform)+" · "+positionName(row.position);
        const tip=label+" · Chi tiêu "+formatMoney(row.spend,currency)+" · CPA "+formatMoney(row.cpa,currency);
        return '<foreignObject x="0" y="'+y+'" width="'+labelWidth+'" height="16"><div xmlns="http://www.w3.org/1999/xhtml" class="placement-label" title="'+escapeHtml(label)+'" data-tip="'+escapeHtml(tip)+'">'+escapeHtml(label)+'</div></foreignObject>'
          +hit("rect",'x="'+barX+'" y="'+y+'" width="'+Math.max(1,row.spend/max*extent)+'" height="16" rx="4" fill="var(--'+tone(row)+')"',tip)
          +'<text x="'+(width-4)+'" y="'+(y+12)+'" text-anchor="end">'+escapeHtml(money(row.spend,currency))+'</text>';
      }).join("");
      return '<p class="small">Toàn tài khoản · '+top.length+' vị trí theo chi tiêu · Ngưỡng CPA '+moneyTitle(threshold,currency)+'</p>'
        +chart("Vị trí theo chi tiêu và CPA",width,18+top.length*25,body,true);
    });
    $("placement-table").innerHTML=ranked.map(row=>'<tr><td>'+escapeHtml(platformName(row.platform))+'</td><th scope="row">'+escapeHtml(positionName(row.position))+'</th>'
      +columns.map(([key])=>{
        const value=key==="ctr"?percent(row[key]):key==="cpm"?moneyTitle(row[key],currency):metricHtml(key,row[key],currency);
        const content=key==="spend"?value+bar(row.spend/max*100,tone(row))
          :key==="cpa"?'<span class="pill '+tone(row)+'">'+value+'</span>':value;
        return '<td class="num">'+content+'</td>';
      }).join("")+'</tr>').join("");
  }

  function renderDemographics() {
    const rows=current.report.demographics||[], settings=current.store.settings;
    if(!rows.length){empty("demographic-chart",reportProblem()||"Chưa có dữ liệu tuổi và giới trong kỳ.");return;}
    const key=$("demo-metric").value||"costPerMessageStart", goal=targetFor(key,settings);
    const genders=[...new Set(rows.map(row=>row.gender))].sort();
    const genderLabel=gender=>({female:"Nữ",male:"Nam",unknown:"Chưa rõ"})[gender]||gender;
    const ages=[...new Set(rows.map(row=>row.age))].sort((a,b)=>a.localeCompare(b,"vi",{numeric:true}));
    $("demographic-chart").innerHTML='<p class="small">Toàn tài khoản · Màu theo '+labelOf(key)+' · Ngưỡng '+moneyTitle(goal,settings.currency)
      +'</p><div class="table-scroll" tabindex="0" aria-label="Heatmap tuổi và giới"><table class="heat"><thead><tr><th scope="col">Tuổi</th>'
      +genders.map(gender=>'<th scope="col">'+escapeHtml(genderLabel(gender))+'</th>').join("")+'</tr></thead><tbody>'
      +ages.map(age=>'<tr><th scope="row">'+escapeHtml(age==="unknown"?"Chưa rõ":age)+'</th>'+genders.map(gender=>{
        const values=rows.filter(row=>row.age===age&&row.gender===gender);
        if(!values.length)return '<td class="inactive">—</td>';
        const row=totals(values),amount=row[key];
        const tone=amount===null?"inactive":amount<=goal?"good":amount<=goal*1.3?"warn":"risk";
        return '<td class="'+tone+'">'+moneyTitle(amount,settings.currency)+'<small>'+n(row.messageStarts)+' tin</small></td>';
      }).join("")+'</tr>').join("")+'</tbody></table></div>';
  }

  function renderHours() {
    if(!current.history){
      empty("hour-chart",current.historyError?"Không đọc được lịch sử theo giờ từ thiết bị."
        :current.historyWaiting?"Đang đọc lịch sử theo giờ…":"Chưa có lịch sử theo giờ. Bật Lưu lịch sử trong Thiết lập để lưu snapshot.");
      return;
    }
    const {store, history, today, scoped, campaignIds}=current;
    const yesterday=offset(today,-1),currency=store.settings.currency;
    const hours=shared.accountClock(store.accountTimeZone).hour;
    const byDay=new Map([[yesterday,new Map()],[today,new Map()]]);
    for(const row of history.hourly){
      if(row.hour>hours||(scoped&&!campaignIds.has(row.campaignId)))continue;
      const day=byDay.get(row.date);
      if(!day)continue;
      if(!day.has(row.hour))day.set(row.hour,new Map());
      const samples=day.get(row.hour), previous=samples.get(row.id);
      if(!previous||row.at>=previous.at)samples.set(row.id,row);
    }
    const lastHour=Math.max(-1,...byDay.get(today).keys());
    const observed=Array.from({length:lastHour+1},(_,i)=>i);
    const series=[yesterday,today].map(date=>observed.map(hour=>{
      const bucket=byDay.get(date).get(hour);
      return bucket?sum([...bucket.values()],"spend"):null;
    }));
    if(current.historyError){empty("hour-chart","Không đọc được lịch sử theo giờ từ thiết bị.");return;}
    if(!series.some(values=>values.some(Number.isFinite))){
      empty("hour-chart","Chưa có snapshot theo giờ trong phạm vi này.");
      return;
    }
    fit("hour-chart",width=>{
      const left=62,right=width-26,top=22,height=166;
      const step=(right-left)/Math.max(1,lastHour);
      const x=i=>left+i*step,max=Math.max(1,...series.flat().filter(Number.isFinite))*1.1;
      const y=amount=>top+height*(1-amount/max);
      let body=grid(left,right,top,height,part=>money(part*max,currency));
      series.forEach((values,j)=>{
        body+='<path class="'+(j?"chart-line":"chart-secondary")+'" d="'+pathFor(values.map((value,i)=>Number.isFinite(value)?[x(i),y(value)]:null))+'"/>';
        body+=values.map((value,i)=>Number.isFinite(value)?'<circle cx="'+x(i)+'" cy="'+y(value)+'" r="2.8" fill="'+(j?"var(--chart)":"var(--accent-ink)")+'"/>':"").join("");
      });
      for(const i of observed){
        if(i%2===0||i===lastHour)body+='<text x="'+x(i)+'" y="'+(top+height+22)+'" text-anchor="middle">'+i+'h</text>';
        const start=Math.max(left-4,x(i)-step/2),end=Math.min(right+4,x(i)+step/2);
        body+=hit("rect",'class="svg-hit" x="'+start+'" y="'+top+'" width="'+(end-start)+'" height="'+height+'"',
          i+":00 · Hôm nay "+formatMoney(series[1][i],currency)+" · Hôm qua "+formatMoney(series[0][i],currency));
      }
      return '<div class="legend"><span><i></i>Hôm nay</span><span><i class="secondary"></i>Hôm qua (nét đứt)</span></div>'
        +chart("Snapshot chi tiêu lũy kế theo giờ hôm nay và hôm qua",width,225,body,true);
    });
  }
  function renderFatigue(flags, daily, period) {
    const target=$("creative-fatigue");
    const choices=Object.entries(flags).sort((a,b)=>b[1].drop-a[1].drop);
    if(!choices.length){
      target.innerHTML='<h3>Creative mệt</h3>'+panel("Chưa có cảnh báo creative mệt trong phạm vi này.");
      return;
    }
    const previous=$("fatigue-ad")?.value;
    const [id,flag]=choices.find(([key])=>key===previous)||choices[0];
    const options=choices.map(([key,row])=>'<option value="'+escapeHtml(key)+'" '+(key===id?"selected":"")+'>'+escapeHtml(row.name)+'</option>').join("");
    const overview='<h3>Creative mệt</h3><label class="small">Creative <select id="fatigue-ad">'+options+'</select></label>'
      +'<p class="small">'+escapeHtml(fatigueDetail(flag))+'</p>';
    const rows=daily?.[id]||[];
    if(!rows.length){
      target.innerHTML=overview+panel("Chưa có chuỗi tần suất và CTR theo ngày cho creative này.");
      return;
    }
    const days=datesBetween(period.since,period.until,14);
    const samples=days.map(date=>rows.find(row=>row.date===date));
    const left=44,right=397,top=25,height=136,x=i=>left+i*(right-left)/Math.max(1,days.length-1);
    const frequencyMax=Math.max(1,...rows.map(row=>row.frequency||0))*1.12;
    const ctrMax=Math.max(1,...rows.map(row=>row.linkCtr||0))*1.12;
    const y=(v,max)=>top+height*(1-v/max);
    let body=grid(left,right,top,height,v=>n(v*frequencyMax)+"×");
    body+=Array.from({length:5},(_,i)=>'<text x="'+(right+6)+'" y="'+(top+height*i/4+4)+'">'+percent(ctrMax*(1-i/4))+'</text>').join("");
    for(const [key,max,style,color] of [["frequency",frequencyMax,"chart-line","var(--chart)"],["linkCtr",ctrMax,"chart-secondary","var(--accent-ink)"]]){
      body+='<path class="'+style+'" d="'+pathFor(samples.map((row,i)=>Number.isFinite(row?.[key])?[x(i),y(row[key],max)]:null))+'"/>';
      body+=samples.map((row,i)=>Number.isFinite(row?.[key])?'<circle cx="'+x(i)+'" cy="'+y(row[key],max)+'" r="2.8" fill="'+color+'"/>':"").join("");
    }
    days.forEach((date,i)=>{
      const row=samples[i];
      if(i%Math.ceil(days.length/7)===0||i===days.length-1)body+='<text x="'+x(i)+'" y="183" text-anchor="middle">'+short(date)+'</text>';
      body+=hit("rect",'class="svg-hit" x="'+(x(i)-14)+'" y="'+top+'" width="28" height="'+height+'"',
        short(date)+(row?" · Tần suất "+n(row.frequency)+"× · CTR "+percent(row.linkCtr):" · Chưa có dữ liệu"));
    });
    target.innerHTML=overview+'<p class="small">Baseline '+escapeHtml(periodLabel(period.since,period.until))+' · Trái: Tần suất · Phải: CTR liên kết</p>'
      +'<div class="legend"><span><i></i>Tần suất</span><span><i class="secondary"></i>CTR liên kết</span></div>'
      +chart("Tần suất và CTR liên kết theo ngày của "+flag.name,448,197,body);
  }

  function renderCreative(rows, flags, daily, period, enabled, isCached) {
    const scoped=current?.scoped;
    creativePoints=scoped?rows.filter(row=>current.campaignIds.has(row.campaignId)):rows;
    creativeFlags=Object.fromEntries(Object.entries(flags).filter(([,flag])=>!scoped||current.campaignIds.has(flag.campaignId)));
    const points=creativePoints.filter(row=>Number.isFinite(row.hook)&&Number.isFinite(row.hold))
      .sort((a,b)=>Number(Boolean(creativeFlags[a.id]))-Number(Boolean(creativeFlags[b.id])));
    const label=enabled?isCached?"Chưa có Hook rate và Hold rate trong phạm vi này.":"Đang chờ cache creative cho kỳ hiển thị."
      :"Bật giám sát creative trong Thiết lập để xem phân tích.";
    $("creative-scatter").innerHTML='<h3>Hook rate × Hold rate</h3>'+panel(label);
    if(points.length){
      const left=48,right=428,top=26,bottom=214;
      const maxHook=Math.min(100,Math.ceil(Math.max(50,...points.map(row=>row.hook))/10)*10+5);
      const maxHold=Math.min(100,Math.ceil(Math.max(50,...points.map(row=>row.hold))/10)*10+5);
      const x=value=>left+Math.min(maxHook,value)*(right-left)/maxHook;
      const y=value=>bottom-Math.min(maxHold,value)*(bottom-top)/maxHold;
      let body='<text x="'+left+'" y="15">Hold rate ↑</text><text x="'+right+'" y="257" text-anchor="end">Hook rate →</text>';
      for(let tick=0;tick<=maxHook;tick+=10){
        body+='<line class="gridline" x1="'+x(tick)+'" x2="'+x(tick)+'" y1="'+top+'" y2="'+bottom+'"/>'
          +'<text x="'+x(tick)+'" y="234" text-anchor="middle">'+percent(tick)+'</text>';
      }
      for(let tick=0;tick<=maxHold;tick+=10){
        body+='<line class="gridline" x1="'+left+'" x2="'+right+'" y1="'+y(tick)+'" y2="'+y(tick)+'"/>'
          +'<text x="'+(left-7)+'" y="'+(y(tick)+4)+'" text-anchor="end">'+percent(tick)+'</text>';
      }
      body+='<line class="goal" x1="'+x(32)+'" x2="'+x(32)+'" y1="'+top+'" y2="'+bottom+'"/>'
        +'<line class="goal" x1="'+left+'" x2="'+right+'" y1="'+y(30)+'" y2="'+y(30)+'"/>';
      [["Sửa mở đầu",left+8,top+13],["Giữ và thử scale",x(32)+8,top+13],["Thử nội dung mới",left+8,bottom-8],["Sửa đoạn giữ chân",x(32)+8,bottom-8]].forEach(([name,px,py])=>{
        body+='<text x="'+px+'" y="'+py+'">'+name+'</text>';
      });
      for(const row of points){
        const px=x(row.hook),py=y(row.hold),flag=creativeFlags[row.id];
        const label=(row.name||row.id)+" · Hook "+percent(row.hook)+" · Hold "+percent(row.hold)+(flag?" · Creative mệt":"");
        const control='role="button" data-open-creative="'+escapeHtml(row.id)+'"';
        if(flag){
          const diamond=[[px,py-6],[px+6,py],[px,py+6],[px-6,py]].map(point=>point.join(",")).join(" ");
          body+=hit("polygon",'points="'+diamond+'" fill="var(--warn-bg)" stroke="var(--warn)" stroke-width="2"',label,control);
        } else body+=hit("circle",'cx="'+px+'" cy="'+py+'" r="4.5" fill="var(--chart)" opacity=".7"',label,control);
      }
      $("creative-scatter").innerHTML='<h3>Hook rate × Hold rate</h3><p class="small"><span class="scatter-key" aria-hidden="true"></span>Hình thoi viền đậm đánh dấu creative mệt</p>'
        +chart("Hook rate và Hold rate của creative",450,267,body);
    }
    creativeSeries=daily;
    creativePeriod=period;
    renderFatigue(creativeFlags,daily,period);
  }

  async function readHistory(model) {
    const scope=historyUiDb.scopeFor(model.store.settings.adAccountId);
    if(!scope||!showHistory(model.store))return;
    const from=offset(model.range.until,-29);
    const start=model.previous.since<from&&datesBetween(model.previous.since,from,60).length?model.previous.since:from;
    const status=model.store.historyStatus;
    const key=[scope,model.today,start,model.range.until,status?.generation,status?.measuredAt,model.store.lastSyncAt,model.scoped].join("/");
    if(historyCache?.key!==key){
      const entry={key};
      const reads=[
        model.scoped?historyUiDb.readRows(scope,"daily",start,model.range.until):Promise.resolve([]),
        historyUiDb.readRows(scope,"hourly",offset(model.today,-1),model.today)
      ];
      entry.promise=Promise.allSettled(reads).then(([daily,hourly])=>{
        const byCampaign=new Map();
        for(const row of daily.status==="fulfilled"?daily.value:[]){
          if(row.level!=="campaign")continue;
          if(!byCampaign.has(row.id))byCampaign.set(row.id,new Map());
          byCampaign.get(row.id).set(row.date,row);
        }
        entry.result={daily:byCampaign,hourly:hourly.status==="fulfilled"?hourly.value:[],hourlyError:hourly.status==="rejected"};
        return entry.result;
      });
      historyCache=entry;
    }
    const cache=historyCache;
    model.historyWaiting=!cache.result;
    const result=cache.result||await cache.promise;
    if(current!==model||historyCache!==cache)return;
    model.history=result;
    model.historyWaiting=false;
    model.historyError=result.hourlyError;
    renderKpis();
    renderDaily();
    renderHours();
  }

  function render(store,report,rows,campaigns,range,zone,issue) {
    const today=shared.accountClock(zone).date;
    const scoped=viewState.campaign!=="all"||viewState.tag!=="all";
    const previous=shared.buildPreviousTimeRange(range);
    const model={store,report,rows,campaigns,range,today,scoped,issue,previous,
      campaignIds:new Set(campaigns.map(row=>row.id).filter(Boolean)),
      trend:new Map((report.trend||[]).map(row=>[row.date,row]))};
    current=model;
    renderKpis();
    renderDaily();
    renderBubble();
    renderBurn();
    renderFunnel();
    renderPlacements();
    renderDemographics();
    renderHours();
    readHistory(model).catch(()=>{
      if(current!==model)return;
      model.historyWaiting=false;
      model.historyError=true;
      renderHours();
    });
  }

  function updateCrm(accountId,range,data) {
    if(current?.store.settings.adAccountId!==accountId
      || current.range.since!==range.since||current.range.until!==range.until)return;
    current.crm=data;
    renderFunnel();
  }

  function bind() {
    if(typeof ResizeObserver!=="undefined"){
      const observer=new ResizeObserver(entries=>entries.forEach(({target})=>paint(target)));
      for(const id of ["daily-performance-chart","bubble-plot","placement-chart","hour-chart"])observer.observe($(id));
    }
    for(const [id,render] of [["daily-metric",renderDaily],["daily-days",renderDaily],["bubble-metric",renderBubble],["demo-metric",renderDemographics]]){
      $(id).addEventListener("change",()=>{if(current)render();});
    }
    $("creative-fatigue").addEventListener("change",event=>{
      if(event.target.id!=="fatigue-ad")return;
      renderFatigue(creativeFlags,creativeSeries,creativePeriod);
      $("fatigue-ad")?.focus();
    });
    $("placement-tab-bar").addEventListener("click",event=>{
      const button=event.target.closest("[data-platform]");
      if(!button||!current)return;
      placementPlatform=button.dataset.platform;
      renderPlacements();
      [...$("placement-tab-bar").querySelectorAll("button")].find(node=>node.dataset.platform===placementPlatform)?.focus();
    });
    function tooltip(event,show){
      const node=event.target.closest?.("[data-tip]");
      if(!node)return;
      const box=node.closest(".chart-wrap")?.querySelector(".chart-tooltip");
      if(!box)return;
      if(!show&&(node===document.activeElement||(event.type==="focusout"&&node.matches(":hover"))))return;
      box.hidden=!show;
      if(show)box.textContent=node.dataset.tip;
    }
    for(const [type,show] of [["pointerover",true],["pointerout",false],["focusin",true],["focusout",false]]){
      document.addEventListener(type,event=>tooltip(event,show));
    }
    document.addEventListener("keydown",event=>{
      if(event.key==="Escape")document.querySelectorAll(".chart-tooltip").forEach(box=>box.hidden=true);
      if(!event.target.matches?.("svg [role=button]")||!["Enter"," "].includes(event.key))return;
      event.preventDefault();
      event.target.dispatchEvent(new MouseEvent("click",{bubbles:true}));
    });
    document.addEventListener("click",event=>{
      const target=event.target.closest?.("[data-campaign],[data-open-adset],[data-open-creative]");
      if(!target||!current)return;
      const {campaign,openAdset,openCreative}=target.dataset;
      if(campaign){
        const select=$("filter-campaign");
        select.value=campaign;
        select.dispatchEvent(new Event("change",{bubbles:true}));
        select.focus();
        return;
      }
      const row=openAdset?current.rows.find(row=>row.id===openAdset):creativePoints.find(row=>row.id===openCreative);
      if(!row)return;
      const currency=current.store.settings.currency;
      $("item-title").textContent=row.name||row.id;
      $("item-body").innerHTML='<p>Chi tiêu '+moneyTitle(row.spend,currency)+' · '+n(row.messageStarts)+' tin · '+n(row.purchases)+' đơn</p>'
        +'<p class="small">'+escapeHtml(row.reason||row.campaignName||"")+'</p>'
        +(openCreative&&creativeFlags[openCreative]?'<p>'+escapeHtml(fatigueDetail(creativeFlags[openCreative]))+'</p>':'');
      $("item-dialog").showModal();
    });
  }

  return {render,renderCreative,updateCrm,bind,moneyTitle,bar};
})();
