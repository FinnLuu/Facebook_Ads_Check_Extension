const MonitoringDb = globalThis.AdsCommanderMonitoringDb;
const MonitoringMetrics = globalThis.AdsCommanderMonitoringMetrics;
const CREATIVE_INTERVAL = 30 * 60000;
const ACCOUNT_HEALTH_INTERVAL = 15 * 60000;
const CREATIVE_BASELINE_INTERVAL = 60 * 60000;
const MONITORING_STATE_TTL = 30 * 86400000;
const SUMMARY_LINES = 8;
const ACCOUNT_HEALTH_FIELDS = ["account_status", "disable_reason", "balance", "spend_cap", "amount_spent", "currency"];
const HEALTH_REASON_FIELDS = "issues_info{error_code,error_summary,error_message}";
const AD_CATALOG_FIELDS = "id,adset_id,campaign_id,name,effective_status";
const AD_PARENT_FIELDS = "adset{id,name},campaign{id,name}";
const AD_IDENTITY_FIELDS = "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name";
const AD_DELIVERY_FIELDS = "spend,impressions,reach,frequency,inline_link_click_ctr,cpm,actions,is_video";
const AD_VIDEO_FIELDS = "video_play_actions,video_p50_watched_actions";
let monitoringRunActive = false;

const monitorFields = {
  account_status: "Trạng thái tài khoản", disable_reason: "Lý do vô hiệu", balance: "Số tiền đến hạn",
  spend_cap: "Hạn mức chi tiêu", amount_spent: "Chi tiêu theo hạn mức", currency: "Tiền tệ",
  learning_stage_info: "Giai đoạn học", adset_issues: "Chi tiết lỗi ad set",
  ad_issues: "Chi tiết lỗi ad", ads: "Danh sách ad", creative_video: "Chỉ số video",
  creative_report: "Báo cáo Ad", creative_evaluation: "Đánh giá creative", creative_baseline: "Baseline creative"
};

function monitoringText(settings, limit = 220) {
  return (value) => {
    if (typeof value !== "string") return null;
    const safe = redactText(value, settings)
      .replace(/(?:https?:\/\/\S+)|(?:\b(?:appsecret|app_secret|client_secret|authorization|access[_ -]?token|bot[_ -]?token|secret|token)\s*["']?\s*[:=]\s*(?:Bearer\s+)?["']?[^"',\s&;]+)/gi, "[đã ẩn]")
      .replace(/\s+/gu, " ").trim();
    const clipped = safe.slice(0, limit);
    return clipped.replace(/[\uD800-\uDBFF]$/u, "") || null;
  };
}

function isRateFailure(error) {
  return RATE_LIMIT_CODES.has(error.code) || error.code === 80004 || error.httpStatus === 429;
}

function fieldError(error) {
  return error.kind === "permission" || error.code === 100;
}

function noteMonitorError(plan, part, error) {
  const label = monitorFields[part] || part;
  if (error.kind === "token") {
    plan.tokenIssue ||= makeIssue(error).message;
    plan.problems.set(part, { label, kind: "token", message: plan.tokenIssue });
  } else if (error.kind === "permission") {
    plan.problems.set(part, { label, kind: "permission", message: "Thiếu quyền" });
  } else if (error.code === 100) {
    plan.problems.set(part, { label, kind: "unavailable", message: "Meta không trả trường này" });
  } else {
    plan.problems.set(part, { label, kind: "error", message: "Chưa đọc được dữ liệu từ Meta" });
  }
}

function monitoringIdentity(settings) {
  return settings.adAccountId + "/" + settings.apiVersion;
}

async function prepareMonitoring(store, now) {
  const { settings, monitoringStatus } = store;
  if (monitoringRunActive || (!settings.creativeMonitoringEnabled && !settings.accountHealthEnabled)) return null;
  const identity = monitoringIdentity(settings);
  const previous = monitoringStatus?.identity === identity ? monitoringStatus : {};
  const creative = settings.creativeMonitoringEnabled && !(now - previous.creativeAttemptAt < CREATIVE_INTERVAL);
  const health = settings.accountHealthEnabled && !(now - previous.healthAttemptAt < ACCOUNT_HEALTH_INTERVAL);
  if (!creative && !health) return null;

  const plan = {
    settings, identity, now, creative, health, tokenIssue: null, problems: new Map(),
    meta: {}, requestCounts: {}, refetchAccount: false
  };
  monitoringRunActive = true;
  try {
    await updateStore((live) => {
      if (!sameConnection(live.settings, settings)) return {};
      return { monitoringStatus: {
        ...previous, identity, accountId: settings.adAccountId,
        ...(creative ? { creativeAttemptAt: now } : {}),
        ...(health ? { healthAttemptAt: now } : {})
      } };
    });
    return plan;
  } catch (error) {
    monitoringRunActive = false;
    throw error;
  }
}

function monitoringControl(plan, operation) {
  return {
    beforeAttempt() { plan.requestCounts[operation] = (plan.requestCounts[operation] || 0) + 1; }
  };
}

function monitorGet(plan, url, operation) {
  return graphRequest(plan.settings, url, operation, {}, monitoringControl(plan, operation));
}

function monitorPages(plan, url, operation) {
  return graphPages(plan.settings, url, operation, monitoringControl(plan, operation));
}

async function monitorAccountContext(plan, coreFields) {
  const path = accountPath(plan.settings);
  const get = (fields, operation) => monitorGet(plan, graphUrl(plan.settings, path, { fields }), operation);
  try {
    const account = await get([coreFields, ...ACCOUNT_HEALTH_FIELDS].join(","), "monitor_account_expanded");
    plan.meta.account = account;
    return account;
  } catch (error) {
    if (!fieldError(error)) {
      if (isRateFailure(error)) plan.rateLimited = true;
      throw error;
    }
    plan.refetchAccount = true;
    const account = await graphRequest(plan.settings, graphUrl(plan.settings, path, { fields: coreFields }), "ad_account");
    plan.meta.account = { timezone_name: account.timezone_name };
    return account;
  }
}

async function readHealthAccountFields(plan, fields) {
  try {
    const row = await monitorGet(plan, graphUrl(plan.settings, accountPath(plan.settings), { fields: fields.join(",") }),
      "monitor_account_fallback");
    for (const field of fields) {
      if (Object.hasOwn(row, field)) plan.meta.account[field] = row[field];
    }
  } catch (error) {
    if (isRateFailure(error)) plan.rateLimited = true;
    if (fields.length > 1 && fieldError(error)) {
      const split = Math.ceil(fields.length / 2);
      await readHealthAccountFields(plan, fields.slice(0, split));
      if (!plan.tokenIssue && !plan.rateLimited) await readHealthAccountFields(plan, fields.slice(split));
    } else {
      for (const field of fields) noteMonitorError(plan, field, error);
    }
  }
}

async function monitorAdSetStatuses(plan) {
  function get(fields, operation) {
    return monitorPages(plan, graphUrl(plan.settings, accountPath(plan.settings) + "/adsets", { fields, limit: "200" }), operation);
  }
  // This expansion is used only by the core scheduled status read, never by pause preflight.
  try {
    return await get(STATUS_FIELDS + ",name," + HEALTH_REASON_FIELDS, "monitor_adsets_expanded");
  } catch (error) {
    if (!fieldError(error)) {
      if (isRateFailure(error)) plan.rateLimited = true;
      noteMonitorError(plan, "learning_stage_info", error);
      throw error;
    }
    noteMonitorError(plan, "adset_issues", error);
    try {
      const rows = await get(STATUS_FIELDS, "monitor_adsets_core_fallback");
      return rows.map(({ issues_info: _issues, ...row }) => row);
    } catch (baseError) {
      if (!fieldError(baseError)) throw baseError;
      noteMonitorError(plan, "learning_stage_info", baseError);
      const rows = await get(STATUS_FIELDS.replace("learning_stage_info,", ""), "monitor_adsets_without_learning");
      return rows.map(({ issues_info: _issues, learning_stage_info: _learning, ...row }) => row);
    }
  }
}

async function readMonitoringAds(plan) {
  const get = (fields, operation) => monitorPages(plan, graphUrl(plan.settings, accountPath(plan.settings) + "/ads", {
    fields, limit: "200"
  }), operation);
  let rows;
  let withIssues = false;
  if (plan.health) {
    try {
      rows = await get(AD_CATALOG_FIELDS + "," + AD_PARENT_FIELDS + "," + HEALTH_REASON_FIELDS, "monitor_ads");
      withIssues = true;
    } catch (error) {
      if (!fieldError(error)) throw error;
      noteMonitorError(plan, "ad_issues", error);
    }
  }
  if (!rows) {
    try {
      rows = await get(AD_CATALOG_FIELDS + "," + AD_PARENT_FIELDS, "monitor_ads_core");
    } catch (error) {
      if (!fieldError(error)) throw error;
      noteMonitorError(plan, "ads", error);
      rows = await get(AD_CATALOG_FIELDS, "monitor_ads_basic");
    }
  }
  if (withIssues && rows.some((row) => row.issues_info?.error)) {
    noteMonitorError(plan, "ad_issues", graphError({ error: rows.find((row) => row.issues_info?.error).issues_info.error }));
  }
  const text = monitoringText(plan.settings);
  return rows.map((row) => MonitoringMetrics.adCatalogRow(withIssues ? row : { ...row, issues_info: null }, text)).filter(Boolean);
}

async function fetchMonitoringInsights(plan, range, operation, daily = false) {
  const get = (fields) => monitorPages(plan, graphUrl(plan.settings, accountPath(plan.settings) + "/insights", {
    level: "ad", fields, limit: "200", time_range: JSON.stringify(range), ...(daily ? { time_increment: "1" } : {})
  }), operation);
  const base = AD_IDENTITY_FIELDS + "," + AD_DELIVERY_FIELDS;
  if (daily) return get("ad_id,date_start,impressions,frequency,inline_link_click_ctr,is_video,actions");
  try {
    return await get(base + "," + AD_VIDEO_FIELDS);
  } catch (error) {
    if (!fieldError(error)) throw error;
    noteMonitorError(plan, "creative_video", error);
    return get(base);
  }
}

async function monitorRead(plan, part, task) {
  try { return await task(); }
  catch (error) {
    if (isRateFailure(error)) {
      plan.rateLimited = true;
    }
    noteMonitorError(plan, part, error);
    return null;
  }
}

function mergeCreativeRows(rows, ads, catalog, supplementalCatalog, settings) {
  const parsed = rows.map((row) => MonitoringMetrics.insightRow(row, monitoringText(settings))).filter(Boolean);
  const byId = new Map(parsed.map((row) => [row.id, row]));
  const meta = new Map((ads || []).map((row) => [row.id, row]));
  for (const ad of ads || []) {
    // Meta can omit Insights for ads in running ad sets before their first spend.
    if (!byId.has(ad.id)) byId.set(ad.id, ad);
  }
  const result = [];
  const text = monitoringText(settings);
  for (const row of byId.values()) {
    const ad = meta.get(row.id);
    const adSetId = ad?.adSetId || row.adSetId;
    const parent = catalog?.get(adSetId) || supplementalCatalog?.get(adSetId);
    const running = effectiveStatus(parent) === "ACTIVE" && effectiveStatus(parent?.campaign) === "ACTIVE";
    if (!running && !(row.spend > 0)) continue;
    result.push({
      ...row,
      name: ad?.name || row.name,
      adSetId,
      adSetName: ad?.adSetName || row.adSetName || text(parent?.name),
      campaignId: ad?.campaignId || row.campaignId || MonitoringMetrics.metaId(parent?.campaign?.id),
      campaignName: ad?.campaignName || row.campaignName || text(parent?.campaign?.name),
      status: ad?.status || null
    });
  }
  return result.sort((left, right) => (right.spend || 0) - (left.spend || 0) || left.id.localeCompare(right.id));
}

async function creativeBaseline(plan, range) {
  const id = plan.settings.adAccountId;
  const cached = await MonitoringDb.read(id, "baseline");
  const samePeriod = cached && MonitoringMetrics.sameRange(cached.range, range);
  if (samePeriod && plan.now - (cached.attemptAt || cached.at) < CREATIVE_BASELINE_INTERVAL) {
    return cached.at ? cached : null;
  }
  const attempt = { ...(samePeriod ? cached : {}), range, attemptAt: plan.now };
  await MonitoringDb.write(id, { baseline: attempt }, plan.now);
  const rows = await monitorRead(plan, "creative_baseline", () =>
    fetchMonitoringInsights(plan, range, "monitor_ad_baseline", true));
  if (!rows) return samePeriod && cached.at ? cached : null;
  const daily = {};
  const metrics = MonitoringMetrics.baselineByAd(rows, range, daily);
  const value = { ...attempt, at: plan.now, metrics, daily };
  try {
    await MonitoringDb.write(id, { baseline: value }, plan.now);
  } catch (error) {
    if (error.name !== "QuotaExceededError") throw error;
    delete value.daily;
    await MonitoringDb.write(id, { baseline: value }, plan.now);
  }
  return value;
}

function formatDayRange(range) {
  return range.since + " → " + range.until;
}

function fatigueEvent(row, flag, assessment, baseline) {
  const label = flag.metric === "hook" ? "Hook rate" : "CTR liên kết";
  return {
    kind: "creative", key: "fatigue/" + row.id, level: "yellow",
    text: "Creative mệt · " + Array.from(row.name || row.id).slice(0, 55).join("")
      + " · Kỳ đánh giá " + formatDayRange(assessment) + " · Baseline " + formatDayRange(baseline)
      + " · Frequency " + flag.frequency.toFixed(2)
      + " · " + label + " " + flag.current.toFixed(2) + "% so với " + flag.baseline.toFixed(2)
      + "% (giảm " + flag.drop.toFixed(1) + "%, " + flag.days + " ngày)"
  };
}

function fatigueObservation(previous, rows, baseline, plan, ranges) {
  const cooldown = plan.settings.telegramCooldownHours * HOUR_MS;
  const flags = {};
  const retained = Object.fromEntries(Object.entries(previous || {}).filter(([, item]) => plan.now - item.seenAt <= MONITORING_STATE_TTL));
  const events = [];
  for (const row of rows) {
    if (!baseline) break;
    const flag = MonitoringMetrics.fatigueFor(row, baseline.metrics[row.id], plan.settings.monitoring);
    if (!flag) {
      if (retained[row.id]) {
        const hasBaseline = Object.values(baseline.metrics[row.id] || {}).some((metric) =>
          metric.days >= plan.settings.monitoring.minBaselineDays && metric.value > 0);
        if (hasBaseline && row.impressions > 0 && row.frequency != null && (row.linkCtr != null || row.hook != null)) {
          retained[row.id] = { ...retained[row.id], seenAt: plan.now, cleared: true };
        }
      }
      continue;
    }
    const parents = { adSetId: row.adSetId, campaignId: row.campaignId };
    flags[row.id] = { ...flag, name: row.name || row.id, spend: row.spend, ...parents };
    const prior = retained[row.id];
    retained[row.id] = { ...prior, ...parents, seenAt: plan.now, cleared: false };
    const eligible = !prior || !prior.notifiedAt || (plan.now - prior.notifiedAt >= cooldown
      && (prior.cleared || flag.metric === prior.metric && flag.drop > prior.drop));
    if (eligible) {
      events.push({ ...fatigueEvent(row, flag, ranges.assessment, ranges.baseline),
        adId: row.id, metric: flag.metric, drop: flag.drop, at: plan.now });
    }
  }
  // A confirmed recovery remains eligible as a new episode after the cooldown.
  for (const [id, prior] of Object.entries(previous || {})) {
    if (flags[id] && prior.cleared && retained[id]) retained[id].cleared = true;
  }
  return { flags, events, retained };
}

async function runCreativeMonitoring(plan, sample, ads, previous) {
  if (!sample.verifiedTimeZone) {
    plan.problems.set("creative_evaluation", { label: monitorFields.creative_evaluation, kind: "unavailable",
      message: "Meta chưa xác nhận múi giờ tài khoản" });
    return { state: previous, events: [] };
  }
  const { settings } = plan;
  const today = accountClock(sample.timeZone, new Date(plan.now)).date;
  const ranges = MonitoringMetrics.assessmentRanges(today, settings.monitoring.assessmentDays);
  const pendingView = sample.view?.accountId === settings.adAccountId
    && plan.now - sample.view.at <= 2 * HOUR_MS ? sample.view.range : null;
  const range = pendingView || sample.reportRange;
  const evaluation = await monitorRead(plan, "creative_evaluation", () =>
    fetchMonitoringInsights(plan, ranges.assessment, "monitor_ad_evaluation"));
  let state = previous;
  let events = [];

  if (evaluation && !plan.tokenIssue && !plan.rateLimited) {
    // Use one dated baseline per account, refreshed at most hourly. A different
    // assessment range or a new local day needs its own baseline.
    const baseline = await creativeBaseline(plan, ranges.baseline);
    const rows = mergeCreativeRows(evaluation, ads, sample.catalog, sample.statuses, settings);
    const result = fatigueObservation(previous?.fatigue, rows, baseline, plan, ranges);
    state = {
      at: plan.now, assessment: ranges.assessment, baseline: ranges.baseline, baselineAt: baseline?.at || null,
      flags: result.flags, fatigue: result.retained
    };
    events = result.events;
  }

  if (range && !plan.tokenIssue && !plan.rateLimited) {
    const samePeriod = MonitoringMetrics.sameRange(range, ranges.assessment);
    const report = samePeriod ? evaluation : await monitorRead(plan, "creative_report", () =>
      fetchMonitoringInsights(plan, range, "monitor_ad_report"));
    if (report) {
      try {
        await MonitoringDb.write(settings.adAccountId, {
          [MonitoringMetrics.reportKey(range)]: {
            range, at: plan.now, rows: mergeCreativeRows(report, ads, sample.catalog, sample.statuses, settings)
          }
        }, plan.now);
      } catch (error) {
        noteMonitorError(plan, "creative_report", error);
        await logEvent("monitoring.cache", "Chưa lưu được cache bảng Ad.");
      }
    }
  }
  return { state, events };
}

function knownAccountFields(raw, plan) {
  for (const field of ACCOUNT_HEALTH_FIELDS) {
    const value = raw[field];
    if (value?.error) noteMonitorError(plan, field, graphError({ error: value.error }));
    else if (value == null && !plan.problems.has(field)) {
      plan.problems.set(field, { label: monitorFields[field], kind: "unavailable", message: "Meta chưa trả dữ liệu" });
    }
  }
  return raw;
}

async function runHealthMonitoring(plan, sample, ads, previous) {
  if (plan.refetchAccount && !plan.tokenIssue && !plan.rateLimited) await readHealthAccountFields(plan, ACCOUNT_HEALTH_FIELDS);
  const text = monitoringText(plan.settings);
  const raw = knownAccountFields(plan.meta.account || {}, plan);
  const account = MonitoringMetrics.accountHealth(raw, text, validTimeZone);
  const observed = MonitoringMetrics.accountObservations(account, plan.settings);
  const activeAdSets = [...(sample.catalog?.values() || [])].filter((row) => effectiveStatus(row) === "ACTIVE");
  const denied = activeAdSets.find((row) => row.learning_stage_info?.error);
  if (denied) noteMonitorError(plan, "learning_stage_info", graphError({ error: denied.learning_stage_info.error }));
  const knownLearning = activeAdSets.filter((row) => ["LEARNING", "FAIL", "SUCCESS"].includes(row.learning_stage_info?.status));
  if (ads) MonitoringMetrics.adObservations(ads, observed);
  MonitoringMetrics.learningObservations(sample.catalog, observed, text);
  const { active, events } = MonitoringMetrics.healthChanges(previous?.active, observed, plan.now, MONITORING_STATE_TTL);
  const completeness = Boolean(plan.meta.account && ads && sample.catalog) && !plan.tokenIssue
    && ![...plan.problems.values()].some((problem) => ["error", "permission", "unavailable"].includes(problem.kind));
  return {
    state: {
      account, active, checkedAt: plan.now,
      transitions: [...events, ...(previous?.transitions || [])].slice(0, 100),
      successfulAt: completeness ? plan.now : previous?.successfulAt ?? null,
      issues: [...plan.problems.values()].filter((item) => !item.label.startsWith("Báo cáo Ad")
        && !item.label.startsWith("Đánh giá creative") && !item.label.startsWith("Baseline creative")
        && item.label !== monitorFields.creative_video),
      learning: sample.catalog && !plan.problems.has("learning_stage_info") && knownLearning.length === activeAdSets.length
        ? knownLearning.filter((row) => row.learning_stage_info.status === "LEARNING").length : null
    },
    events: events.map((event) => ({
      ...event, kind: "health",
      text: (event.type === "recovered" ? "Đã khắc phục · " : event.level === "red" ? "Đỏ · " : "Vàng · ")
        + event.label + (event.type !== "recovered" && event.reason ? " · " + event.reason : "")
    }))
  };
}

function monitorMessages(events, settings) {
  const text = monitoringText(settings, 440);
  const unique = events.slice(0, SUMMARY_LINES);
  const lines = unique.map((event) => "• " + (text(event.text) || "Cảnh báo"));
  const overflow = events.length - unique.length;
  if (overflow) lines.push("và thêm " + overflow + " sự cố");
  const heading = "Ads Commander · Creative và sức khỏe";
  const messages = [];
  let current = heading;
  for (const line of lines) {
    if ((current + "\n" + line).length > 4096) {
      messages.push(current);
      current = heading;
    }
    current += "\n" + line;
  }
  if (current !== heading) messages.push(current);
  return messages;
}

async function deliverMonitoringAlerts(settings, state, now) {
  if (settings.operationMode === "view" || !settings.telegramAlertsEnabled || !settings.telegramBotToken || !settings.telegramChatId
    || !state.pending?.length || now - (state.lastTelegramAt || 0) < 60000) return state;
  // Both monitoring sources share this summary, while core rules keep their own
  // cooldown/dedupe state and daily notice limits.
  const events = state.pending.sort((a, b) => Number(b.level === "red") - Number(a.level === "red") || a.at - b.at);
  const sent = await enqueueTelegram(async () => {
    const { settings: latest } = await getStore();
    if (!sameConnection(settings, latest) || latest.operationMode === "view" || !latest.telegramAlertsEnabled
      || latest.telegramChatId !== settings.telegramChatId || latest.telegramBotToken !== settings.telegramBotToken) return false;
    const selected = events.filter((event) => event.kind === "creative" ? latest.creativeMonitoringEnabled
      : event.kind === "health" ? latest.accountHealthEnabled : latest.creativeMonitoringEnabled || latest.accountHealthEnabled);
    if (!selected.length) return false;
    for (const message of monitorMessages(selected, latest)) {
      if (!await sendTelegramMessage(latest, message)) return false;
    }
    return selected;
  });
  if (!sent) return state;
  for (const event of sent) {
    if (event.kind !== "creative" || !state.creative?.fatigue[event.adId]) continue;
    const record = state.creative.fatigue[event.adId];
    if (!state.creative.flags[event.adId]) continue;
    Object.assign(record, { notifiedAt: now, drop: event.drop, metric: event.metric, cleared: false });
  }
  const delivered = new Set(sent.map((event) => event.kind + "/" + event.key));
  return { ...state, pending: state.pending.filter((event) => !delivered.has(event.kind + "/" + event.key)),
    lastTelegramAt: now };
}

function mergeMonitoringPending(previous, events, now) {
  const pending = new Map();
  for (const event of [...(previous || []).filter((item) => now - item.at < 24 * HOUR_MS), ...events]) {
    pending.set(event.kind + "/" + event.key, event);
  }
  return [...pending.values()].sort((a, b) => Number(b.level === "red") - Number(a.level === "red") || b.at - a.at).slice(0, 2000);
}

async function runMonitoringCycle(plan, sample) {
  if (!plan) return {};
  const settings = plan.settings;
  const accountId = settings.adAccountId;
  try {
    const current = await getStore();
    if (!sample || !sameConnection(settings, current.settings)) return plan.requestCounts;
    plan.creative &&= current.settings.creativeMonitoringEnabled;
    plan.health &&= current.settings.accountHealthEnabled;
    if (!plan.creative && !plan.health) return plan.requestCounts;
    const previous = await MonitoringDb.read(accountId, "state") || {};
    const state = { ...previous };
    const ads = plan.rateLimited || plan.tokenIssue ? null : await monitorRead(plan, "ads", () => readMonitoringAds(plan));
    const events = [];
    if (plan.health) {
      const health = await monitorRead(plan, "ads", () => runHealthMonitoring(plan, sample, ads, previous.health));
      if (health) { state.health = health.state; events.push(...health.events); }
    }
    if (plan.creative && !plan.tokenIssue && !plan.rateLimited) {
      const creative = await monitorRead(plan, "creative_report", () => runCreativeMonitoring(plan, sample, ads, previous.creative));
      if (creative) { state.creative = creative.state; events.push(...creative.events); }
    }
    if (plan.tokenIssue && !previous.tokenIssue) {
      events.push({ kind: "auth", key: "token", level: "red", text: plan.tokenIssue, at: plan.now });
    }
    state.tokenIssue = plan.tokenIssue || (plan.rateLimited ? previous.tokenIssue : null);
    const pending = (previous.pending || []).filter((event) => {
      if (event.kind === "creative" && !state.creative?.flags[event.adId]) return false;
      if (event.kind === "auth" && !plan.tokenIssue) return false;
      return true;
    });
    state.pending = settings.operationMode === "view" ? [] : mergeMonitoringPending(pending, events, plan.now);
    await MonitoringDb.write(accountId, { state }, plan.now);
    const delivered = await deliverMonitoringAlerts(settings, state, plan.now);
    if (delivered !== state) await MonitoringDb.write(accountId, { state: delivered }, plan.now);
    await publishMonitoringStatus(plan, delivered, events);
    return plan.requestCounts;
  } catch (error) {
    noteMonitorError(plan, "Cache 3B", error);
    await logEvent("monitoring.failed", monitoringText(settings)(error.message) || "Không cập nhật được giám sát.");
    await publishMonitoringStatus(plan);
    return plan.requestCounts;
  } finally {
    monitoringRunActive = false;
  }
}

async function publishMonitoringStatus(plan, data, events = []) {
  await updateStore((store) => {
    if (!sameConnection(store.settings, plan.settings)) return {};
    const previous = store.monitoringStatus || {};
    const recoveries = events.filter((event) => event.kind === "health" && event.type === "recovered");
    return {
      ...(recoveries.length ? { logs: appendEntries(recoveries.map((event) =>
        createLog("monitoring.health_recovered", event.text, { issue: event.key })), store.logs) } : {}),
      monitoringStatus: {
        ...previous, identity: plan.identity, accountId: plan.settings.adAccountId,
        ...(data?.creative ? { creativeUpdatedAt: data.creative.at } : {}),
        ...(data?.health ? { healthCheckedAt: data.health.checkedAt } : {}),
        updatedAt: Date.now(), problems: [...plan.problems.values()], requests: plan.requestCounts
      }
    };
  });
}

async function readMonitoringView(message) {
  const { settings } = await getStore();
  if (!settings.adAccountId || settings.adAccountId !== message.accountId) return null;
  if (!settings.creativeMonitoringEnabled && !settings.accountHealthEnabled) return null;
  const raw = message.range;
  const range = raw ? buildTimeRange("custom", raw.since, raw.until) : null;
  if (range && settings.creativeMonitoringEnabled) {
    await updateStore((current) => {
      if (!sameConnection(settings, current.settings) || !current.settings.creativeMonitoringEnabled) return {};
      const previous = current.monitoringView;
      if (previous?.accountId === settings.adAccountId && MonitoringMetrics.sameRange(previous.range, range)
        && Date.now() - previous.at < 5 * 60000) return {};
      return { monitoringView: { accountId: settings.adAccountId, range, at: Date.now() } };
    });
  }
  const [state, report] = await Promise.all([
    MonitoringDb.read(settings.adAccountId, "state"),
    range && settings.creativeMonitoringEnabled
      ? MonitoringDb.read(settings.adAccountId, MonitoringMetrics.reportKey(range)) : null
  ]);
  const flags = state?.creative?.flags || {};
  const baseline = Object.keys(flags).length ? await MonitoringDb.read(settings.adAccountId, "baseline") : null;
  const daily = baseline?.at && baseline.at === state.creative.baselineAt
    ? Object.fromEntries(Object.keys(flags).filter(id => baseline.daily?.[id]).map(id => [id, baseline.daily[id]]))
    : {};
  const { settings: latest } = await getStore();
  if (!sameConnection(settings, latest)) return null;
  const recentReport = report && Date.now() - report.at <= 48 * HOUR_MS ? report : null;
  return {
    report: latest.creativeMonitoringEnabled ? recentReport : null,
    creative: latest.creativeMonitoringEnabled && state?.creative ? {
      at: state.creative.at, assessment: state.creative.assessment, baseline: state.creative.baseline,
      baselineAt: state.creative.baselineAt, flags: state.creative.flags, daily
    } : null,
    health: latest.accountHealthEnabled ? state?.health || null : null
  };
}
