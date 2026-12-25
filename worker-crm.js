const { parseCsv, validDate: validCrmDate, crmKey, exportCsv: exportCrmCsv } = self.AdsCommanderCrmCsv;
const crmDb = self.AdsCommanderCrmDb;
const crmPreviews = new Map();
const CRM_PREVIEW_MS = 10 * 60 * 1000;
const CRM_SOURCE = "CRM (nhập tay)";

function crmNumber(raw, label, errors, integer = false, optional = false) {
  if (optional && !raw) return null;
  const value = Number(raw);
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw) || value > 1e12 || (integer && !Number.isInteger(value))) {
    errors.push(label + " phải là số " + (integer ? "nguyên " : "") + "không âm và tối đa 10¹².");
  }
  return value;
}

function crmContainsSecret(value, settings) {
  return Boolean(value) && (redactText(value, settings) !== value
    || /(?:^|\s)(?:EAA[A-Za-z0-9_-]{20,}|\d{5,}:\w[\w-]{19,})(?:\s|$)/.test(value));
}

function crmValidate(records, catalog, settings) {
  const ids = new Set();
  const names = new Map();
  for (const campaign of catalog) {
    ids.add(String(campaign.id));
    const name = String(campaign.name || "").trim();
    const matches = names.get(name) || new Set();
    matches.add(String(campaign.id));
    names.set(name, matches);
  }
  const errors = [];
  const warnings = [];
  const seen = new Map();
  const rows = [];
  for (const { line, input, invalidWidth, invalidSyntax } of records) {
    const issues = [];
    const read = (key) => String(input?.[key] ?? "").trim();
    const date = read("date");
    const name = read("campaign_name");
    let campaignId = read("campaign_id");
    if (invalidSyntax) issues.push("Dấu ngoặc kép trong CSV không hợp lệ.");
    if (invalidWidth) issues.push("Số cột khác với dòng tiêu đề.");
    if (!validCrmDate(date)) issues.push("Ngày phải đúng YYYY-MM-DD và tồn tại.");
    if (campaignId) {
      if (!/^\d{1,32}$/.test(campaignId)) issues.push("campaign_id phải là chuỗi chữ số.");
      else if (!ids.has(campaignId)) warnings.push({ line, reason: "campaign không còn trong tài khoản" });
    } else {
      const matches = name && names.get(name);
      if (!matches?.size) issues.push("Tên campaign không khớp danh mục. Hãy dùng campaign_id.");
      else if (matches.size > 1) issues.push("Tên campaign trùng. Bắt buộc dùng campaign_id.");
      else campaignId = [...matches][0];
    }
    const orders = crmNumber(read("orders"), "Số đơn", issues, true);
    const revenue = crmNumber(read("revenue"), "Doanh thu", issues);
    const cogs = crmNumber(read("cogs"), "Chi phí hàng bán", issues, false, true);
    if (Object.keys(input || {}).some((key) => crmContainsSecret(read(key), settings))) {
      issues.push("Dữ liệu có thông tin xác thực. Hãy xóa trước khi nhập.");
    }
    const row = { campaignId, date, orders, revenue, cogs };
    if (validCrmDate(date) && /^\d{1,32}$/.test(campaignId)) {
      const key = crmKey(row);
      if (seen.has(key)) issues.push("Trùng khóa ngày + campaign với dòng " + seen.get(key) + ".");
      else seen.set(key, line);
    }
    if (issues.length) errors.push({ line, reason: issues.join(" ") });
    else rows.push({ ...row, line });
  }
  return { rows, errors, warnings };
}

async function crmSettings(message) {
  const { settings } = await getStore();
  if (!settings.crmEnabled || !settings.adAccountId || settings.adAccountId !== message.accountId) {
    throw new Error("Hãy bật CRM và tải lại báo cáo của tài khoản hiện tại.");
  }
  return settings;
}

async function readCrmCatalog(settings) {
  try {
    return await graphPages(settings, graphUrl(settings, accountPath(settings) + "/campaigns", {
      fields: "id,name", limit: "200"
    }), "crm_campaign_catalog");
  } catch (error) {
    if (isAuthError(error)) {
      await updateStore((store) => sameConnection(store.settings, settings) ? { syncIssue: makeIssue(error) } : {});
      await enqueueTelegram(() => sendCycleAlerts(settings, [], error));
    }
    throw new Error(makeIssue(error).message);
  }
}

function crmAudit(source, count, result) {
  return { at: new Date().toISOString(), source, count, result };
}

async function crmChanges(settings, validated) {
  const current = await crmDb.list(settings.adAccountId);
  const index = new Map(current.map((row) => [crmKey(row), row]));
  const overwrites = [];
  const changes = validated.map(({ line, ...row }) => {
    const prior = index.get(crmKey(row));
    if (prior?.details) throw Error("Ngày " + row.date + " đã có đơn theo khách. Hãy sửa trong Đơn hàng để tránh mất chi tiết.");
    if (prior) overwrites.push({
      line, campaignId: row.campaignId, date: row.date,
      before: { orders: prior.orders, revenue: prior.revenue, cogs: prior.cogs },
      after: { orders: row.orders, revenue: row.revenue, cogs: row.cogs }
    });
    return { row: { ...row, revision: crypto.randomUUID() }, expected: prior?.revision ?? null };
  });
  return { changes, overwrites };
}

async function crmPreview(message) {
  const settings = await crmSettings(message);
  const source = message.type === "crm-import" ? "CSV" : "Nhập tay";
  let input;
  try {
    input = source === "CSV" ? parseCsv(message.csv) : [{ line: 1, input: message.row }];
  } catch (error) {
    await crmDb.apply(settings.adAccountId, [], crmAudit(source, 0, "Từ chối"));
    return { errors: [{ reason: error.message }] };
  }
  const catalog = await readCrmCatalog(settings);
  const checkedStore = await getStore();
  if (!checkedStore.settings.crmEnabled || !sameConnection(checkedStore.settings, settings)) {
    throw new Error("Kết nối Meta đã đổi. Hãy nhập lại.");
  }
  const { rows, errors, warnings } = crmValidate(input, catalog, settings);
  if (errors.length) {
    await crmDb.apply(settings.adAccountId, [], crmAudit(source, input.length, "Từ chối"));
    return { errors, warnings };
  }
  const { changes, overwrites } = await crmChanges(settings, rows);
  const now = Date.now();
  for (const [key, item] of crmPreviews) if (item.expires < now) crmPreviews.delete(key);
  while (crmPreviews.size >= 8) crmPreviews.delete(crmPreviews.keys().next().value);
  const id = crypto.randomUUID();
  crmPreviews.set(id, {
    expires: now + CRM_PREVIEW_MS, changes, accountId: settings.adAccountId,
    epoch: checkedStore.automationEpoch, source
  });
  return { id, count: rows.length, warnings, overwrites };
}

async function crmConfirm(message) {
  const settings = await crmSettings(message);
  const item = crmPreviews.get(message.id);
  if (!item || item.accountId !== settings.adAccountId || item.expires < Date.now()
    || item.epoch !== (await getStore()).automationEpoch) {
    throw new Error("Bản xem trước đã hết hạn hoặc cấu hình đã đổi. Hãy tạo lại.");
  }
  crmPreviews.delete(message.id);
  const entry = crmAudit(item.source, item.changes.length, "Đã lưu");
  const changes = item.changes.map((change) => ({ ...change, row: { ...change.row, updatedAt: entry.at } }));
  const saved = await crmDb.apply(item.accountId, changes, entry);
  if (!saved) {
    await crmDb.apply(item.accountId, [], crmAudit(item.source, item.changes.length, "Xung đột"));
    throw new Error("Dữ liệu đã đổi sau bản xem trước. Hãy xem trước lại.");
  }
  await invalidateCrmScale(item.accountId);
  return { count: item.changes.length };
}

async function invalidateCrmScale(accountId) {
  await updateStore((store) => store.settings.adAccountId === accountId
    && store.settings.scaleEnabled && store.settings.scale.source === "crm"
    ? { scaleReport: null, automationEpoch: store.automationEpoch + 1 } : {});
}

async function crmDelete(message) {
  const settings = await crmSettings(message);
  const campaignId = validId(message.campaignId);
  if (!validCrmDate(message.date) || typeof message.revision !== "string") throw new Error("Dòng CRM không hợp lệ.");
  const prior = (await crmDb.list(settings.adAccountId)).find(row => row.campaignId === campaignId && row.date === message.date);
  if (prior?.details) throw Error("Hãy xóa đơn theo khách trong Đơn hàng.");
  const change = { row: { campaignId, date: message.date }, expected: message.revision, remove: true };
  if (!await crmDb.apply(settings.adAccountId, [change], crmAudit("Xóa dòng", 1, "Đã lưu"))) {
    throw new Error("Dòng CRM đã đổi. Hãy tải lại.");
  }
  await invalidateCrmScale(settings.adAccountId);
  return { deleted: true };
}

function crmDates(range) {
  if (!range || !validCrmDate(range.since) || !validCrmDate(range.until) || range.since > range.until) return [];
  const count = Math.round((Date.parse(range.until) - Date.parse(range.since)) / 86400000) + 1;
  if (count > 366) return [];
  return Array.from({ length: count }, (_item, index) => offsetDateString(range.since, index));
}

function crmMetrics(rows, dates, campaign, margin, metaAvailable) {
  const importedDays = rows.length;
  const complete = importedDays === dates.length && importedDays > 0;
  const orders = importedDays ? sumMetric(rows, "orders") : null;
  const revenue = importedDays ? roundMoney(sumMetric(rows, "revenue")) : null;
  const marginRevenue = roundMoney(rows.reduce((total, row) => total + (row.cogs === null
    ? row.revenue * margin / 100 : row.revenue - row.cogs), 0));
  const comparable = complete && metaAvailable;
  return {
    importedDays, dayCount: dates.length, orders, revenue,
    roas: comparable && campaign.spend > 0 ? revenue / campaign.spend : null,
    cpa: comparable && orders > 0 ? campaign.spend / orders : null,
    messageRate: comparable && campaign.messageStarts > 0 ? orders * 100 / campaign.messageStarts : null,
    profit: comparable ? roundMoney(marginRevenue - campaign.spend) : null
  };
}

async function crmView(message) {
  const settings = await crmSettings(message);
  const rows = await crmDb.list(settings.adAccountId);
  if (message.type === "crm-export") return { csv: exportCrmCsv(rows.filter((row) =>
    !crmContainsSecret([row.date, row.campaignId, row.orders, row.revenue, row.cogs].join(","), settings))) };
  const imports = await crmDb.list(settings.adAccountId, "imports");
  const dates = crmDates(message.range);
  const visible = dates.length ? rows.filter((row) =>
    row.date >= message.range.since && row.date <= message.range.until) : [];
  const byCampaign = new Map();
  for (const row of visible) {
    const list = byCampaign.get(row.campaignId) || [];
    list.push(row);
    byCampaign.set(row.campaignId, list);
  }
  const meta = new Map((Array.isArray(message.campaigns) ? message.campaigns : [])
    .filter((item) => item && typeof item.id === "string" && /^\d{1,32}$/.test(item.id))
    .map((item) => [item.id, item]));
  const metrics = [...new Set([...meta.keys(), ...byCampaign.keys()])].map((id) => {
    const campaign = meta.get(id) || { spend: 0, messageStarts: 0 };
    return { id, ...crmMetrics(byCampaign.get(id) || [], dates, campaign, settings.profitMarginPercent, meta.has(id)) };
  });
  return { rows: visible, metrics, imports: imports.slice(-20).reverse(), dates, totalRows: rows.length };
}

function crmRuleConfig(settings) {
  const rules = [];
  if (!settings.crmEnabled) return rules;
  if (settings.crmRoasSource === "crm" && settings.rules.roasLow.enabled) {
    rules.push({ key: "crmRoas", metric: "roas", minSpend: settings.rules.roasLow.minSpend, threshold: settings.rules.roasLow.threshold, source: CRM_SOURCE });
  }
  if (settings.crmCpaEnabled) rules.push({
    key: "campaignCpa", metric: "cpa", minSpend: 0, threshold: settings.crmCpaThreshold,
    source: settings.crmCpaSource === "crm" ? CRM_SOURCE : "Pixel"
  });
  return rules;
}

async function evaluateCrmAlerts(decisions, plan, range, today) {
  const { settings } = plan;
  const rules = crmRuleConfig(settings);
  if (!rules.length || settings.operationMode === "view" || !decisions.some(isRunning)) return [];
  const rows = rules.some((rule) => rule.source === CRM_SOURCE) ? await crmDb.list(settings.adAccountId) : [];
  const byKey = new Map(rows.map((row) => [crmKey(row), row]));
  const dates = crmDates(range);
  const active = new Set(decisions.filter(isRunning).map((item) => item.campaignId));
  const alerts = [];
  for (const campaign of aggregateCampaigns(decisions)) {
    if (!campaign.id || !active.has(campaign.id)) continue;
    const inRange = dates.map((date) => byKey.get(campaign.id + "/" + date)).filter(Boolean);
    const metrics = crmMetrics(inRange, dates, campaign, settings.profitMarginPercent, true);
    const missingToday = !byKey.has(campaign.id + "/" + today);
    for (const rule of rules) {
      if (campaign.spend < rule.minSpend) continue;
      const fromCrm = rule.source === CRM_SOURCE;
      const values = fromCrm ? metrics : campaign;
      const value = values[rule.metric];
      const missing = fromCrm && (missingToday || metrics.importedDays !== metrics.dayCount);
      if (!missing && (value === null || (rule.metric === "roas" ? value >= rule.threshold : value < rule.threshold))) continue;
      alerts.push({
        at: new Date(plan.now).toISOString(), accountId: settings.adAccountId,
        campaignId: campaign.id, campaignName: redactText(campaign.name, settings),
        ruleKey: rule.key, metric: rule.metric, actionType: "alert_only", source: rule.source,
        severity: missing ? "yellow" : "red", spend: campaign.spend, range,
        cpa: missing ? null : values.cpa, roas: missing ? null : values.roas,
        reason: fromCrm && missingToday ? "thiếu dữ liệu CRM hôm nay"
          : missing ? "Thiếu dữ liệu CRM trong kỳ đánh giá."
            : rule.metric === "roas" ? "ROAS thật thấp hơn ngưỡng." : "CPA đạt hoặc vượt ngưỡng."
      });
    }
  }
  return alerts;
}

