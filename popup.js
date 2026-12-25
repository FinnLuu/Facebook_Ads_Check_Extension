const {
  formatMoney,
  formatDateTime,
  getAdSetTone,
  truncate,
  isRunning,
  OPERATION_MODES
} = window.AdsCommanderShared;

document.addEventListener("DOMContentLoaded", async () => {
  document.getElementById("emergency-stop").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await sendMessage({ type: "emergency-stop" });
      await refresh();
    } catch (error) {
      document.getElementById("sync-status").textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  document.getElementById("run-sync").addEventListener("click", async () => {
    await sendMessage({ type: "run-sync" });
    await refresh();
  });

  document.getElementById("open-dashboard").addEventListener("click", async () => {
    await sendMessage({ type: "open-dashboard" });
    window.close();
  });

  await refresh();
});

async function refresh() {
  const store = await sendMessage({ type: "get-state" });
  const settings = store.settings;
  const summary = store.summary;
  document.getElementById("operation-mode").textContent = settings.operationModeNeedsReview
    ? "Cảnh báo · Hãy chọn lại chế độ trong Thiết lập"
    : "Chế độ · " + (OPERATION_MODES[settings.operationMode] || OPERATION_MODES.alert);
  const hotList = (store.snapshots || []).filter((row) => isRunning(row) && row.cpa != null).sort((a, b) => b.cpa - a.cpa).slice(0, 3);

  document.getElementById("last-sync").textContent = formatDateTime(store.lastSyncAt, store.accountTimeZone);
  document.getElementById("sync-status").textContent = store.syncIssue?.kind === "token" ? "Token lỗi/hết hạn" : humanStatus(store.lastSyncStatus);
  document.getElementById("kpi-spend").textContent = formatMoney(summary.totalSpend, settings.currency);
  document.getElementById("kpi-purchases").textContent = summary.totalPurchases;
  document.getElementById("kpi-cpa").textContent = formatMoney(summary.averageCpa, settings.currency);
  document.getElementById("kpi-risk").textContent = summary.riskCount;

  const target = document.getElementById("hot-list");
  if (!hotList.length) {
    target.innerHTML = `<div class="hot-item"><span>Chưa có ad set đang chạy có CPA.</span></div>`;
    return;
  }

  target.innerHTML = hotList
    .map((item) => {
      const tone = getAdSetTone(item, settings);
      const label = tone === "risk" ? "Rủi ro" : tone === "warn" ? "Cần chú ý" : "Ổn";
      return `
        <article class="hot-item">
          <strong>${escapeHtml(truncate(item.name, 34))}</strong>
          <span>${formatMoney(item.cpa, settings.currency)} | ${item.purchases} purchase | spend ${formatMoney(item.spend, settings.currency)}</span>
          <small><span class="badge ${tone}">${label}</span></small>
        </article>
      `;
    })
    .join("");
}

function humanStatus(status) {
  if (status === "success") return "Ổn định";
  if (status === "partial") return "Có lỗi dữ liệu";
  if (status === "error") return "Lỗi sync";
  if (status === "running") return "Đang chạy";
  if (status === "needs_config") return "Thiếu cấu hình";
  return "Chờ";
}

async function sendMessage(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response.ok) {
    throw new Error(response.error || "Request failed");
  }
  return response.data;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
