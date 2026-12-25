const { API_VERSION, SETTINGS_VERSION, normalizeSettings, costPerResult } = window.AdsCommanderShared;
const { evaluateRules, pauseBlocks, describeBlocks, shouldConsiderPause } = window.AdsCommanderAutomation;
const MONITORING_FIELDS = ["assessmentDays", "minFrequency", "dropPercent", "minSpend", "minImpressions",
  "minBaselineDays", "lowCapRemainingPercent"];
const GUARDRAIL_FIELDS = ["minAgeHours", "resumeGraceHours", "firstHourMinSpend", "maxPerCycle", "maxPerDay", "maxBudgetPercent"];

const RULE_FIELDS = {
  cpa3h: {
    title: "CPA trong khung giờ gần nhất",
    fields: [["threshold", "Ngưỡng CPA (VND)", 1]]
  },
  spendNoPurchase: {
    title: "Chi tiêu vượt ngưỡng và chưa có chuyển đổi",
    fields: [["spendThreshold", "Ngưỡng chi tiêu (VND)", 1]]
  },
  roasLow: {
    title: "ROAS thấp",
    fields: [["threshold", "Ngưỡng ROAS", 0.01], ["minSpend", "Chi tiêu tối thiểu (VND)", 1]]
  },
  ctrLowCpmHigh: {
    title: "CTR thấp và CPM cao",
    fields: [["ctrThreshold", "Ngưỡng CTR (%)", 0.01], ["cpmThreshold", "Ngưỡng CPM (VND)", 1],
      ["minSpend", "Chi tiêu tối thiểu (VND)", 1]]
  },
  messageStartCost: {
    title: "Chi phí trên mỗi lượt bắt đầu chat",
    fields: [["threshold", "Ngưỡng chi phí (VND)", 1], ["minSpend", "Chi tiêu tối thiểu theo khung xét rule (VND)", 1],
      ["warningIncreasePercent", "Mức tăng cảnh báo vàng (%)", 1, 500],
      ["baselineMinDays", "Số ngày đủ dữ liệu baseline", 1, 7],
      ["baselineMinSpend", "Chi tiêu tối thiểu cho baseline và khung giờ (VND)", 1]]
  }
};

const METRICS = [
  { key: "spend", label: "Spend" },
  { key: "messageStarts", label: "Message Starts" },
  { key: "costPerMessageStart", label: "Cost / Msg Start" },
  { key: "purchases", label: "Purchase" },
  { key: "cpa", label: "CPA" },
  { key: "roas", label: "ROAS" },
  { key: "ctr", label: "CTR" },
  { key: "cpc", label: "CPC" },
  { key: "cpm", label: "CPM" },
  { key: "clicks", label: "Clicks" },
  { key: "impressions", label: "Impressions" },
  { key: "purchaseValue", label: "Purchase Value" }
];

document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  await refresh();
});

function bindEvents() {
  document.getElementById("open-dashboard").addEventListener("click", withErrors(async () => {
    await sendMessage({ type: "open-dashboard" });
  }));

  for (const slot of AdsCommanderShared.REPORT_SLOTS) {
    document.getElementById("test-report-" + slot.id).addEventListener("click", withErrors(async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const result = await sendMessage({ type: "send-telegram-summary", slot: slot.id });
        toast(result.sent ? "Đã gửi thử báo cáo " + slot.label.toLocaleLowerCase("vi-VN") + "." : "Chưa gửi được Telegram.");
      } finally {
        button.disabled = false;
      }
    }));
  }

  renderRuleFields();
  document.getElementById("settings-form").addEventListener("submit", withErrors(async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const selectedMetrics = Array.from(form.querySelectorAll('input[name="selectedMetrics"]:checked')).map((input) => input.value);
    await sendMessage({
      type: "save-settings",
      payload: {
        ...getSecretChanges(form),
        adAccountId: form.adAccountId.value.trim(),
        apiVersion: form.apiVersion.value.trim(),
        reportWindow: form.reportWindow.value,
        customStartDate: form.customStartDate.value,
        customEndDate: form.customEndDate.value,
        ruleWindow: form.ruleWindow.value,
        ruleHours: Number(form.ruleHours.value),
        telegramCooldownHours: Number(form.telegramCooldownHours.value),
        automation: { scaleBudgetPercent: Number(form.scaleBudgetPercent.value) },
        operationMode: form.operationMode.value,
        historyEnabled: form.historyEnabled.checked,
        creativeMonitoringEnabled: form.creativeMonitoringEnabled.checked,
        accountHealthEnabled: form.accountHealthEnabled.checked,
        crmEnabled: form.crmEnabled.checked,
        crmRoasSource: form.crmRoasSource.value,
        crmCpaEnabled: form.crmCpaEnabled.checked,
        crmCpaSource: form.crmCpaSource.value,
        crmCpaThreshold: Number(form.crmCpaThreshold.value),
        scaleEnabled: form.scaleEnabled.checked,
        scale: {
          days: Number(form.scaleDays.value), stableDays: Number(form.scaleStableDays.value),
          minOrders: Number(form.scaleMinOrders.value), safetyFactor: Number(form.scaleSafetyFactor.value),
          maxFrequency: Number(form.scaleMaxFrequency.value), source: form.scaleSource.value
        },
        monitoring: Object.fromEntries(MONITORING_FIELDS.map((key) => [key, Number(form.elements[key].value)])),
        guardrails: readGuardrails(form),
        notificationsEnabled: form.notificationsEnabled.checked,
        telegramChatId: form.telegramChatId.value.trim(),
        telegramAlertsEnabled: form.telegramAlertsEnabled.checked,
        telegramSummaryEnabled: form.telegramSummaryEnabled.checked,
        reportSlots: AdsCommanderShared.REPORT_SLOTS.map(({ id }) => ({
          id, enabled: form.elements["report-enabled-" + id].checked, time: form.elements["report-time-" + id].value
        })),
        averageOrderValue: Number(form.averageOrderValue.value || 0),
        profitMarginPercent: Number(form.profitMarginPercent.value || 30),
        rules: readRules(form),
        selectedMetrics
      }
    });
    await refresh();
    toast("Đã lưu cấu hình.");
  }));

  document.getElementById("rule-test-form").addEventListener("submit", runRuleTest);
}

async function refresh() {
  const store = await sendMessage({ type: "get-state" });
  const settings = store.settings || {};
  const form = document.getElementById("settings-form");
  setSecretPlaceholder(form, "accessToken", settings.hasAccessToken, settings.accessTokenHint);
  form.adAccountId.value = settings.adAccountId || "";
  form.apiVersion.value = settings.apiVersion || API_VERSION;
  form.reportWindow.value = settings.reportWindow || "today";
  form.customStartDate.value = settings.customStartDate || "";
  form.customEndDate.value = settings.customEndDate || "";
  form.ruleWindow.value = settings.ruleWindow;
  form.ruleHours.value = settings.ruleHours;
  form.telegramCooldownHours.value = settings.telegramCooldownHours;
  form.scaleBudgetPercent.value = Math.min(20, settings.automation.scaleBudgetPercent);
  form.operationMode.value = settings.operationModeNeedsReview ? "" : settings.operationMode;
  form.historyEnabled.checked = settings.historyEnabled;
  form.creativeMonitoringEnabled.checked = settings.creativeMonitoringEnabled;
  form.accountHealthEnabled.checked = settings.accountHealthEnabled;
  form.crmEnabled.checked = settings.crmEnabled;
  form.crmRoasSource.value = settings.crmRoasSource;
  form.crmCpaEnabled.checked = settings.crmCpaEnabled;
  form.crmCpaSource.value = settings.crmCpaSource;
  form.crmCpaThreshold.value = settings.crmCpaThreshold;
  form.scaleEnabled.checked = settings.scaleEnabled;
  form.scaleDays.value = settings.scale.days;
  form.scaleStableDays.value = settings.scale.stableDays;
  form.scaleMinOrders.value = settings.scale.minOrders;
  form.scaleSafetyFactor.value = settings.scale.safetyFactor;
  form.scaleMaxFrequency.value = settings.scale.maxFrequency;
  form.scaleSource.value = settings.scale.source;
  for (const key of MONITORING_FIELDS) form.elements[key].value = settings.monitoring[key];
  document.getElementById("operation-review").hidden = !settings.operationModeNeedsReview;
  for (const key of GUARDRAIL_FIELDS) form.elements[key].value = settings.guardrails[key];
  form.exemptTags.value = settings.guardrails.exemptTags.join(", ");
  form.notificationsEnabled.checked = Boolean(settings.notificationsEnabled);
  setSecretPlaceholder(form, "telegramBotToken", settings.hasTelegramBotToken, settings.telegramBotTokenHint);
  form.telegramChatId.value = settings.telegramChatId || "";
  form.telegramAlertsEnabled.checked = Boolean(settings.telegramAlertsEnabled);
  form.telegramSummaryEnabled.checked = Boolean(settings.telegramSummaryEnabled);
  for (const slot of settings.reportSlots) {
    form.elements["report-enabled-" + slot.id].checked = slot.enabled;
    form.elements["report-time-" + slot.id].value = slot.time;
  }
  form.averageOrderValue.value = settings.averageOrderValue || 0;
  form.profitMarginPercent.value = settings.profitMarginPercent || 30;
  for (const [key, config] of Object.entries(RULE_FIELDS)) {
    const rule = settings.rules[key];
    form.elements[key + ".enabled"].checked = rule.enabled;
    form.elements[key + ".actionType"].value = rule.actionType;
    if (key === "spendNoPurchase") form.elements["spendNoPurchase.conversionMetric"].value = rule.conversionMetric;
    for (const [field] of config.fields) form.elements[key + "." + field].value = rule[field];
  }
  document.getElementById("settings-metric-grid").innerHTML = METRICS.map((metric) => `
    <label class="metric-chip">
      <input type="checkbox" name="selectedMetrics" value="${metric.key}" ${(settings.selectedMetrics || []).includes(metric.key) ? "checked" : ""} />
      <span>${metric.label}</span>
    </label>
  `).join("");
}

function renderRuleFields() {
  document.getElementById("rule-fields").innerHTML = Object.entries(RULE_FIELDS).map(([key, config]) => `
    <div class="rule-box">
      <label class="toggle-row">
        <span>${config.title}</span>
        <input name="${key}.enabled" type="checkbox" />
      </label>
      <div class="two-col">
        ${config.fields.map(([field, label, min, max]) => `
          <label>
            <span>${label}</span>
            <input name="${key}.${field}" type="number" min="${min}" step="${min}" ${max ? 'max="' + max + '"' : ""} required />
          </label>`).join("")}
        ${key === "spendNoPurchase" ? `
          <label>
            <span>Chỉ số chuyển đổi</span>
            <select name="spendNoPurchase.conversionMetric">
              <option value="purchase">Lượt mua</option>
              <option value="messageStart">Lượt bắt đầu chat</option>
            </select>
          </label>` : ""}
        <label>
          <span>Hành động khi vi phạm</span>
          <select name="${key}.actionType">
            <option value="alert_only">Chỉ cảnh báo</option>
            <option value="pause_adset">Pause nếu đã bật tự động</option>
          </select>
        </label>
      </div>
    </div>`).join("");
}

function readRules(form) {
  return Object.fromEntries(Object.entries(RULE_FIELDS).map(([key, config]) => [key, {
    enabled: form.elements[key + ".enabled"].checked,
    actionType: form.elements[key + ".actionType"].value,
    ...(key === "spendNoPurchase" ? { conversionMetric: form.elements["spendNoPurchase.conversionMetric"].value } : {}),
    ...Object.fromEntries(config.fields.map(([field]) => [field, Number(form.elements[key + "." + field].value)]))
  }]));
}

function readGuardrails(form) {
  return {
    ...Object.fromEntries(GUARDRAIL_FIELDS.map((key) => [key, Number(form.elements[key].value)])),
    exemptTags: form.exemptTags.value
  };
}

function runRuleTest(event) {
  event.preventDefault();
  const config = document.getElementById("settings-form");
  const output = document.getElementById("rule-test-result");
  const values = event.currentTarget.elements;
  const number = (name) => Number(values[name].value);
  const settings = normalizeSettings({
    settingsVersion: SETTINGS_VERSION, operationMode: config.operationMode.value, ruleHours: config.ruleHours.value,
    rules: readRules(config), guardrails: readGuardrails(config)
  });
  const now = Date.now();
  const adSet = {
    spend: number("spend"), purchases: number("purchases"), messageStarts: number("messageStarts"),
    roas: number("roas"), ctr: number("ctr"), cpm: number("cpm"),
    status: values.status.value, campaignStatus: values.campaignStatus.value,
    startTime: new Date(now - number("ageHours") * 3600000).toISOString(),
    dailyBudget: number("dailyBudget"), learningStatus: values.learningStatus.value,
    hasSharedBudget: values.sharedBudget.checked
  };
  const recent = {
    spend: number("recentSpend"), purchases: number("recentPurchases"), messageStarts: number("recentMessages")
  };
  recent.cpa = costPerResult(recent.spend, recent.purchases);
  recent.costPerMessageStart = costPerResult(recent.spend, recent.messageStarts);
  const context = {
    now, hour: number("hour"), todaySpend: number("todaySpend"), tag: values.tag.value,
    resumedAt: values.hoursSinceResume.value === "" ? NaN : now - number("hoursSinceResume") * 3600000,
    confirmations: number("confirmations"), runningBudget: number("runningBudget"),
    pausedBudget: number("pausedBudget"), cycleCount: number("cycleCount"), dailyCount: number("dailyCount"),
    activeSiblings: number("activeSiblings")
  };
  output.hidden = false;
  if (settings.operationMode === "view") {
    output.textContent = "Chỉ xem · Không xét rule.";
    return;
  }
  const result = evaluateRules(adSet, recent, { cost: number("baselineCost"), days: number("baselineDays") }, settings, context);
  if (result.gate || !result.matches.length) {
    output.textContent = (result.gate ? describeBlocks([result.gate]) + " " : "") + "Không có rule kích hoạt.";
    return;
  }
  output.textContent = result.matches.map((match) => {
    const blocks = shouldConsiderPause(match) ? pauseBlocks(adSet, settings, context) : [];
    if (shouldConsiderPause(match) && !values.knownActivity.checked) blocks.push("activityUnknown");
    const action = !shouldConsiderPause(match) || settings.operationMode === "alert" || blocks.length
      ? "Cảnh báo" : settings.operationMode === "dryrun" ? "Ghi log SẼ pause" : "Đủ điều kiện pause";
    return match.ruleKey + " · " + action + ". " + match.reason + (blocks.length ? " " + describeBlocks(blocks) : "");
  }).join("\n");
}

function getSecretChanges(form, fields = ["accessToken", "telegramBotToken"]) {
  const changes = {};
  for (const name of fields) {
    const value = form.elements[name].value.trim();
    if (value || form.elements[name + "Clear"].checked) changes[name] = value;
  }
  return changes;
}

function setSecretPlaceholder(form, name, configured, tail) {
  const field = form.elements[name];
  const clear = form.elements[name + "Clear"];
  field.value = "";
  field.placeholder = configured ? (tail ? "•••• " + tail : "Đã lưu") : "Chưa lưu";
  clear.checked = false;
  clear.disabled = !configured;
}

async function sendMessage(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response.ok) {
    throw new Error(response.error || "Request failed");
  }
  return response.data;
}

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 2200);
}

function withErrors(handler) {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (error) {
      toast(error.message || "Yêu cầu thất bại.");
    }
  };
}
