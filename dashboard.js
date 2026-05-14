const {
  formatMoney,
  formatDateTime,
  formatDate,
  getAdSetTone,
  truncate
} = window.AdsCommanderShared;

let latestStore = null;
let viewState = {
  reportWindow: "today",
  customStartDate: "",
  customEndDate: "",
  campaign: "all",
  tone: "all",
  search: ""
};

const METRICS = [
  { key: "spend", label: "Spend", type: "money" },
  { key: "purchases", label: "Purchase", type: "number" },
  { key: "cpa", label: "CPA", type: "money" },
  { key: "roas", label: "ROAS", type: "decimal" },
  { key: "ctr", label: "CTR", type: "percent" },
  { key: "cpc", label: "CPC", type: "money" },
  { key: "cpm", label: "CPM", type: "money" },
  { key: "clicks", label: "Clicks", type: "number" },
  { key: "impressions", label: "Impressions", type: "number" },
  { key: "purchaseValue", label: "Purchase Value", type: "money" }
];

document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  await refresh();
});

function bindEvents() {
  document.getElementById("sync-now").addEventListener("click", withErrors(async () => {
    await sendMessage({ type: "run-sync" });
    await refresh();
    toast("Đã làm mới dữ liệu.");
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

  document.querySelectorAll("[data-scroll]").forEach((button) => {
    button.addEventListener("click", () => {
      const target = document.getElementById(button.dataset.scroll);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  });

  document.getElementById("filter-campaign").addEventListener("change", () => {
    viewState.campaign = document.getElementById("filter-campaign").value;
    render(latestStore);
  });

  document.getElementById("filter-tone").addEventListener("change", () => {
    viewState.tone = document.getElementById("filter-tone").value;
    render(latestStore);
  });

  document.getElementById("filter-search").addEventListener("input", () => {
    viewState.search = document.getElementById("filter-search").value.trim().toLowerCase();
    render(latestStore);
  });

  document.getElementById("filter-report-window").addEventListener("change", toggleDateFields);

  document.getElementById("apply-date-filter").addEventListener("click", withErrors(async () => {
    const settings = Object.assign({}, latestStore.settings, {
      reportWindow: document.getElementById("filter-report-window").value,
      customStartDate: document.getElementById("filter-start-date").value,
      customEndDate: document.getElementById("filter-end-date").value
    });
    await sendMessage({ type: "save-settings", payload: settings });
    await sendMessage({ type: "run-sync" });
    await refresh();
    toast("Đã áp dụng bộ lọc ngày.");
  }));
}

async function refresh() {
  latestStore = await sendMessage({ type: "get-state" });
  viewState.reportWindow = latestStore.settings.reportWindow || "today";
  viewState.customStartDate = latestStore.settings.customStartDate || "";
  viewState.customEndDate = latestStore.settings.customEndDate || "";
  render(latestStore);
}

function render(store) {
  if (!store) {
    return;
  }

  const settings = store.settings || {};
  syncFilterControls(settings);
  const filteredSnapshots = applyFilters(store.snapshots || [], settings);
  const filteredCampaigns = applyCampaignFilter(store.campaigns || [], filteredSnapshots);

  document.getElementById("summary-spend").textContent = formatMoney(sum(filteredSnapshots, "spend"), settings.currency);
  document.getElementById("summary-purchases").textContent = sum(filteredSnapshots, "purchases").toLocaleString("vi-VN");
  document.getElementById("summary-cpa").textContent = formatMoney(averageCpa(filteredSnapshots), settings.currency);
  document.getElementById("summary-roas").textContent = computeRoas(filteredSnapshots).toFixed(2);
  document.getElementById("summary-risk").textContent = filteredSnapshots.filter((item) => getAdSetTone(item, settings) === "risk").length;
  document.getElementById("summary-range").textContent = describeRange(settings);
  document.getElementById("last-sync").textContent = formatDateTime(store.lastSyncAt);
  document.getElementById("mini-campaign-count").textContent = filteredCampaigns.length;
  document.getElementById("mini-adset-count").textContent = filteredSnapshots.length;
  document.getElementById("mini-best-roas").textContent = bestRoas(filteredSnapshots).toFixed(2);
  document.getElementById("mini-highest-spend").textContent = formatMoney(highestSpend(filteredSnapshots), settings.currency);

  renderMetricSelector(settings.selectedMetrics || []);
  renderTrend(store.trend || [], settings);
  renderHotStrip(filteredSnapshots, settings);
  renderCampaignFilterOptions(store.snapshots || []);
  renderCampaigns(filteredCampaigns, settings);
  renderTable(filteredSnapshots, settings);
  renderFeed("action-feed", store.actions || [], renderAction);
  renderFeed("log-feed", store.logs || [], renderLog);
}

function syncFilterControls(settings) {
  document.getElementById("filter-report-window").value = settings.reportWindow || "today";
  document.getElementById("filter-start-date").value = settings.customStartDate || "";
  document.getElementById("filter-end-date").value = settings.customEndDate || "";
  toggleDateFields();
}

function toggleDateFields() {
  const custom = document.getElementById("filter-report-window").value === "custom";
  document.querySelectorAll(".date-field").forEach((node) => {
    node.classList.toggle("hidden", !custom);
  });
}

function applyFilters(items, settings) {
  return items.filter((item) => {
    const tone = getAdSetTone(item, settings);
    const campaignMatch = viewState.campaign === "all" || item.campaignName === viewState.campaign;
    const toneMatch = viewState.tone === "all" || tone === viewState.tone;
    const search = viewState.search;
    const searchMatch = !search
      || item.name.toLowerCase().includes(search)
      || (item.campaignName || "").toLowerCase().includes(search);
    return campaignMatch && toneMatch && searchMatch;
  });
}

function applyCampaignFilter(campaigns, filteredSnapshots) {
  const allowed = new Set(filteredSnapshots.map((item) => item.campaignName));
  return campaigns.filter((campaign) => allowed.has(campaign.name));
}

function renderCampaignFilterOptions(items) {
  const select = document.getElementById("filter-campaign");
  const current = viewState.campaign || "all";
  const values = Array.from(new Set(items.map((item) => item.campaignName).filter(Boolean))).sort();
  select.innerHTML = [`<option value="all">Tất cả</option>`, ...values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`)].join("");
  select.value = values.includes(current) ? current : "all";
  viewState.campaign = select.value;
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
      const payload = Object.assign({}, latestStore.settings, { selectedMetrics: selected });
      await sendMessage({ type: "save-settings", payload });
      await refresh();
    }));
  });
}

function renderTrend(trend, settings) {
  const target = document.getElementById("trend-chart");
  if (!trend.length) {
    target.innerHTML = `<div class="feed-item"><div class="feed-copy"><strong>Chưa có dữ liệu theo ngày</strong><span>Thử đổi khoảng ngày hoặc chạy sync lại.</span></div></div>`;
    return;
  }

  const maxSpend = Math.max(...trend.map((item) => Number(item.spend || 0)), 1);
  const maxPurchase = Math.max(...trend.map((item) => Number(item.purchases || 0)), 1);
  const maxCpa = Math.max(...trend.map((item) => Number(item.cpa || 0)), 1);

  const legend = `
    <div class="trend-legend">
      <span><i class="legend-dot spend"></i> Chi tiêu</span>
      <span><i class="legend-dot purchase"></i> Purchases</span>
      <span><i class="legend-dot cpa"></i> CPA</span>
    </div>
  `;

  const days = trend.map((item) => `
    <article class="trend-day">
      <div class="trend-values">
        <strong>${formatMoney(item.spend, settings.currency)}</strong>
        <small>${item.purchases} purchases</small>
        <small>CPA ${formatMoney(item.cpa, settings.currency)}</small>
      </div>
      <div class="trend-bars">
        <div class="trend-bar spend" title="Chi tiêu: ${formatMoney(item.spend, settings.currency)}" style="height:${Math.max(10, Math.round((item.spend / maxSpend) * 100))}%"></div>
        <div class="trend-bar purchase" title="Purchases: ${item.purchases}" style="height:${Math.max(10, Math.round(((item.purchases || 0) / maxPurchase) * 100))}%"></div>
        <div class="trend-bar cpa" title="CPA: ${formatMoney(item.cpa, settings.currency)}" style="height:${Math.max(10, Math.round((item.cpa / maxCpa) * 100))}%"></div>
      </div>
      <span class="trend-date">${formatDate(item.date)}</span>
    </article>
  `).join("");

  target.innerHTML = `${legend}${days}`;
}

function renderHotStrip(items, settings) {
  const target = document.getElementById("heat-map");
  if (!items.length) {
    target.innerHTML = `<div class="feed-item"><div class="feed-copy"><strong>Chưa có dữ liệu</strong></div></div>`;
    return;
  }
  target.innerHTML = items
    .slice()
    .sort((a, b) => b.cpa - a.cpa)
    .slice(0, 6)
    .map((item) => {
      const tone = getAdSetTone(item, settings);
      return `
        <article class="hot-card ${tone}">
          <strong>${escapeHtml(truncate(item.name, 34))}</strong>
          <span>${escapeHtml(truncate(item.campaignName, 30))}</span>
          <small>Chi tiêu ${formatMoney(item.spend, settings.currency)}</small>
          <small>Purchases ${item.purchases} | CPA ${formatMoney(item.cpa, settings.currency)}</small>
        </article>
      `;
    })
    .join("");
}

function renderCampaigns(campaigns, settings) {
  const target = document.getElementById("campaign-table");
  const header = document.getElementById("campaign-header");
  const visibleMetrics = getVisibleMetrics(settings);
  header.innerHTML = ["<th>Campaign</th>", ...visibleMetrics.map((metric) => `<th>${metric.label}</th>`), "<th>Ad sets</th>"].join("");

  if (!campaigns.length) {
    target.innerHTML = `<tr><td colspan="${visibleMetrics.length + 2}">Chưa có dữ liệu campaign.</td></tr>`;
    return;
  }

  target.innerHTML = campaigns
    .slice(0, 8)
    .map((campaign) => `
      <tr>
        <td><div class="table-name"><strong>${escapeHtml(campaign.name)}</strong></div></td>
        ${visibleMetrics.map((metric) => `<td>${formatMetric(campaign[metric.key], metric, settings.currency)}</td>`).join("")}
        <td>${campaign.adSetCount}</td>
      </tr>
    `)
    .join("");
}

function renderTable(items, settings) {
  const target = document.getElementById("adset-table");
  const header = document.getElementById("adset-header");
  const visibleMetrics = getVisibleMetrics(settings);
  header.innerHTML = ["<th>Campaign / Ad set</th>", ...visibleMetrics.map((metric) => `<th>${metric.label}</th>`), "<th>Tone</th>"].join("");

  if (!items.length) {
    target.innerHTML = `<tr><td colspan="${visibleMetrics.length + 2}">Chưa có dữ liệu.</td></tr>`;
    return;
  }

  target.innerHTML = items.map((item) => {
    const tone = getAdSetTone(item, settings);
    const toneLabel = tone === "risk" ? "Rủi ro" : tone === "warn" ? "Cần chú ý" : "Ổn định";
    return `
      <tr>
        <td>
          <div class="table-name">
            <strong>${escapeHtml(item.name)}</strong>
            <span>${escapeHtml(item.campaignName)}</span>
          </div>
        </td>
        ${visibleMetrics.map((metric) => `<td>${formatMetric(item[metric.key], metric, settings.currency)}</td>`).join("")}
        <td><span class="tone-pill ${tone}">${toneLabel}</span></td>
      </tr>
    `;
  }).join("");
}

function renderFeed(targetId, items, renderer) {
  const target = document.getElementById(targetId);
  if (!items.length) {
    target.innerHTML = `<div class="feed-item"><div class="feed-copy"><strong>Chưa có dữ liệu</strong></div></div>`;
    return;
  }
  target.innerHTML = items.slice(0, 10).map(renderer).join("");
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
        <span>${escapeHtml(item.key)}</span>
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
  if (metric.type === "money") return formatMoney(value, currency);
  if (metric.type === "percent") return `${Number(value || 0).toFixed(2)}%`;
  if (metric.type === "decimal") return Number(value || 0).toFixed(2);
  return Number(value || 0).toLocaleString("vi-VN");
}

function averageCpa(items) {
  const purchases = sum(items, "purchases");
  const spend = sum(items, "spend");
  return purchases > 0 ? Math.round(spend / purchases) : spend;
}

function computeRoas(items) {
  const spend = sum(items, "spend");
  const value = sum(items, "purchaseValue");
  return spend > 0 ? value / spend : 0;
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
