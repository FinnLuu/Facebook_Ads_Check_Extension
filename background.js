importScripts("shared.js");

const {
  defaultStore,
  normalizeSettings,
  buildTimeRange,
  extractPurchaseCount,
  extractPurchaseValue,
  getAdSetTone,
  summarize,
  aggregateCampaigns,
  formatMoney,
  roundMoney
} = self.AdsCommanderShared;

const STORE_KEY = "adsCommanderStore";
const ALARM_NAME = "adsCommanderSync";
const SYNC_EVERY_MINUTES = 5;

chrome.runtime.onInstalled.addListener(async () => {
  await ensureStore();
  await refreshAlarm();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureStore();
  await refreshAlarm();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) {
    return;
  }
  await runSyncCycle("scheduler");
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((payload) => sendResponse({ ok: true, data: payload }))
    .catch((error) => sendResponse({ ok: false, error: error.message || "Unexpected error" }));
  return true;
});

async function handleMessage(message) {
  const type = message && message.type;

  if (type === "get-state") {
    return await getStore();
  }

  if (type === "save-settings") {
    const store = await getStore();
    store.settings = normalizeSettings(message.payload);
    store.logs.unshift(createLog("settings.saved", "Đã lưu cấu hình extension."));
    store.logs = store.logs.slice(0, 200);
    await saveStore(store);
    await refreshAlarm();
    return store;
  }

  if (type === "run-sync") {
    return await runSyncCycle("manual");
  }

  if (type === "send-telegram-summary") {
    const store = await getStore();
    const result = await sendTelegramSummary(store, "manual");
    return { sent: result };
  }

  if (type === "open-dashboard") {
    const url = chrome.runtime.getURL("dashboard.html");
    await chrome.tabs.create({ url });
    return { opened: true };
  }

  if (type === "open-settings") {
    const url = chrome.runtime.getURL("settings.html");
    await chrome.tabs.create({ url });
    return { opened: true };
  }

  if (type === "pause-adset") {
    const store = await getStore();
    const result = await pauseAdSet(message.adSetId, store.settings);
    return { success: result };
  }

  if (type === "export-json") {
    return await getStore();
  }

  throw new Error("Unknown message type");
}

async function ensureStore() {
  const store = await getStore();
  if (!store || !store.settings) {
    await saveStore(defaultStore());
  }
}

async function getStore() {
  const stored = await chrome.storage.local.get(STORE_KEY);
  return Object.assign(defaultStore(), stored[STORE_KEY] || {});
}

async function saveStore(store) {
  await chrome.storage.local.set({ [STORE_KEY]: store });
}

async function refreshAlarm() {
  await chrome.alarms.clear(ALARM_NAME);
  chrome.alarms.create(ALARM_NAME, {
    periodInMinutes: SYNC_EVERY_MINUTES
  });
}

async function runSyncCycle(trigger) {
  const store = await getStore();
  const settings = normalizeSettings(store.settings);
  const summaryEnabled = settings.telegramSummaryEnabled === true && trigger === "scheduler";
  const alertEnabled = settings.telegramAlertsEnabled === true && trigger === "scheduler";

  if (!settings.accessToken || !settings.adAccountId) {
    store.lastSyncStatus = "needs_config";
    store.logs.unshift(createLog("sync.skipped", "Thiếu access token hoặc ad account ID."));
    store.logs = store.logs.slice(0, 200);
    await saveStore(store);
    return store;
  }

  store.lastSyncStatus = "running";
  await saveStore(store);

  try {
    const adSets = await fetchAdSets(settings);
    const campaignSummary = aggregateCampaigns(adSets);
    const trend = await fetchTrend(settings);
    const recentThreeHourStats = await fetchRecentThreeHourMetrics(settings);
    const summary = summarize(adSets, settings);
    const { actions, decoratedAdSets, suggestions } = await evaluateAutomation({
      adSets,
      settings,
      recentThreeHourStats,
      campaignSummary,
      allowSideEffects: trigger === "scheduler"
    });

    for (const action of actions) {
      await maybeNotify(settings, action);
      if (alertEnabled) {
        await maybeSendTelegramAlert(settings, action);
      }
    }

    store.settings = settings;
    store.snapshots = decoratedAdSets.sort((a, b) => b.spend - a.spend).slice(0, 100);
    store.campaigns = campaignSummary;
    store.trend = trend;
    store.summary = summary;
    store.suggestions = suggestions;
    store.lastSyncAt = new Date().toISOString();
    store.lastSyncStatus = "success";
    store.actions = [...actions, ...(store.actions || [])].slice(0, 200);
    store.logs.unshift(
      createLog(
        "sync.completed",
        `Đã đồng bộ ${adSets.length} ad set, phát hiện ${actions.length} trường hợp cần chú ý.`,
        { trigger }
      )
    );
    store.logs = store.logs.slice(0, 200);
    await saveStore(store);
    if (summaryEnabled && shouldSendScheduledSummary(store)) {
      const sent = await sendTelegramSummary(store, "scheduled");
      if (sent) {
        store.lastScheduledSummarySlot = buildCurrentSummarySlot();
        await saveStore(store);
      }
    }
    return store;
  } catch (error) {
    store.lastSyncStatus = "error";
    store.logs.unshift(createLog("sync.failed", error.message || "Đồng bộ thất bại.", { trigger }));
    store.logs = store.logs.slice(0, 200);
    await saveStore(store);
    throw error;
  }
}

async function fetchAdSets(settings) {
  const timeRange = buildTimeRange(settings.reportWindow, settings.customStartDate, settings.customEndDate);
  const params = new URLSearchParams({
    access_token: settings.accessToken,
    level: "adset",
    limit: "200",
    time_range: JSON.stringify(timeRange),
    fields: "campaign_id,campaign_name,adset_id,adset_name,spend,impressions,clicks,ctr,cpc,cpm,actions,action_values"
  });

  const url = `https://graph.facebook.com/${settings.apiVersion}/act_${settings.adAccountId}/insights?${params.toString()}`;
  const response = await fetch(url);
  const payload = await response.json();

  if (!response.ok || payload.error) {
    throw new Error(payload.error?.message || "Không lấy được dữ liệu từ Meta Graph API.");
  }

  const rows = payload.data || [];
  const ids = rows.map((item) => item.adset_id).filter(Boolean);
  const statusMap = await fetchAdSetStatuses(ids, settings);

  return rows.map((item) => {
    const statusInfo = statusMap.get(item.adset_id) || {};
    const spend = roundMoney(item.spend);
    const purchases = extractPurchaseCount(item.actions || []);
    const purchaseValue = roundMoney(extractPurchaseValue(item.action_values || []));
    return {
      id: item.adset_id,
      name: item.adset_name,
      campaignId: statusInfo.campaignId || item.campaign_id || "",
      campaignName: statusInfo.campaignName || item.campaign_name || "Unknown Campaign",
      spend,
      impressions: roundMoney(item.impressions),
      clicks: roundMoney(item.clicks),
      ctr: Number(item.ctr || 0),
      cpc: roundMoney(item.cpc),
      cpm: roundMoney(item.cpm),
      purchases,
      purchaseValue,
      cpa: purchases > 0 ? roundMoney(spend / purchases) : spend,
      roas: spend > 0 ? Number((purchaseValue / spend).toFixed(2)) : 0,
      status: statusInfo.status || "UNKNOWN",
      campaignStatus: statusInfo.campaignStatus || "UNKNOWN",
      dailyBudget: roundMoney(statusInfo.dailyBudget),
      lifetimeBudget: roundMoney(statusInfo.lifetimeBudget),
      campaignDailyBudget: roundMoney(statusInfo.campaignDailyBudget),
      campaignLifetimeBudget: roundMoney(statusInfo.campaignLifetimeBudget)
    };
  }).filter((item) => item.status === "ACTIVE" && item.campaignStatus === "ACTIVE");
}

async function fetchAdSetStatuses(ids, settings) {
  const map = new Map();
  if (!ids.length) {
    return map;
  }
  const chunkSize = 40;
  for (let index = 0; index < ids.length; index += chunkSize) {
    const batch = ids.slice(index, index + chunkSize);
    const params = new URLSearchParams({
      access_token: settings.accessToken,
      ids: batch.join(","),
      fields: "effective_status,daily_budget,lifetime_budget,campaign{id,name,effective_status,daily_budget,lifetime_budget}"
    });
    const response = await fetch(`https://graph.facebook.com/${settings.apiVersion}/?${params.toString()}`);
    const payload = await response.json();
    if (!response.ok || payload.error) {
      continue;
    }
    for (const [id, value] of Object.entries(payload)) {
      const status = Array.isArray(value.effective_status) ? value.effective_status[0] : value.effective_status;
      const campaignStatus = Array.isArray(value.campaign?.effective_status)
        ? value.campaign.effective_status[0]
        : value.campaign?.effective_status;
      map.set(id, {
        status: status || "UNKNOWN",
        campaignStatus: campaignStatus || "UNKNOWN",
        campaignId: value.campaign?.id || "",
        campaignName: value.campaign?.name || "",
        dailyBudget: value.daily_budget || 0,
        lifetimeBudget: value.lifetime_budget || 0,
        campaignDailyBudget: value.campaign?.daily_budget || 0,
        campaignLifetimeBudget: value.campaign?.lifetime_budget || 0
      });
    }
  }
  return map;
}

async function fetchTrend(settings) {
  const timeRange = buildTimeRange(settings.reportWindow, settings.customStartDate, settings.customEndDate);
  const params = new URLSearchParams({
    access_token: settings.accessToken,
    level: "account",
    time_range: JSON.stringify(timeRange),
    time_increment: "1",
    fields: "date_start,spend,actions,action_values"
  });
  const url = `https://graph.facebook.com/${settings.apiVersion}/act_${settings.adAccountId}/insights?${params.toString()}`;
  const response = await fetch(url);
  const payload = await response.json();
  if (!response.ok || payload.error) {
    return [];
  }
  return (payload.data || []).map((item) => {
    const spend = roundMoney(item.spend);
    const purchases = extractPurchaseCount(item.actions || []);
    const purchaseValue = roundMoney(extractPurchaseValue(item.action_values || []));
    return {
      date: item.date_start,
      spend,
      purchases,
      purchaseValue,
      cpa: purchases > 0 ? roundMoney(spend / purchases) : spend
    };
  });
}

async function fetchRecentThreeHourMetrics(settings) {
  const currentHour = new Date().getHours();
  const recentHours = new Set([
    currentHour,
    (currentHour + 23) % 24,
    (currentHour + 22) % 24
  ]);
  const params = new URLSearchParams({
    access_token: settings.accessToken,
    level: "adset",
    limit: "500",
    date_preset: "today",
    breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone",
    fields: "adset_id,spend,actions,action_values"
  });
  const url = `https://graph.facebook.com/${settings.apiVersion}/act_${settings.adAccountId}/insights?${params.toString()}`;
  const response = await fetch(url);
  const payload = await response.json();

  if (!response.ok || payload.error) {
    return new Map();
  }

  const map = new Map();
  for (const item of payload.data || []) {
    const adSetId = item.adset_id;
    const hourValue = item.hourly_stats_aggregated_by_advertiser_time_zone || "";
    if (!adSetId || !recentHours.has(parseHourWindow(hourValue))) {
      continue;
    }
    const current = map.get(adSetId) || {
      spend: 0,
      purchases: 0,
      purchaseValue: 0
    };
    current.spend += roundMoney(item.spend);
    current.purchases += extractPurchaseCount(item.actions || []);
    current.purchaseValue += roundMoney(extractPurchaseValue(item.action_values || []));
    map.set(adSetId, current);
  }

  for (const value of map.values()) {
    value.spend = roundMoney(value.spend);
    value.purchases = roundMoney(value.purchases);
    value.purchaseValue = roundMoney(value.purchaseValue);
    value.cpa = value.purchases > 0 ? roundMoney(value.spend / value.purchases) : value.spend;
    value.roas = value.spend > 0 ? Number((value.purchaseValue / value.spend).toFixed(2)) : 0;
  }
  return map;
}

async function evaluateAutomation({ adSets, settings, recentThreeHourStats, campaignSummary, allowSideEffects }) {
  const actions = [];
  const suggestions = {
    scale: [],
    pause: [],
    burningCampaigns: buildBurningCampaignSuggestions(campaignSummary)
  };

  const decoratedAdSets = [];
  for (const adSet of adSets) {
    const recent = recentThreeHourStats.get(adSet.id) || null;
    const matches = evaluateRulesForAdSet(adSet, recent, settings);
    let autoPaused = false;

    if (matches.length && allowSideEffects && settings.autoPause && matches.some((item) => item.actionType === "pause_adset")) {
      autoPaused = await pauseAdSet(adSet.id, settings);
    }

    if (matches.length) {
      const primaryMatch = matches[0];
      actions.push({
        at: new Date().toISOString(),
        adSetId: adSet.id,
        adSetName: adSet.name,
        campaignName: adSet.campaignName,
        cpa: recent?.cpa ?? adSet.cpa,
        spend: recent?.spend ?? adSet.spend,
        purchases: recent?.purchases ?? adSet.purchases,
        autoPaused,
        actionType: primaryMatch.actionType,
        ruleKey: primaryMatch.ruleKey,
        reason: primaryMatch.reason
      });
      suggestions.pause.push({
        id: adSet.id,
        name: adSet.name,
        reason: primaryMatch.reason
      });
    } else if (shouldSuggestScale(adSet)) {
      suggestions.scale.push({
        id: adSet.id,
        name: adSet.name,
        campaignName: adSet.campaignName,
        recommendedBudget: recommendDailyBudget(adSet, settings),
        reason: "ROAS tốt và đã có đủ purchase để cân nhắc tăng ngân sách."
      });
    }

    decoratedAdSets.push({
      ...adSet,
      tone: matches.length ? "risk" : getAdSetTone(adSet, settings),
      reason: matches[0]?.reason || "Ad set đang trong vùng an toàn.",
      recentSpend3h: recent?.spend || 0,
      recentPurchases3h: recent?.purchases || 0,
      recentCpa3h: recent?.cpa || 0,
      recentRoas3h: recent?.roas || 0,
      matchedRules: matches.map((item) => item.ruleKey)
    });
  }

  suggestions.scale = suggestions.scale.slice(0, 5);
  suggestions.pause = suggestions.pause.slice(0, 5);
  suggestions.burningCampaigns = suggestions.burningCampaigns.slice(0, 5);

  return { actions, decoratedAdSets, suggestions };
}

function evaluateRulesForAdSet(adSet, recent, settings) {
  const matches = [];
  const rules = settings.rules || {};

  if (rules.spendNoPurchase?.enabled && Number(adSet.purchases || 0) === 0 && Number(adSet.spend || 0) >= Number(rules.spendNoPurchase.spendThreshold || 0)) {
    matches.push({
      ruleKey: "spendNoPurchase",
      actionType: rules.spendNoPurchase.actionType || "pause_adset",
      reason: "Ad set đã tiêu vượt ngưỡng nhưng chưa có purchase."
    });
  }

  if (rules.roasLow?.enabled && Number(adSet.spend || 0) >= Number(rules.roasLow.minSpend || 0) && Number(adSet.roas || 0) < Number(rules.roasLow.threshold || 0)) {
    matches.push({
      ruleKey: "roasLow",
      actionType: rules.roasLow.actionType || "pause_adset",
      reason: "ROAS đang thấp hơn ngưỡng cho phép."
    });
  }

  if (
    rules.ctrLowCpmHigh?.enabled
    && Number(adSet.spend || 0) >= Number(rules.ctrLowCpmHigh.minSpend || 0)
    && Number(adSet.ctr || 0) < Number(rules.ctrLowCpmHigh.ctrThreshold || 0)
    && Number(adSet.cpm || 0) > Number(rules.ctrLowCpmHigh.cpmThreshold || 0)
  ) {
    matches.push({
      ruleKey: "ctrLowCpmHigh",
      actionType: rules.ctrLowCpmHigh.actionType || "pause_adset",
      reason: "CTR thấp trong khi CPM cao, cần kiểm tra creative hoặc audience."
    });
  }

  if (rules.cpa3h?.enabled && recent) {
    const effectiveCpa = Number(recent.purchases || 0) > 0 ? Number(recent.cpa || 0) : Number(recent.spend || 0);
    if (effectiveCpa >= Number(rules.cpa3h.threshold || 0)) {
      matches.push({
        ruleKey: "cpa3h",
        actionType: rules.cpa3h.actionType || "pause_adset",
        reason: "CPA 3 giờ gần nhất đã vượt ngưỡng cấu hình."
      });
    }
  }

  return matches;
}

function shouldSuggestScale(adSet) {
  return Number(adSet.purchases || 0) >= 2 && Number(adSet.roas || 0) >= 2 && Number(adSet.dailyBudget || 0) > 0;
}

function recommendDailyBudget(adSet, settings) {
  const currentBudget = Number(adSet.dailyBudget || 0);
  const percent = Number(settings.automation?.reduceBudgetPercent || 20);
  return roundMoney(currentBudget + (currentBudget * percent) / 100);
}

function buildBurningCampaignSuggestions(campaignSummary) {
  return (campaignSummary || [])
    .filter((campaign) => Number(campaign.spend || 0) >= 500000 && Number(campaign.roas || 0) < 1)
    .map((campaign) => ({
      name: campaign.name,
      spend: campaign.spend,
      roas: campaign.roas,
      reason: "Campaign tiêu tiền nhanh nhưng ROAS đang thấp."
    }));
}

function shouldSendScheduledSummary(store) {
  const slot = buildCurrentSummarySlot();
  if (!slot) {
    return false;
  }
  return store.lastScheduledSummarySlot !== slot;
}

function buildCurrentSummarySlot() {
  const now = new Date();
  const bucketMinute = Math.floor(now.getMinutes() / SYNC_EVERY_MINUTES) * SYNC_EVERY_MINUTES;
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(bucketMinute).padStart(2, "0")}`;
}

function parseHourWindow(value) {
  const match = String(value || "").match(/^(\d{1,2}):/);
  return match ? Number(match[1]) : -1;
}


async function pauseAdSet(adSetId, settings) {
  const response = await fetch(`https://graph.facebook.com/${settings.apiVersion}/${adSetId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"
    },
    body: new URLSearchParams({
      access_token: settings.accessToken,
      status: "PAUSED"
    }).toString()
  });

  const payload = await response.json();
  return Boolean(response.ok && payload.success);
}

async function maybeNotify(settings, action) {
  if (settings.notificationsEnabled !== true) {
    return;
  }
  await chrome.notifications.create({
    type: "basic",
    iconUrl: "assets/icon-128.png",
    title: action.autoPaused ? "Ads Commander: Ad set đã bị pause" : "Ads Commander: Cảnh báo CPA",
    message: `${action.adSetName} | CPA ${formatMoney(action.cpa, settings.currency)} | Spend ${formatMoney(action.spend, settings.currency)}`
  });
}

async function maybeSendTelegramAlert(settings, action) {
  if (settings.telegramAlertsEnabled !== true) {
    return false;
  }
  if (!settings.telegramBotToken || !settings.telegramChatId) {
    return false;
  }
  const text = [
    "Ads Commander Alert",
    `Ad set: ${action.adSetName}`,
    `Campaign: ${action.campaignName || "-"}`,
    `CPA: ${formatMoney(action.cpa, settings.currency)}`,
    `Spend: ${formatMoney(action.spend, settings.currency)}`,
    `Purchases: ${action.purchases}`,
    `Action: ${action.autoPaused ? "Da pause ad set" : "Canh bao"}`,
    `Note: ${action.reason}`
  ].join("\n");
  return await sendTelegramMessage(settings, text);
}

async function sendTelegramSummary(store, trigger) {
  const settings = store.settings || {};
  if (settings.telegramSummaryEnabled !== true && trigger !== "manual") {
    return false;
  }
  if (!settings.telegramBotToken || !settings.telegramChatId) {
    return false;
  }
  const summary = store.summary || {};
  const topRisk = (store.snapshots || [])
    .filter((item) => item.tone === "risk")
    .slice(0, 3)
    .map((item) => `- ${item.name}: CPA ${formatMoney(item.cpa, settings.currency)} | Spend ${formatMoney(item.spend, settings.currency)}`)
    .join("\n");
  const text = [
    "Ads Commander Summary",
    `Range: ${describeRange(settings)}`,
    `Trigger: ${trigger}`,
    `Spend: ${formatMoney(summary.totalSpend, settings.currency)}`,
    `Purchases: ${summary.totalPurchases || 0}`,
    `Average CPA: ${formatMoney(summary.averageCpa, settings.currency)}`,
    `ROAS: ${Number(summary.roas || 0).toFixed(2)}`,
    `Risk ad sets: ${summary.riskCount || 0}`,
    topRisk ? `Top risk:\n${topRisk}` : "Top risk:\n- Khong co ad set rui ro cao"
  ].join("\n");
  const sent = await sendTelegramMessage(settings, text);
  if (!sent) {
    store.logs.unshift(createLog("telegram.summary_failed", "Không gửi được báo cáo tổng quan Telegram."));
    store.logs = store.logs.slice(0, 200);
    await saveStore(store);
  }
  return sent;
}

function describeRange(settings) {
  if (settings.reportWindow === "custom" && settings.customStartDate && settings.customEndDate) {
    return `${settings.customStartDate} -> ${settings.customEndDate}`;
  }
  const labels = {
    today: "Hom nay",
    yesterday: "Hom qua",
    last_3d: "3 ngay gan nhat",
    last_7d: "7 ngay gan nhat",
    custom: "Tuy chinh"
  };
  return labels[settings.reportWindow] || settings.reportWindow;
}

async function sendTelegramMessage(settings, text) {
  const response = await fetch(`https://api.telegram.org/bot${settings.telegramBotToken}/sendMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      chat_id: settings.telegramChatId,
      text
    })
  });
  return response.ok;
}

function createLog(key, message, detail) {
  return {
    at: new Date().toISOString(),
    key,
    message,
    detail: detail || {}
  };
}
