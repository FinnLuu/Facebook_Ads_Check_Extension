// The endpoint and signing key never enter the dashboard store or JSON export.
self.AdsBilling = (() => {
  const data = self.AdsBillingData;
  const alarm = "adsCommanderBillingNoon";
  const configKey = "billing.connection";
  const resultKey = "billing.lastRun";
  const signingKey = "billing.signingKey";
  const read = async key => (await chrome.storage.local.get([key]))[key];
  const set = (key, value) => chrome.storage.local.set({ [key]: value });
  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  let busy = false;

  async function sign(secret, message) {
    const bytes = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(message))));
  }

  async function request(endpoint, rows = []) {
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/.test(endpoint)) {
      throw Error("Cần URL ứng dụng web Google Apps Script kết thúc bằng /exec.");
    }
    const secret = await read(signingKey);
    if (!secret) throw Error("Hãy sao chép mã Apps Script từ máy này trước khi kết nối.");
    const payload = JSON.stringify({ at: Date.now(), nonce: crypto.randomUUID(), rows });
    const mac = await sign(secret, payload);
    let result;
    try {
      const response = await fetch(endpoint, {
        method: "POST", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(24000),
        headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ payload, mac })
      });
      if (!response.ok) throw Error();
      result = await response.json();
    } catch {
      throw Error("Chưa nhận được xác nhận từ Apps Script. Kiểm tra URL, quyền triển khai và cột C trước khi thử lại.");
    }
    if (result?.proof !== await sign(secret, "reply:" + mac)) throw Error("Không xác thực được Apps Script. Kiểm tra mã đã triển khai.");
    if (!result.ok) throw Error("Kiểm tra quyền sửa file, tab Thu Chi, ngày cột A và tiêu đề Chi phí Ads ở C3.");
    return result;
  }

  // Executed in Chrome's isolated world in a newly created, inactive billing tab.
  function inspectPage(account) {
    const params = new URLSearchParams(location.search);
    if (location.origin !== "https://adsmanager.facebook.com" || location.pathname.replace(/\/$/, "") !== "/adsmanager/billing_hub/payment_activity"
      || params.get("asset_id") !== account || params.get("payment_account_id") !== account) return { issue: "Meta đã đổi trang hoặc tài khoản." };
    if (!document.body) return { issue: "Trang chưa hiển thị." };
    const table = Array.from(document.querySelectorAll('table, [role="table"], [role="grid"]'))
      .find(el => el.innerText?.includes("ID giao dịch"));
    if (table && Array.from(table.querySelectorAll('[aria-busy="true"], [role="progressbar"]'))
      .some(el => el.getClientRects().length)) return { issue: "Bảng Meta đang tải." };
    const text = document.body.innerText;
    if (!/Trạng thái\s+thanh toán/i.test(text)) return { issue: "Chưa thấy cột Trạng thái thanh toán." };
    const clipped = Array.from((table?.parentElement || document).querySelectorAll("button,[role=button]")).some(el =>
      el.getClientRects().length && !el.disabled && el.getAttribute("aria-disabled") !== "true"
      && /^(trang tiếp theo|tiếp theo|xem thêm|tải thêm)$/i.test(el.getAttribute("aria-label") || el.innerText?.trim()));
    if (clipped) return { issue: "Bảng còn trang tiếp theo." };
    // Keep cell boundaries even when Meta renders adjacent values as inline spans.
    const records = Array.from((table || document).querySelectorAll('tr, [role="row"]'))
      .filter(row => row.getClientRects().length)
      .map(row => Array.from(row.querySelectorAll('td, [role="cell"], [role="gridcell"]'))
        .map(cell => cell.innerText.trim()).join(" "))
      .filter(Boolean);
    const at = text.lastIndexOf("ID giao dịch");
    if (at < 0) return { issue: "Chưa thấy ID giao dịch." };
    if (records.length && records.some(row => /Đã thanh toán|Đã nạp tiền/i.test(row))) {
      return text.slice(0, at) + "ID giao dịch Ngày Số tiền\n" + records.join("\n");
    }
    return text;
  }

  async function collect() {
    if (!await chrome.permissions.contains(data.metaPermission)) throw Error("Cần cấp quyền đọc trang thanh toán Meta.");
    const account = (await getStore()).settings.adAccountId;
    if (account && account !== data.account) throw Error("ID tài khoản trong Thiết lập khác tài khoản Thu Chi.");
    const today = data.clock().date;
    // Use a time inside the day so Meta's URL date conversion cannot round to the day before.
    const day = Date.parse(today + "T12:00:00Z") / 1000;
    const url = data.url + "&date=" + (day - 6 * 86400) + "_" + (day + 86400);
    const tab = await chrome.tabs.create({ url, active: false });
    let previous;
    let issue = "Trang chưa tải xong.";
    try {
      for (let i = 0; i < 30; i++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        const current = await chrome.tabs.get(tab.id);
        if (current.active) throw Error("Đã dừng vì tab kiểm tra được mở. Hãy thử lại và để tab chạy nền.");
        if (!current.url?.startsWith("https://adsmanager.facebook.com/")) {
          issue = "Kiểm tra phiên đăng nhập và quyền đọc trang Meta.";
          continue;
        }
        const [page] = await chrome.scripting.executeScript({
          target: { tabId: tab.id }, func: inspectPage, args: [data.account]
        }).catch(() => []);
        const text = page?.result;
        if (typeof text !== "string") {
          issue = text?.issue || "Chrome không chạy được trình đọc trên trang Meta.";
          previous = null;
          continue;
        }
        const table = text.slice(text.lastIndexOf("ID giao dịch"));
        issue = "Chưa thấy hàng giao dịch đã tải ổn định.";
        if (table === previous && /Đã thanh toán|Đã nạp tiền/i.test(table)) return data.parse(text, today);
        previous = table;
      }
      throw Error("Chưa đọc đủ giao dịch. " + issue);
    } finally {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (current && !current.active && current.url?.startsWith(data.url.split("?")[0])) {
        await chrome.tabs.remove(tab.id).catch(() => {});
      }
    }
  }

  async function run(config) {
    const date = data.clock().date;
    let message;
    let ok = false;
    try {
      if (!await chrome.permissions.contains(data.permissions)) throw Error("Cấp lại quyền bằng nút Kết nối.");
      const rows = (await collect()).filter(row => row.sheetDate >= "2026-12-25");
      if (!rows.length) {
        message = "Chưa có giao dịch mới đủ điều kiện. Không ghi số 0.";
      } else {
        const result = await request(config.endpoint, rows);
        message = result.messages.join("\n");
        if (!rows.some(r => r.date === date)) message += "\nChưa có giao dịch của hôm nay.";
      }
      ok = true;
    } catch (error) {
      message = error.message || "Chưa xác nhận được kết quả ghi.";
    }
    const result = { date, at: Date.now(), ok, message };
    await set(resultKey, result);
    return result;
  }

  async function initialize() {
    const config = await read(configKey);
    if (!config?.enabled) return;
    const next = data.nextNoon();
    const existing = await chrome.alarms.get(alarm);
    if (!existing || Math.abs(existing.scheduledTime - next) > 1000) await chrome.alarms.create(alarm, { when: next });
    const now = data.clock();
    if (now.hour < 12 || (await read(resultKey))?.date === now.date || busy) return;
    busy = true;
    try { await run(config); } finally { busy = false; }
  }

  async function handle(message) {
    if (message.type === "billing-status") {
      const config = await read(configKey);
      return { enabled: !!config?.enabled, endpoint: config?.endpoint || "", last: await read(resultKey), busy };
    }
    if (busy) throw Error("Đang kiểm tra chi phí. Vui lòng đợi.");
    busy = true;
    try {
      switch (message.type) {
        case "billing-template": {
          let secret = await read(signingKey);
          if (!secret) {
            secret = hex(crypto.getRandomValues(new Uint8Array(32)));
            await set(signingKey, secret);
          }
          const source = await (await fetch(chrome.runtime.getURL("google-apps-script/ThuChi.gs"))).text();
          return source.replace("__PRIVATE_KEY__", secret);
        }
        case "billing-preview":
          return await collect();
        case "billing-enable": {
          if (!await chrome.permissions.contains(data.permissions)) throw Error("Chưa cấp quyền đồng bộ.");
          const endpoint = message.endpoint.trim();
          await request(endpoint);
          const rows = await collect();
          if (!rows.length) throw Error("Chưa xác minh được khoản thanh toán Meta. Chưa bật lịch.");
          await chrome.alarms.create(alarm, { when: data.nextNoon() });
          await set(configKey, { enabled: true, endpoint });
          return rows;
        }
        case "billing-disable":
          await set(configKey, { ...await read(configKey), enabled: false });
          await chrome.alarms.clear(alarm);
          return;
        case "billing-run": {
          const config = await read(configKey);
          if (!config?.enabled) throw Error("Cần kết nối trước khi ghi.");
          return await run(config);
        }
        default: throw Error("Yêu cầu không hợp lệ.");
      }
    } finally { busy = false; }
  }
  return { alarm, handle, initialize };
})();
