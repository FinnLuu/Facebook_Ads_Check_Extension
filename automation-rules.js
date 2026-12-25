(function attachAutomation(globalScope) {
  const { isRunning } = globalScope.AdsCommanderShared;
  const HOUR = 3600000;
  const UNDO_WINDOW_MS = 30 * 60000;
  const CONFIRMATIONS_REQUIRED = 2;

  const REASONS = {
    inactive: "Ad set và campaign phải cùng ACTIVE.",
    firstHour: "Giờ đầu ngày và chi tiêu hôm nay chưa đủ ngưỡng.",
    resumed: "Ad set đang được miễn rule sau khi bật lại.",
    age: "Ad set chưa chạy đủ số giờ tối thiểu hoặc chưa xác minh được giờ bắt đầu.",
    learning: "Ad set đang learning, learning limited hoặc chưa xác minh được trạng thái học.",
    tag: "Tag campaign nằm trong danh sách không tự động.",
    confirmation: "Chờ vi phạm trong 2 lần đồng bộ theo lịch liên tiếp.",
    lastActive: "Đây là ad set ACTIVE cuối cùng hoặc chưa đủ dữ liệu trạng thái campaign.",
    budgetUnknown: "Chưa xác định được ngân sách ngày riêng của ad set.",
    cycleLimit: "Đã đạt giới hạn tự động trong chu kỳ.",
    dailyLimit: "Đã đạt giới hạn tự động trong ngày.",
    budgetLimit: "Lần pause này vượt tỷ lệ ngân sách ngày được phép.",
    activityUnknown: "Chưa xác minh được lịch sử đổi trạng thái của ad set."
  };
  const LIMIT_REASONS = ["cycleLimit", "dailyLimit", "budgetLimit"];

  function evaluateRules(adSet, recent, baseline, settings, context) {
    const gate = evaluationGate(adSet, settings, context);
    if (gate) return { gate, matches: [] };
    const { spendNoPurchase, roasLow, ctrLowCpmHigh, cpa3h, messageStartCost } = settings.rules;
    const matches = [];
    const add = (ruleKey, rule, reason, metrics = adSet, severity = "red") => {
      const { enabled: _enabled, actionType, ...thresholds } = rule;
      matches.push({
        ruleKey, actionType: severity === "yellow" ? "alert_only" : actionType,
        reason, metrics, severity, thresholds
      });
    };
    const byMessages = spendNoPurchase.conversionMetric === "messageStart";
    const conversions = byMessages ? adSet.messageStarts : adSet.purchases;
    if (spendNoPurchase.enabled && conversions === 0 && adSet.spend >= spendNoPurchase.spendThreshold) {
      add("spendNoPurchase", spendNoPurchase, byMessages
        ? "Chi tiêu đạt ngưỡng và chưa có lượt bắt đầu chat."
        : "Chi tiêu đạt ngưỡng và chưa ghi nhận lượt mua.");
    }
    if (roasLow.enabled && !(settings.crmEnabled && settings.crmRoasSource === "crm")
      && adSet.spend >= roasLow.minSpend && adSet.roas < roasLow.threshold) {
      add("roasLow", roasLow, "ROAS thấp hơn ngưỡng cấu hình.");
    }
    if (ctrLowCpmHigh.enabled && adSet.spend >= ctrLowCpmHigh.minSpend
      && adSet.ctr < ctrLowCpmHigh.ctrThreshold && adSet.cpm > ctrLowCpmHigh.cpmThreshold) {
      add("ctrLowCpmHigh", ctrLowCpmHigh, "CTR thấp và CPM cao.");
    }
    if (cpa3h.enabled && recent?.cpa != null && recent.cpa >= cpa3h.threshold) {
      add("cpa3h", cpa3h, "CPA trong " + settings.ruleHours + " giờ gần nhất vượt ngưỡng.", recent);
    }
    if (messageStartCost.enabled && recent && adSet.spend >= messageStartCost.minSpend) {
      const cost = recent.costPerMessageStart;
      if (cost != null && cost >= messageStartCost.threshold) {
        add("messageStartCost", messageStartCost, "Chi phí mỗi lượt bắt đầu chat vượt ngưỡng.", recent);
      } else if (recent.messageStarts === 0 && recent.spend >= messageStartCost.threshold) {
        add("messageStartCost", messageStartCost, "Chi tiêu trong khung giờ vượt ngưỡng và chưa có lượt bắt đầu chat.", recent);
      } else if (cost != null && baseline?.days >= messageStartCost.baselineMinDays
        && baseline.cost > 0 && recent.spend >= messageStartCost.baselineMinSpend
        && cost >= baseline.cost * (1 + messageStartCost.warningIncreasePercent / 100)) {
        add("messageStartCost", messageStartCost,
          "Cost / tin nhắn tăng ít nhất " + messageStartCost.warningIncreasePercent
          + "% so với trung bình " + baseline.days + " ngày đủ dữ liệu.",
          { ...recent, baselineCost: baseline.cost, baselineDays: baseline.days }, "yellow");
      }
    }
    return { gate: null, matches: matches.sort((a, b) => severityRank(b.severity) - severityRank(a.severity)) };
  }

  function evaluationGate(adSet, settings, { hour, todaySpend, resumedAt, now }) {
    if (!isRunning(adSet)) return "inactive";
    if (Number.isFinite(resumedAt) && now - resumedAt < settings.guardrails.resumeGraceHours * HOUR) return "resumed";
    if (hour === 0 && !(todaySpend >= settings.guardrails.firstHourMinSpend)) return "firstHour";
    return null;
  }

  function pauseBlocks(adSet, settings, context) {
    const limit = settings.guardrails;
    const age = (context.now - Date.parse(adSet.startTime)) / HOUR;
    const tag = String(context.tag || "").trim().toLocaleLowerCase("vi-VN");
    const blocks = [];
    if (!Number.isFinite(age) || age < limit.minAgeHours) blocks.push("age");
    if (adSet.learningStatus !== "SUCCESS") blocks.push("learning");
    if (limit.exemptTags.includes(tag)) blocks.push("tag");
    if (context.confirmations < CONFIRMATIONS_REQUIRED) blocks.push("confirmation");
    if (!(context.activeSiblings > 0)) blocks.push("lastActive");
    if (!(adSet.dailyBudget > 0) || !Number.isFinite(context.runningBudget) || adSet.hasSharedBudget
      || adSet.hasLifetimeBudget) blocks.push("budgetUnknown");
    if (context.cycleCount >= limit.maxPerCycle) blocks.push("cycleLimit");
    if (context.dailyCount >= limit.maxPerDay) blocks.push("dailyLimit");
    if (adSet.dailyBudget > 0 && Number.isFinite(context.runningBudget)
      && (context.pausedBudget + adSet.dailyBudget) * 100 > context.runningBudget * limit.maxBudgetPercent) {
      blocks.push("budgetLimit");
    }
    return blocks;
  }

  function severityRank(severity) {
    return severity === "red" ? 2 : 1;
  }

  function shouldConsiderPause(match) {
    return match.severity === "red" && match.actionType === "pause_adset";
  }

  function nextConfirmation(prior, context) {
    const consecutive = prior?.period === context.period
      && context.now - prior.at >= 0 && context.now - prior.at <= 15 * 60000;
    return { period: context.period, at: context.now, count: consecutive ? Math.min(prior.count + 1, CONFIRMATIONS_REQUIRED) : 1 };
  }

  function buildBaselines(rows, rule) {
    const grouped = new Map();
    for (const row of rows) {
      if (!row.id || !row.date || !(row.spend >= rule.baselineMinSpend) || !(row.messageStarts > 0)) continue;
      if (!grouped.has(row.id)) grouped.set(row.id, new Map());
      grouped.get(row.id).set(row.date, row.spend / row.messageStarts);
    }
    return new Map([...grouped].map(([id, days]) => [
      id, { days: days.size, cost: [...days.values()].reduce((sum, value) => sum + value, 0) / days.size }
    ]));
  }

  function describeBlocks(blocks) {
    return blocks.map((key) => REASONS[key] || key).join(" ");
  }

  globalScope.AdsCommanderAutomation = {
    UNDO_WINDOW_MS, CONFIRMATIONS_REQUIRED, LIMIT_REASONS, REASONS,
    evaluateRules, evaluationGate, pauseBlocks, severityRank, shouldConsiderPause,
    nextConfirmation, buildBaselines, describeBlocks
  };
})(typeof self !== "undefined" ? self : window);
