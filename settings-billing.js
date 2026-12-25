(() => {
  const data = window.AdsBillingData;
  const el = name => document.getElementById("billing-" + name);
  const buttons = document.querySelectorAll("#billing button");
  const call = (type, fields) => sendMessage({ type: "billing-" + type, ...fields });
  const feedback = (text, error = false) => {
    el("feedback").textContent = text;
    el("feedback").classList.toggle("error", error);
  };
  const preview = rows => rows.map(r => "Meta " + r.date + "  →  Thu Chi " + r.sheetDate
    + "     " + r.amount.toLocaleString("vi-VN") + " đ").join("\n") || "Chưa có khoản thanh toán phù hợp.";

  async function refreshStatus(initial) {
    const { enabled, endpoint, last, busy } = await call("status");
    el("state").textContent = busy ? "Đang xử lý…" : enabled ? "Đã bật lịch" : "Đã tắt";
    el("state").classList.toggle("enabled", enabled);
    el("disable").hidden = el("run").hidden = !enabled;
    el("enable").hidden = enabled;
    el("url").disabled = enabled;
    if (initial || enabled) el("url").value = endpoint;
    if (initial || enabled) el("setup").open = !enabled;
    if (last) {
      el("last").hidden = false;
      el("last").classList.toggle("error", !last.ok);
      el("last").textContent = "Lần kiểm tra " + new Date(last.at).toLocaleString("vi-VN", { timeZone: data.timeZone })
        + "\n" + last.message;
    }
  }
  async function action(name) {
    if (name === "copy") {
      await navigator.clipboard.writeText(await call("template"));
      return "Đã sao chép mã riêng. Dán vào dự án Apps Script mới và giữ kín mã này.";
    }
    if (name === "enable" || name === "preview") {
      const granted = await chrome.permissions.request(name === "enable" ? data.permissions : data.metaPermission);
      if (!granted) throw Error("Chưa cấp quyền truy cập.");
      const rows = await call(name, { endpoint: el("url").value.trim() });
      return (name === "enable" ? "Đã kết nối. Lịch bắt đầu từ trưa tiếp theo." : "Xem thử · Chưa ghi vào file.")
        + "\n" + preview(rows);
    }
    await call(name);
    return name === "disable" ? "Đã tắt lịch tự động." : "";
  }
  for (const button of buttons) button.addEventListener("click", async () => {
    buttons.forEach(b => { b.disabled = true; });
    feedback("Đang xử lý…");
    try {
      feedback(await action(button.id.slice("billing-".length)));
      await refreshStatus(false);
    } catch (error) {
      feedback(error.message, true);
    } finally {
      buttons.forEach(b => { b.disabled = false; });
    }
  });
  document.getElementById("go-billing").onclick = () => {
    el("setup").open = true;
    document.getElementById("billing").scrollIntoView();
  };
  refreshStatus(true).catch(error => feedback(error.message, true));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes["billing.lastRun"]) refreshStatus(false).catch(error => feedback(error.message, true));
  });
})();
