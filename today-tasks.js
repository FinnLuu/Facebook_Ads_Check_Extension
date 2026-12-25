function taskAmount(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function taskAdSetObservations(statuses, ruleMatches, pauses, plan) {
  const ids = new Set([...ruleMatches.keys(), ...Object.keys(pauses)]);
  const result = {};
  for (const id of ids) {
    const item = statuses.get(id);
    if (!item) {
      if (pauses[id]?.accountId === plan.settings.adAccountId) result[id] = { status: "UNKNOWN", absent: true };
      continue;
    }
    const pause = pauses[id];
    const pausedNow = pause?.accountId === plan.settings.adAccountId && Date.parse(pause.at) >= plan.now;
    const observed = effectiveStatus(item);
    const updatedAt = Date.parse(pausedNow ? pause.pauseUpdatedTime : item.updated_time);
    result[id] = {
      status: pausedNow ? "PAUSED" : (["ACTIVE", "PAUSED", "UNKNOWN"].includes(observed) ? observed : "INACTIVE"),
      campaignStatus: effectiveStatus(item.campaign) === "ACTIVE" ? "ACTIVE" : "INACTIVE",
      updatedAt: Number.isFinite(updatedAt) ? new Date(updatedAt).toISOString() : null
    };
  }
  return result;
}

function localPauseItems(store) {
  const entries = new Map(store.operationHistory.filter((item) => item.type === "pause" && item.result === "succeeded")
    .map((item) => [item.id, item]));
  const snapshots = new Map(store.snapshots.map((item) => [item.id, item]));
  return Object.entries(store.pauseRecords).flatMap(([id, pause]) => {
    if (pause.accountId !== store.settings.adAccountId) return [];
    const entry = entries.get(pause.operationId);
    const snapshot = snapshots.get(id);
    const latest = store.taskAdSets[id];
    if (latest?.absent || (latest && latest.status !== "PAUSED" && latest.status !== "UNKNOWN")) return [];
    if (!latest && snapshot?.status === "ACTIVE" && Date.parse(store.lastSyncAt) >= Date.parse(pause.at)) return [];
    if (latest?.updatedAt && pause.pauseUpdatedTime && Date.parse(latest.updatedAt) !== Date.parse(pause.pauseUpdatedTime)) return [];
    return [{
      id, entry, pause, name: entry?.adSetName || snapshot?.name || "Ad set " + id,
      spend: taskAmount(entry?.metrics?.spend)
    }];
  });
}

function taskRows(store, { monitor, crmRows, yesterdayCampaigns, yesterdaySpend }, date, now = Date.now()) {
  const { settings } = store;
  if (!settings.adAccountId) return [];
  const money = (value) => formatMoney(value, settings.currency);
  const clean = (value) => redactText(String(value ?? ""), settings);
  const tasks = [];
  const add = (key, group, priority, object, reason, amount, action) => tasks.push({
    key, group, priority, object: clean(object), reason: clean(reason), amount: taskAmount(amount), action
  });
  if ([store.syncIssue, store.reportIssue].some((issue) => issue?.kind === "token") || monitor?.tokenIssue) {
    add("token", 0, "Gấp", "Tài khoản " + settings.adAccountId, "Token lỗi/hết hạn.", null, { type: "settings" });
  }
  const health = settings.accountHealthEnabled ? monitor?.health : null;
  for (const [key, issue] of Object.entries(health?.active || {})) {
    const amount = key === "account/payment" ? health.account?.balance
      : key === "account/cap" ? health.account?.spendCap
        : (issue.adSetId ? store.snapshots.find((row) => row.id === issue.adSetId)?.spend : null);
    const urgent = key.startsWith("account/") || issue.level === "red";
    add("health/" + key, key.startsWith("account/") ? 0 : 3, urgent ? "Gấp" : "Nên làm",
      issue.label, [issue.reason, amount != null ? "Số tiền liên quan " + money(amount) : null].filter(Boolean).join(" · ")
        || "Cảnh báo sức khỏe đang mở.", amount, { type: "details", section: "account-health-panel" });
  }

  const recentActions = new Map();
  const byId = new Map(store.snapshots.map((row) => [row.id, row]));
  for (const action of store.actions) {
    if (action.accountId !== settings.adAccountId || action.severity !== "red" || !action.adSetId
      || !["spendNoPurchase", "roasLow", "cpa3h", "messageStartCost"].includes(action.ruleKey)) continue;
    const match = store.ruleMatches[action.adSetId];
    if (match?.tone !== "risk" || !match.matchedRules?.includes(action.ruleKey) || !(action.spend > 0)) continue;
    if (!recentActions.has(action.adSetId)) recentActions.set(action.adSetId, action);
  }
  const pauses = localPauseItems(store);
  const pausedIds = new Set(pauses.map(({ id }) => id));
  for (const [id, action] of recentActions) {
    const latest = store.taskAdSets[id];
    if (pausedIds.has(id) || (latest ? latest.status !== "ACTIVE" || latest.campaignStatus !== "ACTIVE"
      : !isRunning(byId.get(id) || {}))) continue;
    add("spend/" + id, 1, "Gấp", action.adSetName || "Ad set " + id,
      action.reason + " · Chi tiêu trong kỳ rule " + money(action.spend), action.spend, { type: "details", section: "adset-block" });
  }

  for (const candidate of currentScaleReport(store, now)?.candidates || []) {
    const amount = (candidate.after - candidate.budget.amount) / (candidate.currencyOffset || 1);
    add("scale/" + candidate.level + "/" + candidate.id, 2, "Nên làm", candidate.name,
      "ROAS " + candidate.metrics.roas.toFixed(2) + " · " + candidate.metrics.orders + " đơn " + candidate.source
        + " · Ngân sách đề xuất tăng " + money(amount), amount, { type: "details", section: "scale-panel" });
  }
  for (const { id, entry, name, spend, pause } of pauses) {
    const resume = settings.operationMode === "auto" && entry && pause.pauseUpdatedTime && !pause.restorePending;
    add("pause/" + id, 3, "Nên làm", name,
      "Extension đã pause" + (spend == null ? "." : " · Chi tiêu lúc xét " + money(spend)), spend,
      resume ? { type: "resume", id, operationId: entry.id } : { type: "details", section: "operation-feed" });
  }

  if (settings.creativeMonitoringEnabled) {
    for (const [id, issue] of Object.entries(monitor?.creative?.flags || {})) {
      const spend = taskAmount(issue.spend);
      add("creative/" + id, 3, "Nên làm", issue.name || "Ad " + id,
        "Creative mệt · Frequency " + issue.frequency.toFixed(2) + " · giảm " + issue.drop.toFixed(1) + "%"
          + (spend == null ? "" : " · Chi tiêu " + money(spend)), spend,
        { type: "details", section: "creative-monitoring-panel" });
    }
  }
  if (settings.crmEnabled && crmRows) {
    const yesterday = offsetDateString(date, -1);
    const covered = new Set(crmRows.filter((row) => row.date === yesterday).map((row) => row.campaignId));
    const missing = [...yesterdayCampaigns.entries()].filter(([id, spend]) => spend > 0 && !covered.has(id));
    const knownSpend = missing.reduce((total, [, spend]) => total + spend, 0);
    const unknownCampaigns = !yesterdayCampaigns.size && !covered.size && yesterdaySpend > 0;
    if (missing.length || unknownCampaigns) {
      add("crm/" + yesterday, 3, "Nên làm", "CRM (nhập tay)",
        "Chưa nhập ngày " + yesterday + (missing.length ? " · " + missing.length + " campaign có chi tiêu" : "")
          + " · Chi tiêu " + money(unknownCampaigns ? yesterdaySpend : knownSpend), unknownCampaigns ? yesterdaySpend : knownSpend,
        { type: "details", section: "crm-panel" });
    }
  }
  const dismissed = store.taskDismissals[settings.adAccountId];
  const hidden = new Set(dismissed?.date === date ? dismissed.keys : []);
  return tasks.filter((task) => !hidden.has(task.key)).sort((left, right) =>
    left.group - right.group || (right.amount ?? -Infinity) - (left.amount ?? -Infinity) || left.key.localeCompare(right.key));
}

async function readTodayTasks(store, now = new Date(), input) {
  const timeZone = store.accountTimeZone;
  const date = accountClock(timeZone, now).date;
  const accountId = store.settings.adAccountId;
  if (!accountId) return { date, accountId: "", tasks: [] };
  const data = input || (await loadLocalReport(store, date, 1));
  const yesterday = offsetDateString(date, -1);
  return {
    date, accountId,
    dismissedKeys: store.taskDismissals[accountId]?.date === date ? store.taskDismissals[accountId].keys : [],
    tasks: taskRows(store, {
      monitor: data.monitor, crmRows: data.crmRows, yesterdayCampaigns: data.campaignSpend(yesterday),
      yesterdaySpend: data.day(yesterday)?.spend
    }, date, now.getTime())
  };
}

async function dismissTodayTask(message) {
  const store = await getStore();
  const accountId = store.settings.adAccountId;
  if (!accountId || message.accountId !== accountId || typeof message.key !== "string" || message.key.length > 160) {
    throw new Error("Việc hoặc tài khoản đã đổi. Hãy tải lại danh sách.");
  }
  const current = await readTodayTasks(store);
  if (message.date !== current.date) throw new Error("Đã sang ngày mới của tài khoản.");
  if (current.tasks.some((task) => task.key === message.key)) {
    await updateStore((latest) => {
      if (latest.settings.adAccountId !== accountId || accountClock(latest.accountTimeZone).date !== current.date) return {};
      const previous = latest.taskDismissals[accountId];
      const keys = previous?.date === current.date ? previous.keys : [];
      return { taskDismissals: { [accountId]: { date: current.date, keys: [...new Set([...keys, message.key])] } } };
    });
  }
  return readTodayTasks(await getStore());
}
