// Only the Vietnamese Payment activity screen for this prepaid account is supported.
self.AdsBillingData = (() => {
  const account = "676807136629693";
  const url = "https://adsmanager.facebook.com/adsmanager/billing_hub/payment_activity?asset_id=" + account
    + "&business_id=380280574854255&payment_account_id=" + account + "&placement=BILLING_HUB";
  const metaPermission = { permissions: ["scripting"], origins: ["https://adsmanager.facebook.com/*"] };
  const permissions = { permissions: ["scripting"], origins: [...metaPermission.origins,
    "https://script.google.com/*", "https://script.googleusercontent.com/*"] };
  const timeZone = "Asia/Ho_Chi_Minh";
  const { accountClock, offsetDateString } = self.AdsCommanderShared;
  const clock = () => accountClock(timeZone);
  function nextNoon() {
    const { date, hour } = clock();
    return Date.parse(offsetDateString(date, hour >= 12 ? 1 : 0) + "T12:00:00+07:00");
  }

  function calendar(day, month, year) {
    const key = [year, month.padStart(2, "0"), day.padStart(2, "0")].join("-");
    if (!Number.isFinite(Date.parse(key)) || offsetDateString(key, 0) !== key) throw Error("Ngày Meta không hợp lệ.");
    return key;
  }

  function parse(text, today) {
    const page = text.normalize("NFC").replace(/[\u200b-\u200f\ufeff]/g, "").replace(/\s+/g, " ");
    const at = page.lastIndexOf("ID giao dịch Ngày Số tiền");
    const header = page.slice(0, at);
    if (at < 0 || !header.includes("Tài khoản quảng cáo") || !new RegExp("\\b" + account + "\\b").test(header)) {
      throw Error("Kiểm tra đăng nhập Meta, tài khoản quảng cáo và ngôn ngữ tiếng Việt.");
    }
    const dates = [...header.matchAll(/(\d{1,2}) Tháng (\d{1,2}),? (\d{4})/gi)].map(m => calendar(...m.slice(1)));
    if (dates.length < 2) throw Error("Không đọc được bộ lọc ngày Meta.");
    if (dates.at(-1) !== today || dates.at(-2) > offsetDateString(today, -6)) {
      throw Error("Meta đang hiển thị " + dates.slice(-2).join(" – ") + ". Cần đủ 7 ngày đến " + today + ".");
    }
    // Meta can expose the same payment badge twice in the text of one cell.
    const table = page.slice(at).replace(/Đã thanh toán(?:\s*Đã thanh toán)+/gi, "Đã thanh toán");
    const matches = [...table.matchAll(/\b(\d{10,})\s*[-–]\s*(\d{10,})\b/g)];
    if (!matches.length || /xem thêm|tải thêm|trang tiếp theo/i.test(table)) {
      throw Error("Không thấy đủ giao dịch Meta để tính tổng.");
    }
    const seen = new Map();
    const sums = new Map();
    let paid = 0;
    for (const [i, m] of matches.entries()) {
      const row = table.slice(m.index + m[0].length, matches[i + 1]?.index);
      if (!/Đã thanh toán/i.test(row)) continue;
      paid++;
      const parts = row.match(/^\s*(\d{1,2}) Tháng (\d{1,2}),? (\d{4})\s+(\d{1,3}(?:\.\d{3})*|\d+)\s*[đ₫]\s+Số dư trả trước\s+Đã thanh toán/i);
      if (!parts) throw Error("Có giao dịch đã thanh toán chưa xác minh được ngày, tiền hoặc phương thức.");
      const date = calendar(...parts.slice(1, 4));
      const amount = Number(parts[4].replaceAll(".", ""));
      const id = m[1] + "-" + m[2];
      if (!Number.isSafeInteger(amount) || amount <= 0 || date > today) throw Error("Số tiền hoặc ngày ngoài phạm vi.");
      if (seen.has(id)) {
        if (seen.get(id) !== date + "/" + amount) throw Error("Dữ liệu giao dịch Meta mâu thuẫn.");
        continue;
      }
      seen.set(id, date + "/" + amount);
      if (date >= offsetDateString(today, -6)) sums.set(date, (sums.get(date) || 0) + amount);
    }
    const expected = (table.match(/Đã thanh toán/gi) || []).length;
    if (paid !== expected) throw Error("Chỉ xác minh được " + paid + "/" + expected + " khoản đã thanh toán. Chưa ghi.");
    return [...sums.entries()].sort().map(([date, amount]) => ({ date, amount, sheetDate: offsetDateString(date, -1) }));
  }
  return { url, account, timeZone, permissions, metaPermission, clock, nextNoon, parse };
})();
