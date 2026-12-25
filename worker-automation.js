const adSetsBeingChanged = new Set();
let emergencyGeneration = 0;

async function emergencyStop() {
  emergencyGeneration += 1;
  await updateStore((store) => ({
    settings: { ...store.settings, operationMode: "alert", operationModeNeedsReview: false },
    automationEpoch: store.automationEpoch + 1,
    ruleConfirmations: {},
    budgetLimitNotice: null,
    logs: appendEntries([createLog("automation.stopped", "Đã dừng khẩn cấp và chuyển sang Cảnh báo.")], store.logs)
  }));
  return { operationMode: "alert" };
}

function currentOperation(store, plan, mode = plan.settings.operationMode) {
  return emergencyGeneration === plan.generation
    && store.automationEpoch === plan.epoch
    && store.settings.operationMode === mode
    && sameRuleSettings(store.settings, plan.settings)
    && (plan.lockId == null || store.syncLock?.id === plan.lockId);
}

function activityStatus(value) {
  const status = String(value ?? "").normalize("NFC").trim().toLocaleUpperCase("vi-VN");
  if (["1", "ACTIVE", "HOẠT ĐỘNG", "ĐANG HOẠT ĐỘNG"].includes(status)) return "ACTIVE";
  if (["2", "PAUSED", "ADSET_PAUSED", "TẠM DỪNG", "ĐÃ TẠM DỪNG"].includes(status)) return "PAUSED";
  return null;
}

function readActivity(event) {
  if (event.event_type !== "update_ad_set_run_status") return null;
  let extra = event.extra_data;
  if (typeof extra === "string") {
    try { extra = JSON.parse(extra); } catch (_error) { extra = null; }
  }
  const transition = extra?.run_status || extra;
  return {
    id: String(event.object_id || ""),
    at: Date.parse(event.event_time),
    from: activityStatus(transition?.old_value),
    to: activityStatus(transition?.new_value),
    actorId: String(event.actor_id || ""),
    applicationId: String(event.application_id || "")
  };
}

async function readStatusChanges(settings, path, since, businessId) {
  const rows = await graphPages(settings, graphUrl(settings, path + "/activities", {
    fields: "object_id,event_time,event_type,extra_data,actor_id,application_id",
    category: "AD_SET",
    since: String(Math.floor(since / 1000)),
    limit: "100",
    ...(businessId ? { business_id: businessId } : {})
  }), "adset_status_history");
  const changes = rows.map(readActivity).filter(Boolean);
  if (changes.some((item) => !item.id || !Number.isFinite(item.at))) {
    const error = new Error("Meta trả về lịch sử thay đổi trạng thái thiếu ID hoặc thời gian.");
    await logEvent("meta.failed", error.message, { operation: "adset_status_history" });
    throw error;
  }
  return changes;
}

function lastResume(changes, id) {
  // An unrecognized destination is treated as a possible activation.
  const times = changes.filter((item) => item.id === id && item.to !== "PAUSED").map((item) => item.at);
  return times.length ? Math.max(...times) : NaN;
}

async function fetchBaselineMetrics(settings, today) {
  const range = { since: offsetDateString(today, -7), until: offsetDateString(today, -1) };
  const rows = await insights(settings, range, "message_cost_baseline", {
    level: "adset", time_increment: "1", fields: "adset_id,date_start,spend,actions"
  });
  return buildBaselines(rows.map((item) => ({ ...readMetrics(item), id: item.adset_id, date: item.date_start })),
    settings.rules.messageStartCost);
}

function budgetContext(catalog, candidate, ledger, cycleCount, cycleId) {
  let runningBudget = 0;
  let activeSiblings = 0;
  const sharedCampaigns = new Set();
  const used = Object.values(ledger || {}).filter((entry) => entry.result !== "cancelled");
  const unavailable = new Set(used.filter((entry) => ["pending", "unknown", "succeeded", "dryrun"].includes(entry.result))
    .map((entry) => entry.adSetId));
  for (const row of catalog?.values() || []) {
    if (row.id !== candidate.id && unavailable.has(row.id)) continue;
    if (effectiveStatus(row) !== "ACTIVE" || effectiveStatus(row.campaign) !== "ACTIVE") continue;
    if (row.id !== candidate.id && String(row.campaign?.id) === candidate.campaignId) activeSiblings += 1;
    if (Number(row.campaign?.daily_budget) > 0) {
      if (!sharedCampaigns.has(row.campaign.id)) {
        sharedCampaigns.add(row.campaign.id);
        runningBudget += Number(row.campaign.daily_budget);
      }
    } else if (!Number(row.campaign?.lifetime_budget) && !Number(row.lifetime_budget)) {
      runningBudget += Number(row.daily_budget) || 0;
    }
  }
  return {
    activeSiblings,
    runningBudget: catalog ? runningBudget : NaN,
    cycleCount: Math.max(cycleCount, used.filter((entry) => entry.cycleId === cycleId).length),
    dailyCount: used.length,
    pausedBudget: used.reduce((total, entry) => total + entry.dailyBudget, 0)
  };
}

function combineResumeAt(localRecord, metaAt) {
  const times = [Date.parse(localRecord?.at), metaAt].filter(Number.isFinite);
  return times.length ? Math.max(...times) : NaN;
}

async function evaluateAutomation(adSets, hourly, baselines, plan, errors) {
  const { settings } = plan;
  const actions = [];
  const matches = new Map();
  const candidates = [];
  const suggestions = { scale: [], pause: [], burningCampaigns: [] };
  const observed = {};
  let limitNotice = null;
  let cycleCount = 0;
  const simulated = [];

  if (settings.operationMode !== "view") {
    for (const adSet of adSets) {
      const context = {
        now: plan.now,
        hour: plan.hour,
        todaySpend: plan.todaySpend?.get(adSet.id) ?? (plan.todaySpend ? 0 : NaN),
        resumedAt: combineResumeAt(plan.store.resumedAdSets[adSet.id], lastResume(plan.activities || [], adSet.id))
      };
      const rules = evaluateRules(adSet, hourly?.get(adSet.id), baselines?.get(adSet.id), settings, context).matches;
      if (!isRunning(adSet)) continue;
      if (!rules.length) continue;
      const pausing = rules.filter(shouldConsiderPause);
      for (const rule of pausing) {
        const key = confirmationKey(adSet.id, rule.ruleKey);
        observed[key] = nextConfirmation(plan.store.ruleConfirmations[key], plan);
      }
      candidates.push({ adSet, rules, pausing, context });
    }
  }

  if (plan.scheduler) {
    await updateStore((store) => currentOperation(store, plan) ? {
      ruleConfirmations: observed
    } : {});
  }

  for (const candidate of candidates.sort((a, b) => b.adSet.spend - a.adSet.spend || a.adSet.id.localeCompare(b.adSet.id))) {
    const { adSet, rules, pausing, context } = candidate;
    const pausingRule = pausing.find((rule) => observed[confirmationKey(adSet.id, rule.ruleKey)]?.count >= CONFIRMATIONS_REQUIRED)
      || pausing[0];
    let outcome;
    let blocks = [];
    if (pausingRule) {
      const current = await getStore();
      const key = confirmationKey(adSet.id, pausingRule.ruleKey);
      const confirmations = (plan.scheduler ? current.ruleConfirmations[key] : plan.store.ruleConfirmations[key])?.count || 0;
      const ledger = { ...current.dailyPauseLedger[plan.dayKey], ...Object.fromEntries(simulated.map((item) => [item.id, item])) };
      blocks = pauseBlocks(adSet, settings, {
        ...budgetContext(plan.catalog, adSet, ledger, cycleCount, plan.lockId),
        ...context, tag: current.campaignTags[adSet.campaignId], confirmations
      });

      if (plan.scheduler && ["auto", "dryrun"].includes(settings.operationMode) && currentOperation(current, plan)) {
        if (!plan.activities) blocks.push("activityUnknown");
        if (!blocks.length && !errors.some(isAuthError)) {
          outcome = await optionalTask(() => tryAutomaticPause(adSet, pausingRule, plan, cycleCount, simulated), errors, null);
          blocks = outcome?.blocks || [];
          if (outcome?.result === "dryrun") simulated.push(outcome);
          if (["succeeded", "dryrun", "unknown", "failed"].includes(outcome?.result)) cycleCount += 1;
        }
        if (blocks.some((reason) => LIMIT_REASONS.includes(reason))) {
          if (!limitNotice) limitNotice = new Set();
          for (const reason of blocks.filter((key) => LIMIT_REASONS.includes(key))) limitNotice.add(reason);
        }
      }

      suggestions.pause.push({ id: adSet.id, name: adSet.name, reason: pausingRule.reason });
    }
    const blockedReason = describeBlocks(blocks);
    matches.set(adSet.id, {
      tone: rules[0].severity === "red" ? "risk" : "warn",
      reason: [rules[0].reason, blockedReason].filter(Boolean).join(" "),
      matchedRules: rules.map((rule) => rule.ruleKey)
    });
    for (const rule of rules) {
      const metrics = rule.metrics;
      actions.push({
        at: outcome?.at || new Date().toISOString(), accountId: settings.adAccountId,
        adSetId: adSet.id, adSetName: adSet.name, campaignName: adSet.campaignName,
        cpa: metrics.cpa, costPerMessageStart: metrics.costPerMessageStart,
        spend: metrics.spend, purchaseValue: metrics.purchaseValue,
        purchases: metrics.purchases, messageStarts: metrics.messageStarts,
        autoPaused: outcome?.result === "succeeded" && rule === pausingRule,
        actionType: rule.actionType, ruleKey: rule.ruleKey, severity: rule.severity,
        reason: rule === pausingRule ? [rule.reason, blockedReason].filter(Boolean).join(" ") : rule.reason
      });
    }
  }
  suggestions.pause = suggestions.pause.slice(0, 5);
  return { actions, matches, suggestions, limitNotice: [...(limitNotice || [])] };
}

function confirmationKey(adSetId, ruleKey) {
  return adSetId + "/" + ruleKey;
}

async function getAdSetForWrite(settings, id, context) {
  return graphRequest(settings, graphUrl(settings, validId(id), { fields: WRITE_FIELDS }), context);
}

function currentDayKey(plan) {
  return plan.settings.adAccountId + "/" + accountClock(plan.timeZone).date;
}

async function tryAutomaticPause(adSet, rule, plan, cycleCount, simulated) {
  const id = validId(adSet.id);
  if (adSetsBeingChanged.has(id)) return { blocks: ["Ad set đang được xử lý."] };
  adSetsBeingChanged.add(id);
  try {
    // Check the whole account immediately before acting. This includes ad sets
    // with no insights and notices budget or status edits made outside Chrome.
    const catalog = await fetchAdSetStatuses(plan.settings);
    const since = Date.now() - plan.settings.guardrails.resumeGraceHours * HOUR_MS;
    const activities = await readStatusChanges(plan.settings, id, since, plan.businessId);
    const details = await getAdSetForWrite(plan.settings, id, "check_before_pause");
    const latest = decorateStatuses([adSet], new Map([[id, details]]))[0];
    if (String(details.account_id) !== plan.settings.adAccountId || !isRunning(latest)
      || details.configured_status !== "ACTIVE" || latest.campaignId !== adSet.campaignId
      || !catalog.has(id) || effectiveStatus(catalog.get(id)) !== "ACTIVE") {
      await logEvent("automation.skipped", "Bỏ qua pause vì trạng thái hoặc campaign đã thay đổi.", { adSetId: id });
      return { blocks: ["Meta vừa đổi trạng thái hoặc campaign."] };
    }
    const dispatchedAt = new Date().toISOString();
    const dayKey = currentDayKey(plan);
    if (dayKey !== plan.dayKey) return { blocks: ["Đã sang ngày mới của tài khoản."] };
    if (Date.now() - plan.now > LOCK_MAX_AGE) return { blocks: ["Dữ liệu của chu kỳ đã quá hạn."] };
    const isDryrun = plan.settings.operationMode === "dryrun";
    const entry = operationEntry("pause", latest, rule, plan, dispatchedAt);
    let blocks = [];
    let reserved = false;
    await updateStore((store) => {
      if (!currentOperation(store, plan) || dayKey !== currentDayKey(plan) || Date.now() - plan.now > LOCK_MAX_AGE) return {};
      const resumed = combineResumeAt(store.resumedAdSets[id], lastResume(activities, id));
      if (Number.isFinite(resumed) && Date.now() - resumed < store.settings.guardrails.resumeGraceHours * HOUR_MS) {
        blocks = ["resumed"];
        return { ruleConfirmations: withoutAdSetConfirmations(store.ruleConfirmations, id) };
      }
      const day = store.dailyPauseLedger[dayKey] || {};
      if (Object.values(day).some((item) => item.adSetId === id && ["pending", "unknown"].includes(item.result))) {
        blocks = ["Lần ghi trước chưa xác minh được kết quả."];
        return {};
      }
      const ledger = { ...day, ...Object.fromEntries(simulated.map((item) => [item.id, item])) };
      blocks = pauseBlocks(latest, store.settings, {
        ...budgetContext(catalog, latest, ledger, cycleCount, plan.lockId), now: Date.now(),
        confirmations: store.ruleConfirmations[confirmationKey(id, rule.ruleKey)]?.count || 0,
        tag: store.campaignTags[latest.campaignId]
      });
      if (blocks.length) return {};
      reserved = true;
      if (isDryrun) {
        entry.result = "dryrun";
        return {
          operationHistory: saveOperation(store.operationHistory, entry),
          logs: appendEntries([createLog("automation.dryrun",
            "SẼ pause " + latest.name + " vì rule " + rule.ruleKey + ".", { operationId: entry.id })], store.logs)
        };
      }
      const retained = Object.fromEntries(Object.entries(store.dailyPauseLedger).filter(([key]) =>
        key.split("/").at(-1) >= offsetDateString(dayKey.split("/").at(-1), -1)));
      return {
        dailyPauseLedger: { ...retained, [dayKey]: { ...day, [entry.id]: ledgerEntry(entry) } },
        operationHistory: saveOperation(store.operationHistory, entry)
      };
    });
    if (!reserved) return { blocks };
    if (isDryrun) return entry;
    return await completePause(entry, plan, details, dayKey, id);
  } finally {
    adSetsBeingChanged.delete(id);
  }
}

function withoutAdSetConfirmations(confirmations, id) {
  return Object.fromEntries(Object.entries(confirmations).filter(([key]) => !key.startsWith(id + "/")));
}

function operationEntry(type, adSet, rule, plan, at) {
  return {
    id: crypto.randomUUID(), type, at, day: accountClock(plan.timeZone, new Date(at)).date,
    accountId: plan.settings.adAccountId, adSetId: adSet.id, adSetName: adSet.name,
    campaignId: adSet.campaignId, campaignName: adSet.campaignName, ruleKey: rule.ruleKey,
    thresholds: rule.thresholds, metrics: snapshotMetrics(rule.metrics),
    before: type === "pause" ? "ACTIVE" : "PAUSED",
    intendedStatus: type === "pause" ? "PAUSED" : "ACTIVE", after: null,
    result: "pending", api: null, dailyBudget: adSet.dailyBudget || 0, cycleId: plan.lockId || null
  };
}

function snapshotMetrics(metrics) {
  return Object.fromEntries(["spend", "purchases", "messageStarts", "purchaseValue", "cpa", "costPerMessageStart",
    "roas", "ctr", "cpm", "baselineCost", "baselineDays"].filter((key) => Object.hasOwn(metrics, key))
    .map((key) => [key, metrics[key]]));
}

function saveOperation(history, entry) {
  const index = history.findIndex((record) => record.id === entry.id);
  if (index === -1) return [entry, ...history].slice(0, 1000);
  return history.map((record) => record.id === entry.id ? entry : record);
}

function ledgerEntry(entry) {
  return { adSetId: entry.adSetId, dailyBudget: entry.dailyBudget, result: entry.result, cycleId: entry.cycleId };
}

async function writeMetaStatus(plan, entry, validate = () => true) {
  const store = await getStore();
  if (!currentOperation(store, plan, "auto") || !validate(store)) return { result: "cancelled", api: null };
  // Do not await anything between the last local authorization check and starting fetch.
  try {
    const payload = await graphRequest(plan.settings, graphUrl(plan.settings, entry.adSetId), entry.type + "_adset", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: new URLSearchParams({ status: entry.intendedStatus })
    });
    if (payload.success === true) return { result: "succeeded", api: { success: true } };
    const error = new Error("Meta chưa xác nhận đổi trạng thái ad set.");
    await logEvent("meta.failed", error.message, { operationId: entry.id, adSetId: entry.adSetId });
    return { result: "unknown", api: { success: false }, error };
  } catch (error) {
    return {
      result: error.code || (error.httpStatus >= 400 && error.httpStatus < 500) ? "failed" : "unknown",
      api: { success: false, code: error.code ?? null, subcode: error.subcode ?? null, httpStatus: error.httpStatus ?? null },
      error
    };
  }
}

async function completePause(entry, plan, before, dayKey, id) {
  const outcome = await writeMetaStatus(plan, entry, () =>
    dayKey === currentDayKey(plan) && Date.now() - plan.now <= LOCK_MAX_AGE);
  const confirmedAt = new Date().toISOString();
  Object.assign(entry, { result: outcome.result, api: outcome.api, confirmedAt });
  let mark = null;
  if (outcome.result === "succeeded") {
    let evidence = null;
    try {
      const paused = await getAdSetForWrite(plan.settings, id, "verify_after_pause");
      const timestamp = Date.parse(paused.updated_time);
      if (String(paused.account_id) === plan.settings.adAccountId && paused.configured_status === "PAUSED"
        && effectiveStatus(paused) === "PAUSED" && Number.isFinite(timestamp)
        && timestamp !== Date.parse(before.updated_time)
        && timestamp >= Date.parse(entry.at) - 1000 && timestamp <= Date.parse(confirmedAt) + 1000) {
        evidence = paused.updated_time;
      }
    } catch (error) {
      // The POST succeeded. Keep the audit record, but do not authorize restoration.
      plan.errors.push(error);
    }
    entry.after = "PAUSED";
    entry.pauseUpdatedTime = evidence;
    mark = { at: confirmedAt, ruleKey: entry.ruleKey, accountId: entry.accountId, operationId: entry.id,
      pauseUpdatedTime: evidence };
  }
  await updateStore((store) => ({
    operationHistory: saveOperation(store.operationHistory, entry),
    dailyPauseLedger: { ...store.dailyPauseLedger,
      [dayKey]: { ...store.dailyPauseLedger[dayKey], [entry.id]: ledgerEntry(entry) } },
    ...(mark ? {
      pauseRecords: { ...store.pauseRecords, [id]: mark },
      changeHistory: appendEntries([createChangeHistoryEntry("auto_pause", "Extension tự động pause ad set",
        { adSetId: id, ruleKey: entry.ruleKey, operationId: entry.id })], store.changeHistory)
    } : {})
  }));
  if (outcome.error) plan.errors.push(outcome.error);
  return entry;
}

function verifyPauseOwnership(events, id, pause) {
  const observed = events.filter((event) => event.id === id).sort((a, b) => b.at - a.at);
  const latest = observed[0];
  return Boolean(latest && latest.at === Date.parse(pause.pauseUpdatedTime)
    && latest.from === "ACTIVE" && latest.to === "PAUSED"
    && latest.actorId && latest.applicationId && observed[1]?.at !== latest.at);
}

async function restoreAdSet(id, operationId, undo) {
  id = validId(id);
  if (adSetsBeingChanged.has(id)) throw new Error("Ad set đang được xử lý.");
  adSetsBeingChanged.add(id);
  try {
    const store = await getStore();
    const settings = store.settings;
    if (settings.operationMode !== "auto") throw new Error("Chọn chế độ Tự động để bật lại ad set.");
    const pause = store.pauseRecords[id];
    const original = store.operationHistory.find((record) => record.id === pause?.operationId);
    if (!original || !pause.pauseUpdatedTime || pause.accountId !== settings.adAccountId
      || original.type !== "pause" || original.result !== "succeeded" || original.id !== operationId) {
      throw new Error("Không xác minh được ad set đang bị pause bởi extension.");
    }
    const deadline = Date.parse(pause.at) + UNDO_WINDOW_MS;
    if (undo && Date.now() >= deadline) throw new Error("Đã quá 30 phút để hoàn tác. Dùng Bật lại trên dòng ad set.");
    const plan = {
      settings, epoch: store.automationEpoch, generation: emergencyGeneration, timeZone: store.accountTimeZone
    };
    const account = await graphRequest(settings, graphUrl(settings, accountPath(settings), {
      fields: "business{id}"
    }), "account_business");
    const events = await readStatusChanges(settings, id, Date.parse(pause.pauseUpdatedTime) - 1000, account.business?.id);
    const details = await getAdSetForWrite(settings, id, "check_before_resume");
    if (!verifyPauseOwnership(events, id, pause) || String(details.account_id) !== settings.adAccountId
      || details.configured_status !== "PAUSED" || effectiveStatus(details) !== "PAUSED"
      || Date.parse(details.updated_time) !== Date.parse(pause.pauseUpdatedTime)
      || String(details.campaign?.id) !== original.campaignId || effectiveStatus(details.campaign) !== "ACTIVE") {
      throw new Error("Trạng thái hoặc lịch sử Meta đã thay đổi. Không thể xác minh quyền bật lại của extension.");
    }
    const latest = decorateStatuses([{ id, name: original.adSetName, campaignId: original.campaignId,
      campaignName: original.campaignName }], new Map([[id, details]]))[0];
    const entry = operationEntry(undo ? "undo" : "resume", latest, {
      ruleKey: original.ruleKey, thresholds: original.thresholds, metrics: original.metrics
    }, plan, new Date().toISOString());
    entry.sourceOperationId = original.id;
    const eligible = (current) => current.pauseRecords[id]?.operationId === original.id
      && !current.pauseRecords[id]?.restorePending && (!undo || Date.now() < deadline);
    let reserved = false;
    await updateStore((current) => {
      if (!currentOperation(current, plan, "auto") || !eligible(current)) return {};
      reserved = true;
      return {
        operationHistory: saveOperation(current.operationHistory, entry),
        pauseRecords: { ...current.pauseRecords, [id]: { ...pause, restorePending: entry.id } }
      };
    });
    if (!reserved) throw new Error("Thao tác đã hết hạn hoặc chế độ đã thay đổi.");
    const outcome = await writeMetaStatus(plan, entry, (current) =>
      current.pauseRecords[id]?.restorePending === entry.id && (!undo || Date.now() < deadline));
    entry.result = outcome.result;
    entry.api = outcome.api;
    entry.confirmedAt = new Date().toISOString();
    entry.after = outcome.result === "succeeded" ? "ACTIVE" : null;
    await updateStore((current) => {
      const pauseRecords = { ...current.pauseRecords };
      if (pauseRecords[id]?.restorePending === entry.id) {
        if (entry.result === "succeeded") delete pauseRecords[id];
        else if (["cancelled", "failed"].includes(entry.result)) pauseRecords[id] = pause;
      }
      return {
        operationHistory: saveOperation(current.operationHistory, entry), pauseRecords,
        ...(entry.result === "succeeded" ? {
          resumedAdSets: { ...current.resumedAdSets, [id]: { at: entry.confirmedAt, accountId: entry.accountId } },
          ruleConfirmations: withoutAdSetConfirmations(current.ruleConfirmations, id),
          snapshots: current.snapshots.map((row) => row.id === id
            ? { ...row, status: "ACTIVE", tone: "good", extensionPausedAt: null, pauseOperationId: null, matchedRules: [] }
            : row),
          changeHistory: appendEntries([createChangeHistoryEntry(entry.type, undo ? "Đã hoàn tác pause" : "Đã bật lại ad set",
            { adSetId: id, operationId: entry.id, sourceOperationId: original.id })], current.changeHistory)
        } : {})
      };
    });
    if (outcome.error) throw outcome.error;
    if (entry.result !== "succeeded") throw new Error("Thao tác đã bị hủy.");
    return { success: true };
  } finally {
    adSetsBeingChanged.delete(id);
  }
}
