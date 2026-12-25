(function attachAdsCommander(globalScope) {
  const SETTINGS_VERSION = 2;
  const OPERATION_MODES = {
    view: "Chỉ xem",
    alert: "Cảnh báo",
    dryrun: "Dry-run",
    auto: "Tự động"
  };
  const DEFAULT_GUARDRAILS = {
    minAgeHours: 24,
    resumeGraceHours: 6,
    firstHourMinSpend: 100000,
    maxPerCycle: 3,
    maxPerDay: 10,
    maxBudgetPercent: 50,
    exemptTags: ["test", "scale"]
  };

  const API_VERSION = "v27.0";
  const REPORT_WINDOWS = ["today", "yesterday", "last_3d", "last_7d", "custom"];
  const RULE_WINDOWS = ["today", "yesterday", "last_3d", "last_7d"];
  const REPORT_SLOTS = [
    { id: "morning", label: "Sáng", time: "09:00" },
    { id: "midday", label: "Trưa", time: "13:00" },
    { id: "evening", label: "Tối", time: "21:00" }
  ];

  const DEFAULT_SETTINGS = {
    accessToken: "",
    adAccountId: "",
    apiVersion: API_VERSION,
    settingsVersion: SETTINGS_VERSION,
    operationMode: "alert",
    operationModeNeedsReview: false,
    guardrails: DEFAULT_GUARDRAILS,
    ruleWindow: "today",
    ruleHours: 3,
    telegramCooldownHours: 3,
    reportWindow: "today",
    customStartDate: "",
    customEndDate: "",
    currency: "VND",
    averageOrderValue: 0,
    profitMarginPercent: 30,
    notificationsEnabled: false,
    historyEnabled: false,
    creativeMonitoringEnabled: false,
    accountHealthEnabled: false,
    crmEnabled: false,
    crmRoasSource: "pixel",
    crmCpaEnabled: false,
    crmCpaSource: "pixel",
    crmCpaThreshold: 200000,
    scaleEnabled: false,
    scale: {
      days: 3, stableDays: 3, minOrders: 3, safetyFactor: 1.2, maxFrequency: 3, source: "pixel"
    },
    monitoring: {
      assessmentDays: 3, minFrequency: 3, dropPercent: 25, minSpend: 100000,
      minImpressions: 1000, minBaselineDays: 3, lowCapRemainingPercent: 15
    },
    selectedMetrics: ["spend", "messageStarts", "costPerMessageStart", "purchases", "cpa", "roas"],
    telegramBotToken: "",
    telegramChatId: "",
    telegramAlertsEnabled: false,
    telegramSummaryEnabled: false,
    automation: {
      scaleBudgetPercent: 20
    },
    rules: {
      cpa3h: {
        enabled: false,
        threshold: 200000,
        actionType: "pause_adset"
      },
      spendNoPurchase: {
        enabled: false,
        conversionMetric: "purchase",
        spendThreshold: 200000,
        actionType: "pause_adset"
      },
      roasLow: {
        enabled: false,
        threshold: 1,
        minSpend: 150000,
        actionType: "pause_adset"
      },
      ctrLowCpmHigh: {
        enabled: false,
        ctrThreshold: 1,
        cpmThreshold: 120000,
        minSpend: 100000,
        actionType: "pause_adset"
      },
      messageStartCost: {
        enabled: false,
        threshold: 80000,
        warningIncreasePercent: 20,
        baselineMinDays: 3,
        baselineMinSpend: 100000,
        minSpend: 100000,
        actionType: "pause_adset"
      }
    }
  };

  function normalizeSettings(input) {
    const source = input || {};
    const settings = { ...DEFAULT_SETTINGS, ...source };
    const currentSchema = source.settingsVersion === SETTINGS_VERSION;
    settings.operationMode = currentSchema && Object.hasOwn(OPERATION_MODES, source.operationMode)
      ? source.operationMode : "alert";
    settings.operationModeNeedsReview = currentSchema
      ? source.operationModeNeedsReview === true : source.autoPause === true;
    settings.settingsVersion = SETTINGS_VERSION;
    settings.guardrails = normalizeGuardrails(source.guardrails);
    delete settings.autoPause;
    delete settings.googleSheetsEnabled;
    delete settings.googleSheetsWebhookUrl;
    delete settings.googleSheetsSyncKey;
    settings.notificationsEnabled = Boolean(settings.notificationsEnabled);
    settings.historyEnabled = source.historyEnabled === true;
    settings.creativeMonitoringEnabled = source.creativeMonitoringEnabled === true;
    settings.accountHealthEnabled = source.accountHealthEnabled === true;
    settings.crmEnabled = source.crmEnabled === true;
    settings.crmRoasSource = source.crmRoasSource === "crm" ? "crm" : "pixel";
    settings.crmCpaEnabled = source.crmCpaEnabled === true;
    settings.crmCpaSource = source.crmCpaSource === "crm" ? "crm" : "pixel";
    settings.crmCpaThreshold = clampNumber(source.crmCpaThreshold, 1, 1000000000, 200000);
    settings.scaleEnabled = source.scaleEnabled === true;
    const scale = source.scale || {};
    const scaleDays = Math.round(clampNumber(scale.days, 1, 30, 3));
    settings.scale = {
      days: scaleDays,
      stableDays: Math.round(clampNumber(scale.stableDays, 1, scaleDays, Math.min(3, scaleDays))),
      minOrders: Math.round(clampNumber(scale.minOrders, 1, 1000000, 3)),
      safetyFactor: clampNumber(scale.safetyFactor, 1, 10, 1.2),
      maxFrequency: clampNumber(scale.maxFrequency, 1, 100, 3),
      source: scale.source === "crm" ? "crm" : "pixel"
    };
    settings.monitoring = normalizeMonitoring(source.monitoring);
    Object.assign(settings, normalizeViewState(settings));
    settings.ruleWindow = RULE_WINDOWS.includes(source.ruleWindow) ? source.ruleWindow : "today";
    settings.ruleHours = Math.round(clampNumber(source.ruleHours, 1, 24, 3));
    settings.telegramCooldownHours = clampNumber(source.telegramCooldownHours, 1, 168, 3);
    const version = String(source.apiVersion || "").trim();
    settings.apiVersion = /^v\d+\.\d+$/.test(version) && version !== "v19.0" ? version : API_VERSION;
    settings.accessToken = String(source.accessToken || "").trim();
    settings.adAccountId = String(source.adAccountId || "").trim().replace(/^act_/, "");
    settings.selectedMetrics = Array.isArray(settings.selectedMetrics) && settings.selectedMetrics.length
      ? settings.selectedMetrics
      : DEFAULT_SETTINGS.selectedMetrics.slice();
    settings.telegramBotToken = settings.telegramBotToken || "";
    settings.telegramChatId = settings.telegramChatId || "";
    settings.telegramAlertsEnabled = Boolean(settings.telegramAlertsEnabled);
    settings.telegramSummaryEnabled = Boolean(settings.telegramSummaryEnabled);
    settings.averageOrderValue = Math.max(0, Number(settings.averageOrderValue || 0));
    settings.profitMarginPercent = clampNumber(settings.profitMarginPercent, 1, 100, 30);
    settings.reportSlots = normalizeReportSlots(source.reportSlots, source.reportTimes);
    delete settings.reportTimes;
    const automation = source.automation || {};
    settings.automation = {
      scaleBudgetPercent: clampNumber(automation.scaleBudgetPercent ?? automation.reduceBudgetPercent, 1, 90, 20)
    };
    const rules = { ...source.rules };
    if (!rules.cpa3h && source.cpaThreshold) {
      rules.cpa3h = { threshold: source.cpaThreshold };
    }
    if (!rules.spendNoPurchase && source.spendThreshold) {
      rules.spendNoPurchase = { spendThreshold: source.spendThreshold };
    }
    settings.rules = normalizeRules(rules);
    delete settings.cpaThreshold;
    delete settings.spendThreshold;
    return settings;
  }

  function normalizeMonitoring(input) {
    const values = input || {};
    const defaults = DEFAULT_SETTINGS.monitoring;
    const field = (key, min, max) => clampNumber(values[key], min, max, defaults[key]);
    return {
      assessmentDays: Math.round(field("assessmentDays", 1, 30)),
      minFrequency: field("minFrequency", 1, 100),
      dropPercent: field("dropPercent", 1, 100),
      minSpend: Math.round(field("minSpend", 1, 1000000000)),
      minImpressions: Math.round(field("minImpressions", 1, 10000000)),
      minBaselineDays: Math.round(field("minBaselineDays", 1, 7)),
      lowCapRemainingPercent: field("lowCapRemainingPercent", 1, 100)
    };
  }

  function normalizeGuardrails(input = {}) {
    const source = input || {};
    const range = (key, min, max) => Math.round(clampNumber(source[key], min, max, DEFAULT_GUARDRAILS[key]));
    const tags = Array.isArray(source.exemptTags) ? source.exemptTags
      : source.exemptTags == null ? DEFAULT_GUARDRAILS.exemptTags : String(source.exemptTags).split(",");
    return {
      minAgeHours: range("minAgeHours", 1, 720),
      resumeGraceHours: range("resumeGraceHours", 1, 168),
      firstHourMinSpend: range("firstHourMinSpend", 1, 1000000000),
      maxPerCycle: range("maxPerCycle", 1, 100),
      maxPerDay: range("maxPerDay", 1, 500),
      maxBudgetPercent: range("maxBudgetPercent", 1, 100),
      exemptTags: [...new Set(tags.map((tag) => String(tag).trim().toLocaleLowerCase("vi-VN")).filter(Boolean))]
    };
  }

  function normalizeViewState(input = {}) {
    return {
      reportWindow: REPORT_WINDOWS.includes(input.reportWindow) ? input.reportWindow : "today",
      customStartDate: String(input.customStartDate || ""),
      customEndDate: String(input.customEndDate || "")
    };
  }

  function defaultStore() {
    return {
      settings: normalizeSettings({}),
      snapshots: [],
      crmAlerts: [],
      scaleReport: null,
      scaleLedger: {},
      campaigns: [],
      comparisons: {
        current: null,
        previous: null,
        deltas: null
      },
      demographics: [],
      placements: [],
      topCampaignInsights: {
        worstCostPerMessage: null,
        bestCpa: null,
        goodPurchaseLowMessage: null
      },
      funnel: null,
      profitEstimate: null,
      trend: [],
      actions: [],
      logs: [],
      changeHistory: [],
      campaignTags: {},
      suggestions: {
        scale: [],
        pause: [],
        burningCampaigns: []
      },
      summary: emptySummary(),
      historyStatus: null,
      monitoringStatus: null,
      monitoringView: null,
      lastSyncAt: null,
      lastSuccessfulSyncAt: null,
      lastSyncStatus: "idle",
      scheduledSummarySlots: {},
      telegramReportProgress: {},
      taskDismissals: {},
      taskAdSets: {},
      telegramAlertState: {},
      pauseRecords: {},
      automationEpoch: 0,
      ruleConfirmations: {},
      operationHistory: [],
      dailyPauseLedger: {},
      resumedAdSets: {},
      budgetLimitNotice: null,
      ruleMatches: {},
      accountTimeZone: null,
      syncIssue: null,
      reportIssue: null,
      reportContext: null,
      deliveryIssues: {},
          syncLock: null
    };
  }

  function emptySummary() {
    return {
      totalSpend: 0,
      totalPurchases: 0,
      totalMessageStarts: 0,
      averageCpa: null,
      averageMessageStartCost: null,
      purchaseValue: 0,
      roas: 0,
      riskCount: 0,
      warnCount: 0,
      healthyCount: 0
    };
  }

  function accountClock(timeZone, date = new Date()) {
    const options = {
      timeZone: timeZone || undefined,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    };
    let formatter;
    try {
      formatter = new Intl.DateTimeFormat("en-CA", options);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      formatter = new Intl.DateTimeFormat("en-CA", { ...options, timeZone: undefined });
    }
    const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
    return {
      date: `${parts.year}-${parts.month}-${parts.day}`,
      hour: Number(parts.hour),
      minute: Number(parts.minute),
      timeZone: formatter.resolvedOptions().timeZone
    };
  }

  function offsetDateString(dateKey, days) {
    // Calendar arithmetic on a date label, independent of browser time zone and DST.
    const date = new Date(`${dateKey}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }

  function validDateKey(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value)
      && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
      && offsetDateString(value, 0) === value;
  }

  function buildTimeRange(preset, customStartDate, customEndDate, timeZone, now = new Date()) {
    const end = accountClock(timeZone, now).date;
    if (preset === "custom") {
      if (!validDateKey(customStartDate) || !validDateKey(customEndDate) || customStartDate > customEndDate) {
        throw new Error("Chọn ngày bắt đầu và ngày kết thúc hợp lệ.");
      }
      return { since: customStartDate, until: customEndDate };
    }
    if (preset === "yesterday") {
      const yesterday = offsetDateString(end, -1);
      return { since: yesterday, until: yesterday };
    }
    const offsets = { last_3d: -2, last_7d: -6, last_30d: -29 };
    return { since: offsetDateString(end, offsets[preset] || 0), until: end };
  }

  function buildPreviousTimeRange({ since, until }) {
    const days = (Date.parse(until) - Date.parse(since)) / 86400000 + 1;
    return { since: offsetDateString(since, -days), until: offsetDateString(since, -1) };
  }

  function recentHourBuckets(timeZone, hours, now = new Date()) {
    // Hourly Insights exposes hour buckets, so include the current partial hour.
    const buckets = new Set();
    for (let offset = hours - 1; offset >= 0; offset -= 1) {
      const clock = accountClock(timeZone, new Date(now.getTime() - offset * 3600000));
      buckets.add(`${clock.date}/${clock.hour}`);
    }
    return buckets;
  }

  function costPerResult(spend, results) {
    return Number(results) > 0 ? roundMoney(spend / results) : null;
  }

  function isRunning(adSet) {
    return adSet.status === "ACTIVE" && adSet.campaignStatus === "ACTIVE";
  }

  function numberValue(value) {
    const number = Number(value || 0);
    return Number.isFinite(number) ? number : 0;
  }

  function roundMoney(value) {
    return Math.round(numberValue(value));
  }

  function clampNumber(value, min, max, fallback) {
    const number = numberValue(value || fallback);
    return Math.min(max, Math.max(min, number));
  }

  function validReportTime(value) {
    return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  }

  function normalizeReportSlots(input, legacy) {
    const slots = Array.isArray(input) ? input : null;
    const values = Array.isArray(legacy) ? legacy : String(legacy || "").split(",");
    const migrated = [...new Set(values.map((value) => String(value).trim()).filter(validReportTime))].sort();
    return REPORT_SLOTS.map(({ id, time }, index) => {
      const saved = slots?.find((item) => item?.id === id);
      return {
        id, time: validReportTime(saved?.time) ? saved.time : (!slots && migrated[index]) || time,
        enabled: slots ? saved?.enabled === true : (!migrated.length || index < migrated.length)
      };
    });
  }

  function normalizeRules(input) {
    const rules = Object.assign({}, DEFAULT_SETTINGS.rules, input || {});
    rules.cpa3h = Object.assign({}, DEFAULT_SETTINGS.rules.cpa3h, rules.cpa3h || {});
    rules.cpa3h.enabled = Boolean(rules.cpa3h.enabled);
    rules.cpa3h.threshold = Math.max(1, numberValue(rules.cpa3h.threshold || DEFAULT_SETTINGS.rules.cpa3h.threshold));
    rules.cpa3h.actionType = rules.cpa3h.actionType || DEFAULT_SETTINGS.rules.cpa3h.actionType;

    rules.spendNoPurchase = Object.assign({}, DEFAULT_SETTINGS.rules.spendNoPurchase, rules.spendNoPurchase || {});
    rules.spendNoPurchase.enabled = Boolean(rules.spendNoPurchase.enabled);
    rules.spendNoPurchase.conversionMetric = rules.spendNoPurchase.conversionMetric === "messageStart" ? "messageStart" : "purchase";
    rules.spendNoPurchase.spendThreshold = Math.max(1, numberValue(rules.spendNoPurchase.spendThreshold || DEFAULT_SETTINGS.rules.spendNoPurchase.spendThreshold));
    rules.spendNoPurchase.actionType = rules.spendNoPurchase.actionType || DEFAULT_SETTINGS.rules.spendNoPurchase.actionType;

    rules.roasLow = Object.assign({}, DEFAULT_SETTINGS.rules.roasLow, rules.roasLow || {});
    rules.roasLow.enabled = Boolean(rules.roasLow.enabled);
    rules.roasLow.threshold = Math.max(0.01, numberValue(rules.roasLow.threshold || DEFAULT_SETTINGS.rules.roasLow.threshold));
    rules.roasLow.minSpend = Math.max(1, numberValue(rules.roasLow.minSpend || DEFAULT_SETTINGS.rules.roasLow.minSpend));
    rules.roasLow.actionType = rules.roasLow.actionType || DEFAULT_SETTINGS.rules.roasLow.actionType;

    rules.ctrLowCpmHigh = Object.assign({}, DEFAULT_SETTINGS.rules.ctrLowCpmHigh, rules.ctrLowCpmHigh || {});
    rules.ctrLowCpmHigh.enabled = Boolean(rules.ctrLowCpmHigh.enabled);
    rules.ctrLowCpmHigh.ctrThreshold = Math.max(0.01, numberValue(rules.ctrLowCpmHigh.ctrThreshold || DEFAULT_SETTINGS.rules.ctrLowCpmHigh.ctrThreshold));
    rules.ctrLowCpmHigh.cpmThreshold = Math.max(1, numberValue(rules.ctrLowCpmHigh.cpmThreshold || DEFAULT_SETTINGS.rules.ctrLowCpmHigh.cpmThreshold));
    rules.ctrLowCpmHigh.minSpend = Math.max(1, numberValue(rules.ctrLowCpmHigh.minSpend || DEFAULT_SETTINGS.rules.ctrLowCpmHigh.minSpend));
    rules.ctrLowCpmHigh.actionType = rules.ctrLowCpmHigh.actionType || DEFAULT_SETTINGS.rules.ctrLowCpmHigh.actionType;

    rules.messageStartCost = Object.assign({}, DEFAULT_SETTINGS.rules.messageStartCost, rules.messageStartCost || {});
    rules.messageStartCost.enabled = Boolean(rules.messageStartCost.enabled);
    rules.messageStartCost.threshold = Math.max(1, numberValue(rules.messageStartCost.threshold || DEFAULT_SETTINGS.rules.messageStartCost.threshold));
    rules.messageStartCost.warningIncreasePercent = clampNumber(
      rules.messageStartCost.warningIncreasePercent,
      1,
      500,
      DEFAULT_SETTINGS.rules.messageStartCost.warningIncreasePercent
    );
    rules.messageStartCost.baselineMinDays = Math.round(clampNumber(rules.messageStartCost.baselineMinDays, 1, 7, 3));
    rules.messageStartCost.baselineMinSpend = Math.max(1, numberValue(rules.messageStartCost.baselineMinSpend));
    rules.messageStartCost.minSpend = Math.max(1, numberValue(rules.messageStartCost.minSpend || DEFAULT_SETTINGS.rules.messageStartCost.minSpend));
    rules.messageStartCost.actionType = rules.messageStartCost.actionType || DEFAULT_SETTINGS.rules.messageStartCost.actionType;
    return rules;
  }

  function messageStartActionTypes() {
    return [
      "onsite_conversion.messaging_conversation_started_7d",
      "onsite_conversion.messaging_conversation_started",
      "omni_messaging_conversation_started_7d",
      "omni_messaging_conversation_started",
      "messaging_conversation_started_7d",
      "messaging_conversation_started"
    ];
  }

  function purchaseActionTypes() {
    return [
      "purchase",
      "omni_purchase",
      "offsite_conversion.fb_pixel_purchase",
      "onsite_web_purchase",
      "web_in_store_purchase"
    ];
  }

  function extractPurchaseCount(actions) {
    return extractCanonicalPurchaseMetric(actions);
  }

  function extractPurchaseValue(actions) {
    return extractCanonicalPurchaseMetric(actions);
  }

  function extractCanonicalPurchaseMetric(actions) {
    const items = Array.isArray(actions) ? actions : [];
    for (const type of purchaseActionTypes()) {
      const match = items.find((item) => item.action_type === type);
      if (match) {
        return numberValue(match.value);
      }
    }
    return 0;
  }

  function extractMessageStartCount(actions) {
    const items = Array.isArray(actions) ? actions : [];
    for (const type of messageStartActionTypes()) {
      const match = items.find((item) => item.action_type === type);
      if (match) {
        return numberValue(match.value);
      }
    }
    return 0;
  }

  function getAdSetTone(adSet) {
    return adSet.tone || (isRunning(adSet) ? "good" : "inactive");
  }

  function summarize(adSets) {
    const summary = emptySummary();
    adSets.forEach((item) => {
      summary.totalSpend += numberValue(item.spend);
      summary.totalPurchases += numberValue(item.purchases);
      summary.totalMessageStarts += numberValue(item.messageStarts);
      summary.purchaseValue += numberValue(item.purchaseValue);
      const tone = getAdSetTone(item);
      if (tone === "risk") summary.riskCount += 1;
      else if (tone === "warn") summary.warnCount += 1;
      else if (tone === "good") summary.healthyCount += 1;
    });
    summary.averageCpa = costPerResult(summary.totalSpend, summary.totalPurchases);
    summary.averageMessageStartCost = costPerResult(summary.totalSpend, summary.totalMessageStarts);
    summary.roas = summary.totalSpend > 0 ? Number((summary.purchaseValue / summary.totalSpend).toFixed(2)) : 0;
    summary.totalSpend = roundMoney(summary.totalSpend);
    summary.purchaseValue = roundMoney(summary.purchaseValue);
    return summary;
  }

  function aggregateCampaigns(adSets) {
    const map = new Map();
    adSets.forEach((item) => {
      const key = item.campaignId || `unknown:${item.id}`;
      if (!map.has(key)) {
        map.set(key, {
          id: item.campaignId || "",
          name: item.campaignName || "Campaign chưa rõ",
          status: item.campaignStatus || "UNKNOWN",
          spend: 0,
          messageStarts: 0,
          purchases: 0,
          purchaseValue: 0,
          adSetCount: 0,
          riskCount: 0
        });
      }
      const target = map.get(key);
      target.spend += numberValue(item.spend);
      target.messageStarts += numberValue(item.messageStarts);
      target.purchases += numberValue(item.purchases);
      target.purchaseValue += numberValue(item.purchaseValue);
      target.adSetCount += 1;
      if (item.tone === "risk") target.riskCount += 1;
    });
    return Array.from(map.values()).map((item) => {
      item.spend = roundMoney(item.spend);
      item.purchaseValue = roundMoney(item.purchaseValue);
      item.costPerMessageStart = costPerResult(item.spend, item.messageStarts);
      item.cpa = costPerResult(item.spend, item.purchases);
      item.roas = item.spend > 0 ? Number((item.purchaseValue / item.spend).toFixed(2)) : 0;
      return item;
    }).sort((a, b) => b.spend - a.spend);
  }

  function formatMoney(value, currencyCode) {
    if (value == null) return "—";
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: currencyCode || "VND",
      maximumFractionDigits: 0
    }).format(numberValue(value));
  }

  function formatDateTime(value, timeZone) {
    if (!value) {
      return "Chưa có";
    }
    return new Intl.DateTimeFormat("vi-VN", {
      dateStyle: "short",
      timeStyle: "short",
      timeZone: timeZone || undefined
    }).format(new Date(value));
  }

  function formatDate(value) {
    if (!value) {
      return "";
    }
    return new Intl.DateTimeFormat("vi-VN", {
      dateStyle: "short",
      timeZone: "UTC"
    }).format(new Date(`${value}T00:00:00Z`));
  }

  function truncate(text, maxLength) {
    const value = String(text || "");
    if (value.length <= maxLength) {
      return value;
    }
    return `${value.slice(0, maxLength - 1)}…`;
  }

  globalScope.AdsCommanderShared = {
    DEFAULT_SETTINGS,
    API_VERSION,
    SETTINGS_VERSION,
    REPORT_SLOTS,
    validReportTime,
    OPERATION_MODES,
    normalizeViewState,
    accountClock,
    offsetDateString,
    buildPreviousTimeRange,
    recentHourBuckets,
    costPerResult,
    isRunning,
    defaultStore,
    normalizeSettings,
    buildTimeRange,
    extractPurchaseCount,
    extractPurchaseValue,
    getAdSetTone,
    summarize,
    aggregateCampaigns,
    formatMoney,
    formatDateTime,
    formatDate,
    truncate,
    numberValue,
    roundMoney,
    extractMessageStartCount
  };
})(typeof self !== "undefined" ? self : window);
