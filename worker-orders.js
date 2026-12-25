// Customer names stay in the local browser profile. Only numeric totals enter CRM reports.
const ORDER_STATUSES = ["Đã đặt hàng", "Đã thanh toán"];
const orderQueueKey = account => "orders.inbox." + account;
let orderWork = Promise.resolve();


function orderSerial(task) {
  const next = orderWork.then(task);
  orderWork = next.catch(() => {});
  return next;
}

function orderString(value, settings, max = 100) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)
    || crmContainsSecret(value, settings)) throw Error("Tên không hợp lệ hoặc chứa thông tin xác thực.");
  return value.trim();
}

async function inboxList(account) {
  const key = orderQueueKey(account);
  return ((await chrome.storage.local.get([key]))[key] || []);
}

async function identifyOrderAd(settings, lead) {
  if (!lead.adId && !lead.excerpt) return {};
  if (lead.adId) {
    const ad = await graphRequest(settings, graphUrl(settings, validId(lead.adId), {
      fields:"id,account_id,campaign_id,name"
    }), "order_ad_source");
    if (ad.id !== lead.adId || ad.account_id !== settings.adAccountId || !ad.campaign_id)
      return {match:"Không xác minh được ID quảng cáo"};
    return {campaignId:validId(ad.campaign_id),adId:ad.id,
      adName:redactText(ad.name || ad.id,settings).slice(0,200),match:"Khớp ID quảng cáo"};
  }
  return {};
}

async function handleOrders(message) {
  const { settings } = await getStore();
  const account = settings.adAccountId;
  if (!account || account !== message.accountId) throw Error("Tài khoản đã đổi. Hãy tải lại trang.");
  if (message.type === "order-dismiss") return orderSerial(async () => {
    const list = await inboxList(account);
    await chrome.storage.local.set({ [orderQueueKey(account)]: list.map(x => x.key === message.key
      ? { key: x.key, at: x.at, status: x.status, dismissed: true } : x) });
    return true;
  });
  const { range } = message;
  const dates = crmDates(range);
  if (!dates.length) throw Error("Hãy chọn kỳ từ 1 đến 366 ngày.");
  if (message.type === "order-view") {
    const all = await crmDb.list(account);
    const used = new Set(all.flatMap(row => (row.details || []).map(x => x.leadKey).filter(Boolean)));
    const leads = (await inboxList(account)).filter(x => !x.dismissed && !used.has(x.key));
    const oldNames = new Set(leads.filter(x=>!x.api).map(x=>x.name));
    for(const r of all)for(const d of r.details||[])if(d.leadKey)oldNames.add(d.name);
    for(const lead of leads)if(lead.api && oldNames.has(lead.name))lead.possibleDuplicate=true;
    return { rows: all.filter(r => r.date >= range.since && r.date <= range.until), leads };
  }
  const campaignId = validId(message.campaignId);
  if (message.type === "order-ads") {
    const ads = await insights(settings, range, "order_ad_insights", {
      level: "ad", fields: "campaign_id,ad_id,ad_name,spend,actions",
      filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: [campaignId] }])
    });
    return ads.filter(ad => ad.campaign_id === campaignId && /^\d+$/.test(ad.ad_id)).map(ad => ({
      id: ad.ad_id, name: redactText(ad.ad_name || ad.ad_id, settings).slice(0, 200),
      spend: Number(ad.spend || 0), purchases: extractPurchaseCount(ad.actions)
    }));
  }
  return orderSerial(async () => {
    if (!Array.isArray(message.changes) || !message.changes.length || message.changes.length > dates.length) throw Error("Chưa có thay đổi.");
    const rows = await crmDb.list(account);
    const touched = new Set(message.changes.map(item => item.date));
    if (touched.size !== message.changes.length) throw Error("Trùng ngày.");
    const used = new Set(rows.filter(r => r.campaignId !== campaignId || !touched.has(r.date))
      .flatMap(row => (row.details || []).map(x => x.leadKey).filter(Boolean)));
    const audit = crmAudit("Đơn theo khách", message.changes.length, "Đã lưu");
    const changes = message.changes.map(change => {
      const { date, expected } = change;
      if (!dates.includes(date) || !Array.isArray(change.details) || change.details.length > 1000) throw Error("Ngày hoặc số đơn không hợp lệ.");
      const old = rows.find(r => r.campaignId === campaignId && r.date === date);
      if (old && !old.details) throw Error("Ngày " + date + " đã nhập tổng CRM. Không thể cộng thêm đơn chi tiết.");
      if ((old?.revision ?? null) !== expected) throw Error("Dữ liệu đã đổi. Đóng và mở lại danh sách đơn.");
      if (!change.details.length) return { row: { campaignId, date }, expected, remove: true };
      const details = change.details.map(item => {
        const name = orderString(item.name, settings);
        const { revenue, gross } = item;
        if (!Number.isSafeInteger(revenue) || revenue < 0 || revenue > 1e12
          || !Number.isSafeInteger(gross) || gross > revenue || gross < -1e12) throw Error("Kiểm tra doanh thu và lãi trước quảng cáo.");
        const adId = item.adId ? validId(item.adId) : "";
        const adName = adId ? orderString(item.adName || adId, settings, 200) : "";
        const leadKey = item.leadKey || "";
        if (leadKey && (typeof leadKey !== "string" || !/^\d+\/\d+$/.test(leadKey) || used.has(leadKey))) {
          throw Error("Khách Messenger này đã được gắn vào một đơn. Với đơn mới hãy dùng Thêm đơn.");
        }
        if (leadKey) used.add(leadKey);
        return { name, revenue, gross, adId, adName, leadKey, status: ORDER_STATUSES.includes(item.status) ? item.status : "" };
      });
      const revenue = sumMetric(details, "revenue");
      const cogs = revenue - sumMetric(details, "gross");
      return { expected, row: { campaignId, date, details, revenue, cogs, orders: details.length, updatedAt: audit.at,
        revision: crypto.randomUUID() } };
    });
    if ((await getStore()).settings.adAccountId !== account) throw Error("Tài khoản đã đổi.");
    if (!await crmDb.apply(account, changes, audit)) throw Error("Dữ liệu đã đổi. Hãy mở lại danh sách đơn.");
    await invalidateCrmScale(account);
    return { count: changes.length };
  });
}
