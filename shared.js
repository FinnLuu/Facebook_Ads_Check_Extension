(function attachAdsCommander(globalScope) {
  const DEFAULT_SETTINGS = {
    accessToken: "",
    adAccountId: "",
    apiVersion: "v19.0",
    cpaThreshold: 200000,
    spendThreshold: 100000,
    autoPause: true,
    reportWindow: "today",
    customStartDate: "",
    customEndDate: "",
    currency: "VND",
    notificationsEnabled: false,
    selectedMetrics: ["spend", "purchases", "cpa", "roas", "ctr", "cpc"],
    telegramBotToken: "",
    telegramChatId: "",
    telegramAlertsEnabled: false,
    telegramSummaryEnabled: false,
    reportTimes: ["09:00"],
    automation: {
      reduceBudgetPercent: 20
    },
    rules: {
      cpa3h: {
        enabled: false,
        threshold: 200000,
        actionType: "pause_adset"
      },
      spendNoPurchase: {
        enabled: true,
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
      }
    }
  };

  function normalizeSettings(input) {
    const settings = Object.assign({}, DEFAULT_SETTINGS, input || {});
    settings.cpaThreshold = Math.max(1, Number(settings.cpaThreshold || DEFAULT_SETTINGS.cpaThreshold));
    settings.spendThreshold = Math.max(1, Number(settings.spendThreshold || DEFAULT_SETTINGS.spendThreshold));
    settings.autoPause = Boolean(settings.autoPause);
    settings.notificationsEnabled = Boolean(settings.notificationsEnabled);
    settings.reportWindow = settings.reportWindow || "today";
    settings.apiVersion = settings.apiVersion || "v19.0";
    settings.customStartDate = settings.customStartDate || "";
    settings.customEndDate = settings.customEndDate || "";
    settings.selectedMetrics = Array.isArray(settings.selectedMetrics) && settings.selectedMetrics.length
      ? settings.selectedMetrics
      : DEFAULT_SETTINGS.selectedMetrics.slice();
    settings.telegramBotToken = settings.telegramBotToken || "";
    settings.telegramChatId = settings.telegramChatId || "";
    settings.telegramAlertsEnabled = Boolean(settings.telegramAlertsEnabled);
    settings.telegramSummaryEnabled = Boolean(settings.telegramSummaryEnabled);
    settings.reportTimes = normalizeReportTimes(settings.reportTimes);
    settings.automation = Object.assign({}, DEFAULT_SETTINGS.automation, settings.automation || {});
    settings.automation.reduceBudgetPercent = clampNumber(settings.automation.reduceBudgetPercent, 1, 90, DEFAULT_SETTINGS.automation.reduceBudgetPercent);
    settings.rules = normalizeRules(settings.rules);
    return settings;
  }

  function defaultStore() {
    return {
      settings: normalizeSettings({}),
      snapshots: [],
      campaigns: [],
      trend: [],
      actions: [],
      logs: [],
      suggestions: {
        scale: [],
        pause: [],
        burningCampaigns: []
      },
      summary: emptySummary(),
      lastSyncAt: null,
      lastSyncStatus: "idle",
      lastScheduledSummarySlot: null
    };
  }

  function emptySummary() {
    return {
      totalSpend: 0,
      totalPurchases: 0,
      averageCpa: 0,
      purchaseValue: 0,
      roas: 0,
      riskCount: 0,
      warnCount: 0,
      healthyCount: 0
    };
  }

  function buildTimeRange(preset, customStartDate, customEndDate) {
    const now = new Date();
    const end = toDateString(now);
    if (preset === "custom" && customStartDate && customEndDate) {
      return { since: customStartDate, until: customEndDate };
    }
    if (preset === "last_3d") {
      return { since: offsetDateString(now, -2), until: end };
    }
    if (preset === "last_7d") {
      return { since: offsetDateString(now, -6), until: end };
    }
    if (preset === "yesterday") {
      const value = offsetDateString(now, -1);
      return { since: value, until: value };
    }
    return { since: end, until: end };
  }

  function toDateString(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function offsetDateString(baseDate, offsetDays) {
    const date = new Date(baseDate);
    date.setDate(date.getDate() + offsetDays);
    return toDateString(date);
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

  function normalizeReportTimes(value) {
    const items = Array.isArray(value) ? value : String(value || "").split(",");
    const result = items
      .map((item) => String(item).trim())
      .filter(Boolean)
      .filter((item) => /^\d{2}:\d{2}$/.test(item));
    return result.length ? result : DEFAULT_SETTINGS.reportTimes.slice();
  }

  function normalizeRules(input) {
    const rules = Object.assign({}, DEFAULT_SETTINGS.rules, input || {});
    rules.cpa3h = Object.assign({}, DEFAULT_SETTINGS.rules.cpa3h, rules.cpa3h || {});
    rules.cpa3h.enabled = Boolean(rules.cpa3h.enabled);
    rules.cpa3h.threshold = Math.max(1, numberValue(rules.cpa3h.threshold || DEFAULT_SETTINGS.rules.cpa3h.threshold));
    rules.cpa3h.actionType = rules.cpa3h.actionType || DEFAULT_SETTINGS.rules.cpa3h.actionType;

    rules.spendNoPurchase = Object.assign({}, DEFAULT_SETTINGS.rules.spendNoPurchase, rules.spendNoPurchase || {});
    rules.spendNoPurchase.enabled = Boolean(rules.spendNoPurchase.enabled);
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
    return rules;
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

  function getAdSetTone(adSet, settings) {
    const spend = numberValue(adSet.spend);
    const purchases = numberValue(adSet.purchases);
    const cpa = numberValue(adSet.cpa);
    const threshold = numberValue(settings.cpaThreshold);
    const spendThreshold = numberValue(settings.spendThreshold);
    const effectiveCpa = purchases > 0 ? cpa : spend;

    if (spend >= spendThreshold && effectiveCpa > threshold) {
      return "risk";
    }
    if (cpa > threshold * 0.75) {
      return "warn";
    }
    return "good";
  }

  function evaluateAdSet(adSet, settings) {
    const spend = numberValue(adSet.spend);
    const purchases = numberValue(adSet.purchases);
    const cpa = numberValue(adSet.cpa);
    const spendThreshold = numberValue(settings.spendThreshold);
    const cpaThreshold = numberValue(settings.cpaThreshold);
    const effectiveCpa = purchases > 0 ? cpa : spend;

    if (spend < spendThreshold) {
      return {
        shouldAlert: false,
        tone: "good",
        reason: "Chi tiêu chưa vượt ngưỡng đánh giá."
      };
    }

    if (effectiveCpa > cpaThreshold) {
      return {
        shouldAlert: true,
        tone: "risk",
        reason: purchases === 0
          ? "Spend đã vượt ngưỡng CPA cho phép nhưng chưa có purchase."
          : "CPA purchase vượt ngưỡng cho phép."
      };
    }

    if (purchases > 0 && cpa > cpaThreshold * 0.75) {
      return {
        shouldAlert: false,
        tone: "warn",
        reason: "CPA đang tiến gần ngưỡng rủi ro."
      };
    }

    return {
      shouldAlert: false,
      tone: "good",
      reason: "Ad set đang trong vùng an toàn."
    };
  }

  function summarize(adSets, settings) {
    const summary = emptySummary();
    adSets.forEach((item) => {
      summary.totalSpend += numberValue(item.spend);
      summary.totalPurchases += numberValue(item.purchases);
      summary.purchaseValue += numberValue(item.purchaseValue);
      const tone = getAdSetTone(item, settings);
      if (tone === "risk") {
        summary.riskCount += 1;
      } else if (tone === "warn") {
        summary.warnCount += 1;
      } else {
        summary.healthyCount += 1;
      }
    });
    summary.averageCpa = summary.totalPurchases > 0 ? roundMoney(summary.totalSpend / summary.totalPurchases) : roundMoney(summary.totalSpend);
    summary.roas = summary.totalSpend > 0 ? Number((summary.purchaseValue / summary.totalSpend).toFixed(2)) : 0;
    summary.totalSpend = roundMoney(summary.totalSpend);
    summary.purchaseValue = roundMoney(summary.purchaseValue);
    return summary;
  }

  function aggregateCampaigns(adSets) {
    const map = new Map();
    adSets.forEach((item) => {
      const key = item.campaignName || "Unknown Campaign";
      if (!map.has(key)) {
        map.set(key, {
          name: key,
          spend: 0,
          purchases: 0,
          purchaseValue: 0,
          adSetCount: 0,
          riskCount: 0
        });
      }
      const target = map.get(key);
      target.spend += numberValue(item.spend);
      target.purchases += numberValue(item.purchases);
      target.purchaseValue += numberValue(item.purchaseValue);
      target.adSetCount += 1;
    });
    return Array.from(map.values()).map((item) => {
      item.spend = roundMoney(item.spend);
      item.purchaseValue = roundMoney(item.purchaseValue);
      item.cpa = item.purchases > 0 ? roundMoney(item.spend / item.purchases) : item.spend;
      item.roas = item.spend > 0 ? Number((item.purchaseValue / item.spend).toFixed(2)) : 0;
      return item;
    }).sort((a, b) => b.spend - a.spend);
  }

  function formatMoney(value, currencyCode) {
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: currencyCode || "VND",
      maximumFractionDigits: 0
    }).format(numberValue(value));
  }

  function formatDateTime(value) {
    if (!value) {
      return "Chưa có";
    }
    return new Intl.DateTimeFormat("vi-VN", {
      dateStyle: "short",
      timeStyle: "short"
    }).format(new Date(value));
  }

  function formatDate(value) {
    if (!value) {
      return "";
    }
    return new Intl.DateTimeFormat("vi-VN", {
      dateStyle: "short"
    }).format(new Date(value));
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
    defaultStore,
    normalizeSettings,
    buildTimeRange,
    extractPurchaseCount,
    extractPurchaseValue,
    getAdSetTone,
    evaluateAdSet,
    summarize,
    aggregateCampaigns,
    formatMoney,
    formatDateTime,
    formatDate,
    truncate,
    numberValue,
    roundMoney,
    normalizeReportTimes
  };
})(typeof self !== "undefined" ? self : window);
