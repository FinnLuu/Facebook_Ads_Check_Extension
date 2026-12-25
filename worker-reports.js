const { REPORT_SLOTS } = self.AdsCommanderShared;
const TELEGRAM_REPORT_LIMIT = 4096;
const REPORT_STALE_MS = 30 * 60000;

function reportClock(timeZone, instant) {
  const clock = accountClock(timeZone, instant);
  return { date: clock.date, time: String(clock.hour).padStart(2, "0") + ":" + String(clock.minute).padStart(2, "0") };
}

function totalsForReport(rows) {
  return {
    spend: sumMetric(rows, "spend"), messageStarts: sumMetric(rows, "messageStarts"),
    purchases: sumMetric(rows, "purchases"), purchaseValue: sumMetric(rows, "purchaseValue")
  };
}

function reportSpendByCampaign(rows) {
  const counts = new Map();
  for (const row of rows) {
    if (!/^\d+$/.test(row.campaignId || "")) continue;
    counts.set(row.campaignId, (counts.get(row.campaignId) || 0) + Number(row.spend || 0));
  }
  return counts;
}

async function loadLocalReport(store, today, days = 8) {
  const { settings } = store;
  const { adAccountId } = settings;
  const scope = historyScope(settings);
  const yesterday = offsetDateString(today, -1);
  const since = offsetDateString(today, -days);
  const safe = async (read, fallback) => {
    try { return await read() ?? fallback; } catch (_error) { return fallback; }
  };
  const [daily, hourly, crmRows, monitor] = await Promise.all([
    settings.historyEnabled ? safe(() => HistoryDb.readRows(scope, "daily", since, yesterday, "adset"), []) : [],
    settings.historyEnabled ? safe(() => HistoryDb.readRows(scope, "hourly", today, today), []) : [],
    settings.crmEnabled ? safe(() => crmDb.list(adAccountId), null) : null,
    settings.accountHealthEnabled || settings.creativeMonitoringEnabled
      ? safe(() => MonitoringDb.read(adAccountId, "state"), null) : null
  ]);
  const dailyByDate = new Map();
  for (const row of daily) {
    const rows = dailyByDate.get(row.date) || [];
    rows.push(row);
    dailyByDate.set(row.date, rows);
  }
  const context = store.reportContext?.accountId === adAccountId ? store.reportContext : null;
  const trend = new Map((context ? store.trend : []).map((row) => [row.date, row]));
  const syncAt = Date.parse(store.lastSyncAt);
  const capturedDay = Number.isFinite(syncAt) ? reportClock(store.accountTimeZone, new Date(syncAt)).date : null;
  const newestHour = hourly.reduce((key, row) => Math.max(key, row.hourStart), -Infinity);
  const recentHour = hourly.filter((row) => row.date === today && row.hourStart === newestHour);
  const hourObserved = recentHour.reduce((at, row) => Math.max(at, row.at), -Infinity);
  const validCapture = (date) => capturedDay && (date === today ? date === capturedDay : date < capturedDay);
  const isSnapshotDay = (date) => context?.range?.since === date && context.range.until === date && validCapture(date);
  function adSets(date) {
    if (date === today && recentHour.length && (!isSnapshotDay(date) || hourObserved > syncAt)) return recentHour;
    if (isSnapshotDay(date)) return store.snapshots;
    return dailyByDate.get(date) || [];
  }
  return {
    monitor, crmRows, adSets,
    day(date) {
      // The account trend can be newer than an hourly sample, and is already
      // daily data even when the dashboard was synced with a multi-day filter.
      if (trend.has(date) && validCapture(date) && !(date === today && hourObserved > syncAt)) return trend.get(date);
      const rows = adSets(date);
      if (rows.length || isSnapshotDay(date)) return totalsForReport(rows);
      return null;
    },
    dayAt(date) {
      if (date !== today) return null;
      const at = Math.max(hourObserved, context && validCapture(date) ? syncAt : -Infinity);
      return Number.isFinite(at) ? at : null;
    },
    campaignSpend: (date) => reportSpendByCampaign(adSets(date)),
    names: new Map([...store.operationHistory.map((item) => [item.adSetId, item.adSetName]),
      ...store.snapshots.map((item) => [item.id, item.name])].filter(([id, name]) => id && name))
  };
}

function crmForReport(data, dates, totals, settings) {
  if (!data.crmRows) return { available: false };
  const byDate = new Map(dates.map((date) => [date, []]));
  for (const row of data.crmRows) byDate.get(row.date)?.push(row);
  let covered = 0;
  let required = 0;
  let comparable = Boolean(totals);
  const result = { purchases: 0, revenue: 0, grossProfit: 0, rows: 0 };
  for (const date of dates) {
    const rows = byDate.get(date);
    const campaignSpend = data.campaignSpend(date);
    const planned = [...campaignSpend].filter(([, spend]) => spend > 0);
    const recorded = new Set(rows.map((row) => row.campaignId));
    const known = planned.filter(([id]) => recorded.has(id)).length;
    const day = data.day(date);
    required += planned.length;
    covered += known;
    const allocatedSpend = planned.reduce((sum, [, spend]) => sum + spend, 0);
    if (!day || known !== planned.length || Math.abs(allocatedSpend - day.spend) > 0.01) {
      comparable = false;
    }
    for (const row of rows) {
      result.rows += 1;
      result.purchases += row.orders;
      result.revenue += row.revenue;
      result.grossProfit += row.cogs == null ? row.revenue * settings.profitMarginPercent / 100 : row.revenue - row.cogs;
    }
  }
  return {
    available: true, comparable: comparable && result.rows > 0, coverageKnown: required > 0,
    covered, required, ...result
  };
}

function telegramReportMetrics(data, dates, settings, label) {
  const parts = dates.map((date) => data.day(date)).filter(Boolean);
  if (parts.length !== dates.length) {
    const lines = [label + " · Pixel · — · Chưa đủ dữ liệu local (" + parts.length + "/" + dates.length + " ngày)."];
    if (settings.crmEnabled) {
      const crm = crmForReport(data, dates, null, settings);
      lines.push(CRM_SOURCE + (crm.rows ? " · " + crm.purchases + " đơn đã nhập · Chưa có chi tiêu để đối chiếu." : " · —"));
    }
    return lines;
  }
  const totals = totalsForReport(parts);
  const count = dates.length;
  const money = (value) => formatMoney(value, settings.currency);
  const number = (value) => value.toLocaleString("vi-VN", { maximumFractionDigits: 1 });
  const ratio = (top, bottom) => bottom > 0 ? (top / bottom).toFixed(2) : "—";
  const profit = buildProfitEstimate({ ...totals, totalSpend: totals.spend, totalPurchases: totals.purchases }, settings);
  const lines = [
    label + " · Chi tiêu " + money(totals.spend / count) + " · Tin nhắn " + number(totals.messageStarts / count)
      + " · Cost/tin " + money(costPerResult(totals.spend, totals.messageStarts)),
    "Pixel · " + number(totals.purchases / count) + " đơn · ROAS " + ratio(totals.purchaseValue, totals.spend)
      + " · Lãi/lỗ ước tính " + money(profit.estimatedProfit / count)
  ];
  if (settings.crmEnabled) {
    const crm = crmForReport(data, dates, totals, settings);
    if (!crm.available || !crm.rows) lines.push(CRM_SOURCE + " · — · " + (crm.available ? "Chưa nhập." : "Chưa đọc được dữ liệu."));
    else if (!crm.comparable) lines.push(CRM_SOURCE + " · " + number(crm.purchases) + " đơn đã nhập trong kỳ · ROAS — · Lãi/lỗ —"
      + (crm.coverageKnown ? " · " + crm.covered + "/" + crm.required + " campaign-ngày có chi tiêu." : " · Chưa đủ dữ liệu đối chiếu."));
    else lines.push(CRM_SOURCE + " · " + number(crm.purchases / count) + " đơn · ROAS " + ratio(crm.revenue, totals.spend)
      + " · Lãi/lỗ ước tính " + money((crm.grossProfit - totals.spend) / count));
  }
  return lines;
}

function rankReportAdSets(data, date, settings) {
  const ranked = data.adSets(date).filter((row) => row.messageStarts > 0).map((row) =>
    ({ id: row.id, name: data.names.get(row.id) || "Ad set " + row.id, cost: row.spend / row.messageStarts }))
    .sort((a, b) => a.cost - b.cost || a.id.localeCompare(b.id));
  if (!ranked.length) return ["Ad set theo cost/tin · — · Chưa có số đủ điều kiện."];
  const render = (rows) => rows.map((item) => "• " + item.name.slice(0, 140) + " · " + formatMoney(item.cost, settings.currency));
  return ["Ad set tốt · cost/tin thấp", ...render(ranked.slice(0, 3)),
    "Ad set xấu · cost/tin cao", ...render(ranked.slice().reverse().slice(0, 3))];
}

async function buildTelegramReport(store, slot, now, trigger) {
  const { settings, accountTimeZone } = store;
  const clock = reportClock(accountTimeZone, now);
  const yesterday = offsetDateString(clock.date, -1);
  const morning = slot.id === "morning";
  const primary = morning ? yesterday : clock.date;
  const comparisons = morning ? Array.from({ length: 7 }, (_, index) => offsetDateString(yesterday, index - 7)) : [yesterday];
  const data = await loadLocalReport(store, clock.date, morning ? 8 : 1);
  const at = data.dayAt(primary);
  const label = morning ? "Hôm qua " + primary : "Hôm nay " + primary
    + (at == null ? " · đến giờ" : " · đến " + reportClock(accountTimeZone, new Date(at)).time);
  const baseline = morning ? "TB 7 ngày trước hôm qua" : "Hôm qua cả ngày " + yesterday;
  const updatedAt = Date.parse(store.lastSuccessfulSyncAt);
  const stale = !Number.isFinite(updatedAt) ? "Chưa có lần đồng bộ thành công."
    : now.getTime() - updatedAt > REPORT_STALE_MS
      ? "Dữ liệu cập nhật lúc " + reportClock(accountTimeZone, new Date(updatedAt)).time + " (" + reportClock(accountTimeZone, new Date(updatedAt)).date + ")."
      : null;
  const latest = Date.parse(store.lastSyncAt);
  const partial = Number.isFinite(latest) && latest !== updatedAt
    ? "Lần tải dữ liệu gần nhất chưa xác nhận đồng bộ đầy đủ." : null;
  const paused = new Map(localPauseItems(store).map((item) => [item.id, { name: item.name, current: true }]));
  for (const entry of store.operationHistory) {
    if (entry.accountId === settings.adAccountId && entry.day === primary && entry.type === "pause"
      && entry.result === "succeeded" && !paused.has(entry.adSetId)) {
      paused.set(entry.adSetId, { name: entry.adSetName || "Ad set " + entry.adSetId, current: false });
    }
  }
  const health = settings.accountHealthEnabled ? Object.values(data.monitor?.health?.active || {}) : [];
  const tasks = morning ? (await readTodayTasks(store, now, data)).tasks.slice(0, 5) : [];
  return [
    "Ads Commander · Báo cáo " + trigger,
    ...(stale ? [stale] : []), ...(partial ? [partial] : []),
    ...telegramReportMetrics(data, [primary], settings, label),
    ...telegramReportMetrics(data, comparisons, settings, baseline),
    ...rankReportAdSets(data, primary, settings),
    paused.size ? "Ad set extension đã pause" : "Ad set extension đã pause · —",
    ...[...paused.values()].map((item) => "• " + item.name.slice(0, 140) + (item.current ? " · còn pause" : " · trong kỳ")),
    health.length ? "Cảnh báo sức khỏe đang mở" : "Cảnh báo sức khỏe đang mở · —",
    ...health.map((issue) => "• " + [issue.label, issue.reason].filter(Boolean).join(" · ")),
    ...(morning ? [tasks.length ? "Việc cần làm hôm nay" : "Việc cần làm hôm nay · —"] : []),
    ...tasks.map((task) => "• " + task.priority + " · " + task.object + " · " + task.reason)
  ].join("\n");
}

function splitTelegramReport(text) {
  const parts = [];
  let remaining = text;
  while (remaining.length > TELEGRAM_REPORT_LIMIT) {
    const newline = remaining.lastIndexOf("\n", TELEGRAM_REPORT_LIMIT);
    let cut = newline > 0 ? newline + (newline < TELEGRAM_REPORT_LIMIT ? 1 : 0) : TELEGRAM_REPORT_LIMIT;
    const last = remaining.charCodeAt(cut - 1);
    if (last >= 0xD800 && last <= 0xDBFF) cut -= 1;
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function dueSummarySlots(settings, sent, timeZone, now = new Date()) {
  const clock = reportClock(timeZone, now);
  return settings.reportSlots.filter((slot) => slot.enabled && slot.time <= clock.time
    && !sent[settings.adAccountId + "/" + clock.date + "/" + slot.id]
    && !sent[settings.adAccountId + "/" + clock.date + " " + slot.time]
    && !sent[clock.date + " " + slot.time])
    .sort((left, right) => left.time.localeCompare(right.time))
    .map((slot) => ({ ...slot, date: clock.date, key: settings.adAccountId + "/" + clock.date + "/" + slot.id }));
}

function bindLegacySummarySlots(settings, sent) {
  if (!settings.adAccountId) return sent;
  let next = sent;
  for (const [key, delivered] of Object.entries(sent)) {
    if (delivered !== true) continue;
    const old = /^(?:(\d+)\/)?(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/.exec(key);
    if (!old || (old[1] && old[1] !== settings.adAccountId)) continue;
    const slot = settings.reportSlots.find((item) => item.enabled && item.time === old[3]);
    if (!slot) continue;
    const id = settings.adAccountId + "/" + old[2] + "/" + slot.id;
    if (next[id]) continue;
    if (next === sent) next = { ...sent };
    next[id] = true;
  }
  return next;
}

function keepRecentReportRecords(records, oldest) {
  return Object.fromEntries(Object.entries(records).filter(([key]) => {
    const date = /\d{4}-\d{2}-\d{2}/.exec(key)?.[0];
    return date && date >= oldest;
  }));
}

async function sendDueSummaries() {
  const store = await getStore();
  const { settings, accountTimeZone } = store;
  if (!settings.telegramSummaryEnabled || !settings.adAccountId || !accountTimeZone
    || !settings.telegramBotToken || !settings.telegramChatId) return;
  const now = new Date();
  for (const slot of dueSummarySlots(settings, store.scheduledSummarySlots, accountTimeZone, now)) {
    const enabled = (current) => current.settings.telegramSummaryEnabled && sameConnection(current.settings, settings)
      && current.settings.telegramBotToken === settings.telegramBotToken && current.settings.telegramChatId === settings.telegramChatId
      && current.settings.reportSlots.some((item) => item.id === slot.id && item.enabled && item.time === slot.time)
      && reportClock(current.accountTimeZone, new Date()).date === slot.date;
    let latest = await getStore();
    if (!enabled(latest)) return;
    if (latest.scheduledSummarySlots[slot.key]) continue;
    let draft = latest.telegramReportProgress[slot.key];
    const oldest = offsetDateString(slot.date, -1);
    if (!draft || draft.destination !== settings.telegramChatId) {
      const text = await buildTelegramReport(latest, slot, now, "Theo lịch " + slot.time);
      draft = { destination: settings.telegramChatId, parts: splitTelegramReport(redactText(text, settings)), next: 0 };
      await updateStore((current) => enabled(current) ? {
        telegramReportProgress: { ...keepRecentReportRecords(current.telegramReportProgress, oldest), [slot.key]: draft }
      } : {});
    }
    for (let index = draft.next; index < draft.parts.length; index += 1) {
      latest = await getStore();
      if (!enabled(latest)) return;
      if (!await sendTelegramMessage(settings, draft.parts[index])) return;
      await updateStore((current) => {
        const progress = keepRecentReportRecords(current.telegramReportProgress, oldest);
        if (index + 1 < draft.parts.length) progress[slot.key] = { ...draft, next: index + 1 };
        else delete progress[slot.key];
        return {
          telegramReportProgress: progress,
          ...(index + 1 === draft.parts.length ? {
            scheduledSummarySlots: { ...keepRecentReportRecords(current.scheduledSummarySlots, oldest), [slot.key]: true }
          } : {})
        };
      });
    }
  }
}

async function sendTestSummary(store, requested) {
  const now = new Date();
  const clock = reportClock(store.accountTimeZone, now);
  const defaultSlot = clock.time < "12:00" ? "morning" : clock.time < "18:00" ? "midday" : "evening";
  const slot = store.settings.reportSlots.find((item) => item.id === (requested || defaultSlot));
  if (!slot) throw new Error("Khung báo cáo không hợp lệ.");
  const label = REPORT_SLOTS.find((item) => item.id === slot.id).label;
  const text = await buildTelegramReport(store, slot, now, "Gửi thử " + label + " " + slot.time);
  for (const part of splitTelegramReport(redactText(text, store.settings))) {
    if (!await sendTelegramMessage(store.settings, part)) return false;
  }
  return true;
}
