const METRICS = [
  { key: "spend", label: "Spend" },
  { key: "purchases", label: "Purchase" },
  { key: "cpa", label: "CPA" },
  { key: "roas", label: "ROAS" },
  { key: "ctr", label: "CTR" },
  { key: "cpc", label: "CPC" },
  { key: "cpm", label: "CPM" },
  { key: "clicks", label: "Clicks" },
  { key: "impressions", label: "Impressions" },
  { key: "purchaseValue", label: "Purchase Value" }
];

document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  await refresh();
});

function bindEvents() {
  document.getElementById("open-dashboard").addEventListener("click", withErrors(async () => {
    await sendMessage({ type: "open-dashboard" });
  }));

  document.getElementById("send-telegram-summary").addEventListener("click", withErrors(async () => {
    const result = await sendMessage({ type: "send-telegram-summary" });
    toast(result.sent ? "Đã gửi test Telegram." : "Chưa gửi được Telegram.");
  }));

  document.getElementById("settings-form").addEventListener("submit", withErrors(async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const selectedMetrics = Array.from(form.querySelectorAll('input[name="selectedMetrics"]:checked')).map((input) => input.value);
    await sendMessage({
      type: "save-settings",
      payload: {
        accessToken: form.accessToken.value.trim(),
        adAccountId: form.adAccountId.value.trim(),
        apiVersion: form.apiVersion.value.trim(),
        reportWindow: form.reportWindow.value,
        customStartDate: form.customStartDate.value,
        customEndDate: form.customEndDate.value,
        cpaThreshold: Number(form.cpaThreshold.value || 200000),
        spendThreshold: Number(form.spendThreshold.value || 100000),
        autoPause: form.autoPause.checked,
        notificationsEnabled: form.notificationsEnabled.checked,
        telegramBotToken: form.telegramBotToken.value.trim(),
        telegramChatId: form.telegramChatId.value.trim(),
        telegramAlertsEnabled: form.telegramAlertsEnabled.checked,
        telegramSummaryEnabled: form.telegramSummaryEnabled.checked,
        selectedMetrics
      }
    });
    toast("Đã lưu cấu hình.");
  }));
}

async function refresh() {
  const store = await sendMessage({ type: "get-state" });
  const settings = store.settings || {};
  const form = document.getElementById("settings-form");
  form.accessToken.value = settings.accessToken || "";
  form.adAccountId.value = settings.adAccountId || "";
  form.apiVersion.value = settings.apiVersion || "v19.0";
  form.reportWindow.value = settings.reportWindow || "today";
  form.customStartDate.value = settings.customStartDate || "";
  form.customEndDate.value = settings.customEndDate || "";
  form.cpaThreshold.value = settings.cpaThreshold || 200000;
  form.spendThreshold.value = settings.spendThreshold || 100000;
  form.autoPause.checked = Boolean(settings.autoPause);
  form.notificationsEnabled.checked = Boolean(settings.notificationsEnabled);
  form.telegramBotToken.value = settings.telegramBotToken || "";
  form.telegramChatId.value = settings.telegramChatId || "";
  form.telegramAlertsEnabled.checked = Boolean(settings.telegramAlertsEnabled);
  form.telegramSummaryEnabled.checked = Boolean(settings.telegramSummaryEnabled);
  document.getElementById("settings-metric-grid").innerHTML = METRICS.map((metric) => `
    <label class="metric-chip">
      <input type="checkbox" name="selectedMetrics" value="${metric.key}" ${(settings.selectedMetrics || []).includes(metric.key) ? "checked" : ""} />
      <span>${metric.label}</span>
    </label>
  `).join("");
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
