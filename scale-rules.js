(function attachScaleRules(scope) {
  const BUDGET_FIELDS = ["daily_budget", "lifetime_budget"];
  const WHITELIST_TAG = "không scale";
  const HOLD_MS = 24 * 3600000;
  const REPORT_TTL = 20 * 60000;

  function budgetOf(item) {
    if (!item || item.is_budget_schedule_enabled === true) return null;
    const values = BUDGET_FIELDS.map((field) => {
      const raw = item[field];
      if (raw == null || raw === "") return 0;
      const amount = Number(raw);
      return Number.isSafeInteger(amount) && amount >= 0 && /^\d+$/.test(String(raw)) ? amount : NaN;
    });
    if (!values.every(Number.isFinite)) return null;
    const positive = values.filter((amount) => amount > 0);
    if (!positive.length) return { field: null, amount: 0 };
    if (positive.length > 1) return null;
    const index = values.indexOf(positive[0]);
    return { field: BUDGET_FIELDS[index], amount: values[index] };
  }

  function increaseBudget(amount, percent) {
    if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isFinite(percent) || percent <= 0 || percent > 20) return null;
    const requested = Math.floor(amount * (1 + percent / 100));
    return Number.isSafeInteger(requested) && requested > amount && (requested - amount) * 5 <= amount ? requested : null;
  }

  function positiveNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : null;
  }

  function performanceFor(dates, byDay, fullPeriod, config, margin) {
    const frequency = positiveNumber(fullPeriod?.frequency);
    const target = config.safetyFactor * 100 / margin;
    if (frequency === null || frequency >= config.maxFrequency || dates.length !== config.days) return null;
    if (dates.some((date) => !byDay.has(date))) return null;
    const rows = dates.map((date) => byDay.get(date));
    const totals = rows.reduce((sum, day) => ({
      orders: sum.orders + day.orders, revenue: sum.revenue + day.revenue, spend: sum.spend + day.spend
    }), { orders: 0, revenue: 0, spend: 0 });
    const roas = totals.spend > 0 ? totals.revenue / totals.spend : null;
    if (totals.orders < config.minOrders || roas === null || roas <= target) return null;
    let stableDays = 0;
    for (const day of rows.slice().reverse()) {
      if (!(day.orders > 0 && day.spend > 0 && day.revenue / day.spend > target)) break;
      stableDays += 1;
    }
    return stableDays >= config.stableDays ? { ...totals, roas, frequency, stableDays, target } : null;
  }

  function matchesIncident(target, item) {
    if (target.level === "adset" && item.adSetId) return String(item.adSetId) === target.id;
    if (item.campaignId) return String(item.campaignId) === target.campaignId;
    return true;
  }

  function hasIncident(target, monitor, adSets) {
    if (!monitor || monitor.tokenIssue) return true;
    if (Object.values(monitor.creative?.flags || {}).some((item) => matchesIncident(target, item))) return true;
    if (Object.values(monitor.creative?.fatigue || {}).some((item) => !item.cleared && matchesIncident(target, item))) return true;
    return Object.entries(monitor.health?.active || {}).some(([key, item]) => {
      if (key.startsWith("account/")) return true;
      if (key.startsWith("adset/")) {
        const id = key.slice(6);
        if (target.level === "adset") return id === target.id;
        const campaignId = item.campaignId || adSets?.get(id)?.campaign?.id;
        return !campaignId || String(campaignId) === target.campaignId;
      }
      return matchesIncident(target, item);
    });
  }

  function scaleTagBlocked(store, candidate) {
    return String(store.campaignTags[candidate.campaignId] || "").trim().toLocaleLowerCase("vi-VN") === WHITELIST_TAG;
  }

  scope.AdsCommanderScale = { budgetOf, increaseBudget, performanceFor, hasIncident, scaleTagBlocked, HOLD_MS, REPORT_TTL };
})(typeof self === "object" ? self : globalThis);
