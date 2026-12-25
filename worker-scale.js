const ScaleRules = self.AdsCommanderScale;
const SCALE_CYCLE_INTERVAL = 15 * 60000;
const SCALE_CAMPAIGN_FIELDS = "id,name,account_id,configured_status,effective_status,daily_budget,lifetime_budget,is_adset_budget_sharing_enabled,is_budget_schedule_enabled,updated_time";
const SCALE_ADSET_FIELDS = "id,account_id,configured_status,effective_status,daily_budget,lifetime_budget,is_budget_schedule_enabled,updated_time,campaign{" + SCALE_CAMPAIGN_FIELDS + "}";
const SCALE_REJECTED_CODES = new Set([4, 10, 17, 32, 100, 190, 200, 294, 299, 613, 80004]);
const scaleCampaignLocks = new Set();
let scaleEvaluating = false;

function scaleRange(timeZone, now, settings) {
  const today = accountClock(timeZone, new Date(now)).date;
  return { since: offsetDateString(today, -settings.scale.days), until: offsetDateString(today, -1) };
}

function currentScaleReport(store, now = Date.now()) {
  const report = store.scaleReport;
  return store.settings.scaleEnabled && !["token", "permission"].includes(store.syncIssue?.kind)
    && report?.accountId === store.settings.adAccountId
    && report.epoch === store.automationEpoch && now - report.at < ScaleRules.REPORT_TTL ? report : null;
}

async function scaleMonitoring(settings, now) {
  if (!settings.accountHealthEnabled || !settings.creativeMonitoringEnabled) return null;
  const monitor = await MonitoringDb.read(settings.adAccountId, "state");
  if (!monitor || monitor.tokenIssue || monitor.health?.account?.accountStatus !== 1
    || monitor.health.account.currency !== settings.currency || !MonitoringMetrics.currencyOffset(settings.currency)
    || !monitor.health.successfulAt || monitor.health.successfulAt !== monitor.health.checkedAt
    || now - monitor.health.successfulAt > 2 * ACCOUNT_HEALTH_INTERVAL
    || !monitor.creative?.baselineAt || now - monitor.creative.at > CREATIVE_INTERVAL + SCALE_CYCLE_INTERVAL) return null;
  return monitor;
}

function scaleBudgetOwner(campaign, adSet) {
  const parent = ScaleRules.budgetOf(campaign);
  if (!parent || campaign.is_adset_budget_sharing_enabled === true) return null;
  if (parent.field) return adSet ? null : parent;
  if (campaign.is_adset_budget_sharing_enabled !== false) return null;
  const child = adSet && ScaleRules.budgetOf(adSet);
  return child?.field ? child : null;
}

function scaleIdentity(target, details, settings) {
  const campaign = target.level === "campaign" ? details : details?.campaign;
  if (String(details?.id) !== target.id || String(details?.account_id) !== settings.adAccountId
    || String(campaign?.id) !== target.campaignId || String(campaign?.account_id) !== settings.adAccountId
    || details?.configured_status !== "ACTIVE" || campaign?.configured_status !== "ACTIVE"
    || effectiveStatus(details) !== "ACTIVE" || effectiveStatus(campaign) !== "ACTIVE") return null;
  return scaleBudgetOwner(campaign, target.level === "adset" ? details : null);
}

function scaleTargetList(store, campaigns, adSets, monitor) {
  const byCampaign = new Map();
  const text = monitoringText(store.settings, 180);
  for (const raw of adSets.values()) {
    const id = String(raw.campaign?.id || "");
    const peers = byCampaign.get(id) || [];
    peers.push(raw);
    byCampaign.set(id, peers);
  }
  const targets = [];
  const add = (level, campaign, adSet) => {
    const budget = scaleBudgetOwner(campaign, adSet);
    if (!budget) return;
    const id = String(adSet?.id || campaign.id);
    if (!/^\d+$/.test(id)) return;
    const name = level === "adset" ? adSet.name : campaign.name;
    const target = {
      level, id, campaignId: String(campaign.id),
      name: text(name) || id, campaignName: text(campaign.name) || String(campaign.id), budget
    };
    if (!ScaleRules.scaleTagBlocked(store, target) && !ScaleRules.hasIncident(target, monitor, adSets)) targets.push(target);
  };
  for (const campaign of campaigns) {
    const id = String(campaign.id);
    if (!/^\d+$/.test(id) || String(campaign.account_id) !== store.settings.adAccountId
      || effectiveStatus(campaign) !== "ACTIVE" || campaign.configured_status !== "ACTIVE") continue;
    const children = (byCampaign.get(id) || []).filter((adSet) => effectiveStatus(adSet) === "ACTIVE");
    if (!children.length) continue;
    if (scaleBudgetOwner(campaign, null)) add("campaign", campaign);
    else if (store.settings.scale.source === "pixel") {
      for (const adSet of children) add("adset", campaign, adSet);
    }
  }
  return targets;
}

function scaleInsights(settings, range, level, daily) {
  const fields = (level === "adset" ? "adset_id," : "") + "campaign_id,"
    + (daily ? "date_start,spend,actions,action_values" : "frequency,reach,impressions");
  return insights(settings, range, "scale_" + level + (daily ? "_daily" : "_frequency"), {
    level, fields, ...(daily ? { time_increment: "1" } : {})
  });
}

function scaleReadRows(level, rows, daily) {
  const index = new Map();
  for (const row of rows) {
    const campaignId = String(row.campaign_id || "");
    const id = String(level === "adset" ? row.adset_id || "" : campaignId);
    if (!/^\d+$/.test(id) || !/^\d+$/.test(campaignId)) continue;
    const key = campaignId + "/" + id + (daily ? "/" + row.date_start : "");
    index.set(key, index.has(key) ? null : row);
  }
  return index;
}

async function scaleCandidates(store, range, adSets, monitor) {
  const { settings } = store;
  const campaigns = await graphPages(settings, graphUrl(settings, accountPath(settings) + "/campaigns", {
    fields: SCALE_CAMPAIGN_FIELDS, limit: "200"
  }), "scale_campaign_catalog");
  const targets = scaleTargetList(store, campaigns, adSets, monitor);
  if (!targets.length) return [];
  const dates = crmDates(range);
  const source = settings.scale.source;
  const crm = source === "crm" && settings.crmEnabled
    ? new Map((await crmDb.list(settings.adAccountId)).map((row) => [crmKey(row), row])) : new Map();
  const percent = Math.min(20, settings.automation.scaleBudgetPercent);
  const candidates = [];
  // Frequency comes from the full-period row. A sum or average of daily
  // frequency cannot account for people reached on more than one day.
  for (const level of new Set(targets.map((item) => item.level))) {
    const [dailyRows, periodRows] = await Promise.all([
      scaleInsights(settings, range, level, true), scaleInsights(settings, range, level, false)
    ]);
    const daily = scaleReadRows(level, dailyRows, true);
    const period = scaleReadRows(level, periodRows, false);
    for (const target of targets.filter((item) => item.level === level)) {
      const key = target.campaignId + "/" + target.id;
      const byDay = new Map();
      for (const date of dates) {
        const row = daily.get(key + "/" + date);
        const sales = crm.get(target.campaignId + "/" + date);
        const spend = MonitoringMetrics.numeric(row?.spend);
        if (spend === null || (source === "crm" && !sales)) continue;
        const orders = source === "crm" ? sales.orders : extractPurchaseCount(row.actions);
        const revenue = source === "crm" ? sales.revenue : extractPurchaseValue(row.action_values);
        if (orders >= 0 && revenue >= 0) byDay.set(date, { orders, revenue, spend });
      }
      const metrics = ScaleRules.performanceFor(dates, byDay, period.get(key), settings.scale, settings.profitMarginPercent);
      const after = ScaleRules.increaseBudget(target.budget.amount, percent);
      if (metrics && after !== null) candidates.push({
        ...target, metrics, percent, after, range, source: source === "crm" ? CRM_SOURCE : "Pixel", suggestionId: crypto.randomUUID(),
        currency: settings.currency, currencyOffset: MonitoringMetrics.currencyOffset(settings.currency)
      });
    }
  }
  return candidates.sort((left, right) => right.metrics.roas - left.metrics.roas);
}

async function runScaleCycle(sample) {
  if (!sample?.settings.scaleEnabled || !sample.catalog || scaleEvaluating) return;
  scaleEvaluating = true;
  const { settings, timeZone, now } = sample;
  const range = scaleRange(timeZone, now, settings);
  let outcome = { accountId: settings.adAccountId, epoch: sample.epoch, at: now, range, candidates: [] };
  let error;
  try {
    try {
      const store = await getStore();
      if (!currentOperation(store, sample)) return;
      const previous = currentScaleReport(store, now);
      const monitor = sample.verifiedTimeZone ? await scaleMonitoring(settings, now) : null;
      if (!monitor) {
        outcome.status = "waiting_monitoring";
      } else if (settings.scale.source === "crm" && !settings.crmEnabled) {
        outcome.status = "waiting_crm";
      } else if (previous && now - previous.at < SCALE_CYCLE_INTERVAL && previous.range.until === range.until
        && previous.status !== "waiting_monitoring") {
        const candidates = previous.candidates.filter((target) => !ScaleRules.hasIncident(target, monitor, sample.catalog));
        if (candidates.length === previous.candidates.length) return;
        outcome = { ...previous, candidates };
      } else {
        outcome.candidates = await scaleCandidates(store, range, sample.catalog, monitor);
        outcome.status = "ready";
      }
    } catch (failure) {
      error = failure;
      outcome.status = "error";
      outcome.message = redactText(makeIssue(error).message, settings);
    }
    await updateStore((store) => currentOperation(store, sample) ? {
      scaleReport: outcome, ...(error && isAuthError(error) ? { syncIssue: makeIssue(error) } : {})
    } : {});
    if (error && isAuthError(error)) await enqueueTelegram(() => sendCycleAlerts(settings, [], error));
  } finally {
    scaleEvaluating = false;
  }
}

function scaleLedgerKey(settings, target) {
  return [settings.adAccountId, target.level, target.id].join("/");
}

function scaleWriteBlock(store, plan, target, entry, original, reservationId) {
  if (!currentOperation(store, plan, "auto")) return "Chế độ hoặc cấu hình đã đổi.";
  if (store.syncIssue?.kind === "token" || store.syncIssue?.kind === "permission") return store.syncIssue.message;
  const now = Date.now();
  const claim = store.scaleLedger[scaleLedgerKey(plan.settings, target)];
  if (reservationId && claim?.pending?.id !== reservationId) return "Không còn giữ quyền thực hiện thao tác.";
  if (!reservationId && claim?.pending && now - claim.pending.at < ScaleRules.HOLD_MS) {
    return "Thao tác trước chưa xác minh được kết quả.";
  }
  if (original) {
    if (claim?.lastIncreaseId !== original.id || claim.undone || now >= Date.parse(original.confirmedAt) + UNDO_WINDOW_MS) {
      return "Không còn trong thời hạn 30 phút hoặc lần tăng này đã được hoàn tác.";
    }
    return null;
  }
  const report = currentScaleReport(store, now);
  if (!report || report.range.until !== scaleRange(plan.timeZone, now, plan.settings).until
    || !report.candidates.some((item) => item.suggestionId === target.suggestionId) || ScaleRules.scaleTagBlocked(store, target)) {
    return "Gợi ý đã hết hạn, đã đổi hoặc campaign có tag không scale.";
  }
  if (claim?.lastIncreaseAt && now - claim.lastIncreaseAt < ScaleRules.HOLD_MS && claim.lastIncreaseId !== entry?.id) {
    return "Chưa đủ 24 giờ kể từ lần tăng trước.";
  }
  return null;
}

function scaleOperationEntry(target, plan, original) {
  const at = new Date();
  return {
    id: crypto.randomUUID(), type: original ? "scale_undo" : "scale_increase", at: at.toISOString(),
    day: accountClock(plan.timeZone, at).date, accountId: plan.settings.adAccountId,
    objectId: target.id, objectLevel: target.level, adSetId: target.level === "adset" ? target.id : null,
    adSetName: target.name, campaignId: target.campaignId, campaignName: target.campaignName, ruleKey: "scale",
    budgetField: target.budget.field, before: target.budget.amount, intendedBudget: target.after, after: null,
    currency: target.currency, currencyOffset: target.currencyOffset,
    sourceOperationId: original?.id || null, thresholds: {
      ...plan.settings.scale, margin: plan.settings.profitMarginPercent, increasePercent: target.percent
    },
    metrics: { ...target.metrics, source: target.source, range: target.range },
    reason: original ? "Hoàn tác mức ngân sách do extension đã đặt." : "Đủ đơn, ROAS, độ ổn định và frequency trong kỳ đánh giá.",
    result: "pending", api: null
  };
}

async function persistScaleOperation(entry, plan, original) {
  const key = scaleLedgerKey(plan.settings, { level: entry.objectLevel, id: entry.objectId });
  await updateStore((store) => {
    const claim = store.scaleLedger[key];
    const owns = claim?.pending?.id === entry.id;
    const scaleLedger = { ...store.scaleLedger };
    if (owns && entry.result !== "unknown") {
      if (entry.result === "succeeded") {
        scaleLedger[key] = original
          ? { ...claim, pending: null, undone: true }
          : { lastIncreaseId: entry.id, lastIncreaseAt: Date.parse(entry.confirmedAt), pending: null, undone: false };
      } else if (claim.prior) scaleLedger[key] = claim.prior;
      else delete scaleLedger[key];
    }
    return {
      scaleLedger, operationHistory: saveOperation(store.operationHistory, entry),
      ...(entry.result === "dryrun" ? {
        logs: appendEntries([createLog("scale.dryrun", "SẼ tăng ngân sách · " + entry.adSetName,
          { operationId: entry.id, objectId: entry.objectId, before: entry.before, after: entry.intendedBudget })], store.logs)
      } : {}),
      changeHistory: appendEntries([createChangeHistoryEntry(entry.type,
        entry.result === "dryrun" ? "SẼ tăng ngân sách" : (original ? "Hoàn tác ngân sách" : "Tăng ngân sách"),
        { operationId: entry.id, result: entry.result, objectId: entry.objectId, before: entry.before, after: entry.after })], store.changeHistory)
    };
  });
}

function getScaleDetails(settings, target, operation) {
  return graphRequest(settings, graphUrl(settings, target.id, {
    fields: target.level === "campaign" ? SCALE_CAMPAIGN_FIELDS : SCALE_ADSET_FIELDS
  }), operation);
}

async function dispatchScaleBudget(plan, target, entry, original) {
  const { settings } = plan;
  try {
    const payload = await graphRequest(settings, graphUrl(settings, target.id), entry.type, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: new URLSearchParams({ [entry.budgetField]: String(entry.intendedBudget) })
    });
    entry.api = { success: payload.success === true };
    if (!entry.api.success) throw new Error("Meta chưa xác nhận thay đổi ngân sách.");
    const after = await getScaleDetails(settings, target, "scale_verify");
    const budget = scaleIdentity(target, after, settings);
    entry.after = budget?.amount ?? null;
    if (budget?.field !== entry.budgetField || budget.amount !== entry.intendedBudget) {
      throw new Error("Meta chưa trả đúng ngân sách sau ghi.");
    }
    entry.verifiedUpdatedTime = Number.isFinite(Date.parse(after.updated_time)) ? Date.parse(after.updated_time) : null;
    entry.confirmedAt = new Date().toISOString();
    entry.result = "succeeded";
  } catch (error) {
    const rejected = !entry.api && (SCALE_REJECTED_CODES.has(error.code)
      || (error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 408));
    entry.result = rejected ? "failed" : "unknown";
    entry.api = { ...entry.api, code: error.code ?? null, subcode: error.subcode ?? null, httpStatus: error.httpStatus ?? null };
    entry.reason += " " + redactText(makeIssue(error).message, settings);
    await persistScaleOperation(entry, plan, original);
    throw error;
  }
  await persistScaleOperation(entry, plan, original);
  return entry;
}

async function performScaleAction(plan, target, original) {
  const entry = scaleOperationEntry(target, plan, original);
  const { settings } = plan;
  if (!original && settings.operationMode !== "auto") {
    entry.result = "dryrun";
    await persistScaleOperation(entry, plan, null);
    return entry;
  }
  const lock = settings.adAccountId + "/" + target.campaignId;
  if (scaleCampaignLocks.has(lock) || (target.level === "adset" && adSetsBeingChanged.has(target.id))) {
    throw new Error("Campaign hoặc ad set đang được xử lý.");
  }
  scaleCampaignLocks.add(lock);
  if (target.level === "adset") adSetsBeingChanged.add(target.id);
  try {
    let block = scaleWriteBlock(await getStore(), plan, target, entry, original);
    if (block) throw new Error(block);
    const details = await getScaleDetails(settings, target, "scale_preflight");
    const actual = scaleIdentity(target, details, settings);
    if (!actual || actual.field !== entry.budgetField || actual.amount !== entry.before
      || (original?.verifiedUpdatedTime != null && Date.parse(details.updated_time) !== original.verifiedUpdatedTime)) {
      throw new Error("Ngân sách, trạng thái ACTIVE hoặc cấp ngân sách đã thay đổi trên Meta.");
    }
    if (!original) {
      const monitor = await scaleMonitoring(settings, Date.now());
      if (!monitor || ScaleRules.hasIncident(target, monitor)) throw new Error("Đang có cảnh báo hoặc chưa xác minh được trạng thái giám sát.");
    }
    const key = scaleLedgerKey(settings, target);
    let reserved = false;
    await updateStore((current) => {
      block = scaleWriteBlock(current, plan, target, entry, original);
      if (block) return {};
      const prior = current.scaleLedger[key];
      const activeClaims = Object.fromEntries(Object.entries(current.scaleLedger).filter(([, value]) =>
        Date.now() - Math.max(value.lastIncreaseAt || 0, value.pending?.at || 0) < ScaleRules.HOLD_MS));
      activeClaims[key] = {
        lastIncreaseId: original ? prior.lastIncreaseId : entry.id,
        lastIncreaseAt: original ? prior.lastIncreaseAt : Date.now(),
        pending: { id: entry.id, at: Date.now() }, undone: false,
        prior: prior ? { lastIncreaseId: prior.lastIncreaseId, lastIncreaseAt: prior.lastIncreaseAt, undone: prior.undone } : null
      };
      reserved = true;
      return { scaleLedger: activeClaims, operationHistory: saveOperation(current.operationHistory, entry) };
    });
    if (!reserved) throw new Error(block || "Không giữ được quyền thay đổi ngân sách.");
    block = scaleWriteBlock(await getStore(), plan, target, entry, original, entry.id);
    if (block) {
      entry.result = "cancelled";
      entry.reason = block;
      await persistScaleOperation(entry, plan, original);
      throw new Error(block);
    }
    return await dispatchScaleBudget(plan, target, entry, original);
  } catch (error) {
    if (entry.result === "pending") {
      entry.result = "cancelled";
      entry.reason = redactText(error.message, settings);
      if (error.code || error.httpStatus) entry.api = { code: error.code ?? null, httpStatus: error.httpStatus ?? null };
      await persistScaleOperation(entry, plan, original);
    }
    throw error;
  } finally {
    scaleCampaignLocks.delete(lock);
    if (target.level === "adset") adSetsBeingChanged.delete(target.id);
  }
}

async function handleScaleAction(message) {
  const store = await getStore();
  const { settings } = store;
  if (message.accountId !== settings.adAccountId || !settings.adAccountId || !settings.accessToken) {
    throw new Error("Tài khoản đã thay đổi. Hãy tải lại dashboard.");
  }
  const undo = message.type === "undo-scale";
  const original = undo && store.operationHistory.find((item) => item.id === message.operationId
    && item.accountId === settings.adAccountId && item.type === "scale_increase" && item.result === "succeeded");
  if (undo && (!original || settings.operationMode !== "auto")) {
    throw new Error("Hoàn tác chỉ áp dụng cho lần tăng đã xác minh trong chế độ Tự động.");
  }
  const target = undo ? {
    id: original.objectId, level: original.objectLevel, campaignId: original.campaignId, name: original.adSetName,
    campaignName: original.campaignName, budget: { field: original.budgetField, amount: original.after },
    after: original.before, metrics: original.metrics, source: original.metrics.source, range: original.metrics.range,
    currency: original.currency, currencyOffset: original.currencyOffset
  } : currentScaleReport(store)?.candidates.find((candidate) => candidate.suggestionId === message.suggestionId);
  if (!target) throw new Error("Gợi ý đã hết hạn hoặc không tồn tại. Chờ chu kỳ Scale tiếp theo.");
  const plan = { settings, epoch: store.automationEpoch, generation: emergencyGeneration, timeZone: store.accountTimeZone };
  try {
    return await performScaleAction(plan, target, original);
  } catch (error) {
    if (isAuthError(error)) {
      await updateStore((current) => sameConnection(current.settings, settings) ? { syncIssue: makeIssue(error) } : {});
      await enqueueTelegram(() => sendCycleAlerts(settings, [], error));
    }
    throw new Error(redactText(error.message, settings));
  }
}
