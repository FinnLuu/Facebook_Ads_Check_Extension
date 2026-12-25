const crmPanel = {
  request: 0, draft: 0, accountId: null, context: null, preview: null, data: null, busy: false
};

const crmElement = (id) => document.getElementById("crm-" + id);

function crmStatus(text) {
  crmElement("status").textContent = text;
  const drawerStatus = crmElement("drawer-status");
  if (drawerStatus) drawerStatus.textContent = text;
}

function clearCrmPreview() {
  crmPanel.draft += 1;
  crmPanel.preview = null;
  crmElement("preview").replaceChildren();
  crmElement("confirmation").hidden = true;
}

function renderCrmPreview(result) {
  clearCrmPreview();
  const panel = crmElement("preview");
  const notes = [
    ...(result.errors || []).map(({ line, reason }) => (line ? "Dòng " + line + ": " : "") + reason),
    ...(result.warnings || []).map(({ line, reason }) => "Dòng " + line + ": " + reason),
    ...(result.overwrites || []).map(({ line, campaignId, date, before, after }) => {
      const describe = (entry) => entry.orders + " đơn / " + entry.revenue + " doanh thu / "
        + (entry.cogs ?? "—") + " chi phí hàng bán";
      return "Dòng " + line + " · " + campaignId + " · " + date + ": " + describe(before) + " → " + describe(after);
    })
  ];
  const title = document.createElement("p");
  title.textContent = result.id ? result.count + " dòng sẵn sàng. Kiểm tra rồi xác nhận lưu." : "Có lỗi. Chưa lưu dòng CRM nào.";
  panel.append(title);
  if (notes.length) {
    const list = document.createElement("ul");
    for (const note of notes) {
      const item = document.createElement("li");
      item.textContent = note;
      list.append(item);
    }
    panel.append(list);
  }
  crmPanel.preview = result.id || null;
  crmElement("confirmation").hidden = !result.id;
}

function crmAction(task) {
  return async (event) => {
    event.preventDefault();
    if (crmPanel.busy || !crmPanel.accountId) return;
    crmPanel.busy = true;
    const accountId = crmPanel.accountId;
    crmStatus("");
    try {
      await task((type, payload = {}) => sendMessage({ type, accountId, ...payload }), accountId, event);
    } catch (error) {
      if (accountId === crmPanel.accountId) crmStatus(error.message);
    } finally {
      crmPanel.busy = false;
    }
  };
}

function bindCrmView() {
  const form = crmElement("form");
  form.addEventListener("input", clearCrmPreview);
  crmElement("file").addEventListener("change", clearCrmPreview);
  crmElement("cancel").addEventListener("click", clearCrmPreview);
  form.addEventListener("submit", crmAction(async (send, accountId) => {
    clearCrmPreview();
    const draft = crmPanel.draft;
    const row = Object.fromEntries(new FormData(form));
    const result = await send("crm-edit", { row });
    if (accountId === crmPanel.accountId && draft === crmPanel.draft) renderCrmPreview(result);
  }));
  crmElement("import").addEventListener("click", crmAction(async (send, accountId) => {
    clearCrmPreview();
    const draft = crmPanel.draft;
    const file = crmElement("file").files[0];
    if (!file) throw new Error("Hãy chọn tệp CSV.");
    if (file.size > AdsCommanderCrmCsv.MAX_BYTES) throw new Error("CSV vượt giới hạn 1 MiB.");
    const result = await send("crm-import", { csv: await file.text() });
    if (accountId === crmPanel.accountId && draft === crmPanel.draft) renderCrmPreview(result);
  }));
  crmElement("confirm").addEventListener("click", crmAction(async (send, accountId) => {
    const id = crmPanel.preview;
    if (!id) return;
    clearCrmPreview();
    const { count } = await send("crm-confirm", { id });
    if (accountId !== crmPanel.accountId) return;
    crmStatus("Đã lưu " + count + " dòng CRM.");
    await loadCrmView();
  }));
  crmElement("export").addEventListener("click", crmAction(async (send, accountId) => {
    const { csv } = await send("crm-export");
    if (accountId !== crmPanel.accountId) return;
    const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "ads-commander-crm.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }));
  crmElement("campaign").addEventListener("change", renderCrmDays);
  crmElement("days").addEventListener("click", crmAction(async (send, accountId, event) => {
    const button = event.target.closest("button[data-date]");
    if (!button) return;
    const campaignId = crmElement("campaign").value;
    const row = crmPanel.data?.rows.find((item) => item.campaignId === campaignId && item.date === button.dataset.date);
    if (!row) return;
    clearCrmPreview();
    if (button.dataset.action === "edit") {
      const values = { date: row.date, campaign_id: row.campaignId, campaign_name: "",
        orders: row.orders, revenue: row.revenue, cogs: row.cogs ?? "" };
      for (const [key, value] of Object.entries(values)) form.elements[key].value = value;
      form.elements.orders.focus();
    } else if (window.confirm("Xóa dòng CRM ngày " + row.date + " của campaign " + row.campaignId + "?")) {
      await send("crm-delete", { campaignId, date: row.date, revision: row.revision });
      if (accountId !== crmPanel.accountId) return;
      crmStatus("Đã xóa dòng CRM.");
      await loadCrmView();
    }
  }));
}

function renderCrmSection(settings, report, timeZone, alerts, onView) {
  const enabled = settings.crmEnabled && settings.adAccountId;
  crmElement("panel").hidden = !enabled;
  const accountId = enabled ? settings.adAccountId : null;
  if (accountId !== crmPanel.accountId) {
    const drawer = crmElement("drawer");
    if (drawer?.open) drawer.close();
    clearCrmPreview();
    crmElement("form").reset();
    crmElement("file").value = "";
    crmStatus("");
    crmPanel.data = null;
    for (const id of ["summary", "alerts", "days", "campaign", "import-log"]) crmElement(id).replaceChildren();
  }
  crmPanel.accountId = accountId;
  if (!enabled) {
    crmPanel.request += 1;
    return;
  }
  const range = report.reportContext?.range
    || buildTimeRange(viewState.reportWindow, viewState.customStartDate, viewState.customEndDate, timeZone);
  const campaigns = (report.campaigns || []).filter((campaign) => campaign.id);
  crmPanel.context = { range, campaigns, currency: settings.currency, onView };
  crmElement("alerts").innerHTML = (alerts || []).map((alert) =>
    "<li>" + escapeHtml(alert.campaignName + " · " + alert.source + " · " + alert.range.since + " → "
      + alert.range.until + " · " + alert.reason) + "</li>").join("");
  loadCrmView().catch((error) => {
    if (accountId === crmPanel.accountId) crmStatus(error.message);
  });
}

async function loadCrmView() {
  const request = ++crmPanel.request;
  const { range, campaigns, currency, onView } = crmPanel.context;
  const accountId = crmPanel.accountId;
  const data = await sendMessage({
    type: "get-crm", accountId, range,
    campaigns: campaigns.map(({ id, spend, messageStarts }) => ({ id, spend, messageStarts }))
  });
  if (request !== crmPanel.request) return;
  crmPanel.data = data;
  onView?.(accountId,range,data);
  const lookup = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const money = (value) => formatMoney(value, currency);
  const ratio = (value, suffix = "") => value == null ? "—" : value.toFixed(2) + suffix;
  const cell = (value) => "<td>" + escapeHtml(value ?? "—") + "</td>";
  const campaignName = (id) => lookup.get(id)?.name || "Campaign " + id;
  crmElement("range").textContent = data.dates.length
    ? range.since + " → " + range.until + " · " + data.totalRows + " dòng đã lưu"
    : "Chọn kỳ từ 1 đến 366 ngày để xem CRM. CSV xuất toàn bộ tài khoản.";
  crmElement("summary").innerHTML = data.metrics.map((entry) => {
    const pixel = lookup.get(entry.id);
    const label = "<th rowspan=\"2\">" + escapeHtml(campaignName(entry.id)) + "</th>";
    const coverage = entry.importedDays + "/" + entry.dayCount + " ngày"
      + (entry.importedDays === 0 ? " · chưa nhập" : entry.importedDays < entry.dayCount ? " · thiếu ngày" : "");
    return "<tr>" + label + cell("Pixel") + cell("—") + cell(pixel?.purchases)
      + cell(money(pixel?.purchaseValue)) + cell(ratio(pixel?.roas)) + cell(money(pixel?.cpa)) + cell("—") + cell("—") + "</tr>"
      + "<tr>" + cell("CRM (nhập tay)") + cell(coverage) + cell(entry.orders) + cell(money(entry.revenue))
      + cell(ratio(entry.roas)) + cell(money(entry.cpa)) + cell(ratio(entry.messageRate, "%")) + cell(money(entry.profit)) + "</tr>";
  }).join("");
  const select = crmElement("campaign");
  const previous = select.value;
  select.innerHTML = data.metrics.map(({ id }) => "<option value=\"" + id + "\">"
    + escapeHtml(campaignName(id) + " · " + id) + "</option>").join("");
  if (data.metrics.some((item) => item.id === previous)) select.value = previous;
  crmElement("import-log").innerHTML = data.imports.map((entry) => "<li>" + escapeHtml(
    formatDateTime(entry.at) + " · " + entry.source + " · " + entry.count + " dòng · " + entry.result) + "</li>").join("");
  renderCrmDays();
}

function renderCrmDays() {
  const data = crmPanel.data;
  const id = crmElement("campaign").value;
  if (!data || !id) {
    crmElement("days").replaceChildren();
    return;
  }
  const byDate = new Map(data.rows.filter((row) => row.campaignId === id).map((row) => [row.date, row]));
  const money = (value) => escapeHtml(formatMoney(value, crmPanel.context.currency));
  crmElement("days").innerHTML = data.dates.map((date) => {
    const row = byDate.get(date);
    return "<tr><th scope=\"row\">" + date + "</th>" + (row
      ? "<td>" + row.orders + "</td><td>" + money(row.revenue) + "</td><td>" + money(row.cogs)
        + "</td><td>" + (row.details ? "Sửa trong Đơn hàng" :
          "<button type=\"button\" class=\"action-button\" data-action=\"edit\" data-date=\"" + date + "\">Sửa</button> "
          + "<button type=\"button\" class=\"action-button\" data-action=\"delete\" data-date=\"" + date + "\">Xóa</button>") + "</td>"
      : "<td>— · chưa nhập</td><td>—</td><td>—</td><td>—</td>") + "</tr>";
  }).join("");
}
