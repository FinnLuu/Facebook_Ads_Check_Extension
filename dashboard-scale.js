const SCALE_UNDO_MINUTES = 30;
const SCALE_DISPLAY_MAX_AGE = 20 * 60000;
const SCALE_INCREASE_INTERVAL = 24 * 3600000;

function bindScaleView() {
  const act = withErrors(async (event) => {
    const button = event.target.closest("button[data-scale-action]");
    if (!button) return;
    button.disabled = true;
    try {
      const outcome = await sendMessage({
        type: button.dataset.scaleAction, accountId: latestStore.settings.adAccountId,
        suggestionId: button.dataset.suggestionId, operationId: button.dataset.operationId
      });
      toast(outcome.result === "dryrun" ? "Đã ghi SẼ tăng ngân sách."
        : outcome.type === "scale_undo" ? "Đã xác minh hoàn tác ngân sách." : "Đã xác minh tăng ngân sách.");
    } finally {
      button.disabled = false;
      await refresh();
    }
  });
  document.getElementById("scale-panel").addEventListener("click", act);
  document.getElementById("operation-feed").addEventListener("click", act);
}

function scaleBudgetText(amount, currency, offset) {
  if (amount == null) return "—";
  if (!currency || !offset) return amount.toLocaleString("vi-VN") + " đơn vị Meta";
  return new Intl.NumberFormat("vi-VN", {
    style: "currency", currency, maximumFractionDigits: offset > 1 ? 2 : 0
  }).format(amount / offset);
}

function renderScaleSection(store) {
  const panel = document.getElementById("scale-panel");
  const { settings, scaleReport } = store;
  panel.hidden = !settings.scaleEnabled;
  if (!settings.scaleEnabled) return;
  const now = Date.now();
  const report = scaleReport?.accountId === settings.adAccountId && now - scaleReport.at < SCALE_DISPLAY_MAX_AGE
    && !["token", "permission"].includes(store.syncIssue?.kind)
    ? scaleReport : null;
  const range = document.getElementById("scale-range");
  range.textContent = report ? "Kỳ đánh giá " + report.range.since + " → " + report.range.until
    : "Kỳ đánh giá " + settings.scale.days + " ngày đã kết thúc gần nhất.";
  const status = document.getElementById("scale-status");
  const table = document.getElementById("scale-candidates");
  const available = report?.candidates || [];
  if (!report) status.textContent = "Đang chờ chu kỳ Scale tiếp theo.";
  else if (report.status === "waiting_monitoring") {
    status.textContent = "Đang chờ dữ liệu sức khỏe và creative đã xác minh. Hãy bật cả hai mục giám sát trong Thiết lập.";
  } else if (report.status === "waiting_crm") status.textContent = "Bật doanh thu CRM để dùng nguồn CRM cho gợi ý.";
  else if (report.status === "error") status.textContent = report.message;
  else if (!available.length) status.textContent = "Chưa có campaign hoặc ad set đủ điều kiện.";
  else status.textContent = settings.operationMode === "auto"
    ? "Ngân sách chỉ được ghi khi bạn bấm nút tăng."
    : "Trong chế độ này, nút tăng chỉ ghi nhật ký SẼ tăng.";
  const cell = (value) => "<td>" + escapeHtml(value) + "</td>";
  table.innerHTML = available.map((target) => {
    const { metrics, currency, currencyOffset } = target;
    const budgetLabel = target.budget.field === "daily_budget" ? "Ngày" : "Trọn đời";
    const name = (target.level === "adset" ? "Ad set ABO" : "Campaign CBO") + " · " + target.name;
    const budget = budgetLabel + " · " + scaleBudgetText(target.budget.amount, currency, currencyOffset) + " → "
      + scaleBudgetText(target.after, currency, currencyOffset);
    const recent = settings.operationMode === "auto" && (store.operationHistory || []).find((item) =>
      item.accountId === settings.adAccountId && item.objectId === target.id && item.objectLevel === target.level
      && item.type === "scale_increase" && ["pending", "unknown", "succeeded"].includes(item.result)
      && now - Date.parse(item.confirmedAt || item.at) < SCALE_INCREASE_INTERVAL);
    const action = recent ? (recent.result === "succeeded" ? "Chờ đủ 24 giờ" : "Chờ xác minh")
      : "Tăng " + target.percent + "%";
    return "<tr><th scope=\"row\">" + escapeHtml(name) + "</th>" + cell(metrics.orders + " · " + target.source)
      + '<td class="num scale-roas">'+escapeHtml(metrics.roas.toFixed(2)+" / "+metrics.target.toFixed(2))
      +dashboardCharts.bar(50*metrics.roas/metrics.target,metrics.roas>=metrics.target?"good":"risk")+'</td>'
      + cell(metrics.stableDays + " ngày")
      + cell(metrics.frequency.toFixed(2)) + cell(budget)
      + '<td><button class="action-button" type="button" data-scale-action="increase-scale" data-suggestion-id="'
      + escapeHtml(target.suggestionId) + '"' + (recent ? " disabled" : "") + ">" + escapeHtml(action) + "</button></td></tr>";
  }).join("");
}

function scaleUndoUntil(record, store, now) {
  const deadline = Date.parse(record.confirmedAt) + SCALE_UNDO_MINUTES * 60000;
  if (record.type !== "scale_increase" || record.result !== "succeeded" || !(now < deadline)) return null;
  const attempted = (store.operationHistory || []).some((entry) => entry.type === "scale_undo"
    && entry.sourceOperationId === record.id && ["pending", "unknown", "succeeded"].includes(entry.result));
  return attempted ? null : deadline;
}

function scaleUndoButton(record, mode) {
  return '<button type="button" class="action-button muted" data-scale-action="undo-scale" data-operation-id="'
    + escapeHtml(record.id) + '"' + (mode === "auto" ? "" : ' disabled title="Chỉ khả dụng ở chế độ Tự động"')
    + ">Hoàn tác ngân sách</button>";
}
