(function attachMonitoringMetrics(global) {
  const { offsetDateString, extractPurchaseCount, extractMessageStartCount } = global.AdsCommanderShared;

  const AD_STATUS = new Set([
    "ACTIVE", "PAUSED", "DELETED", "PENDING_REVIEW", "DISAPPROVED", "PREAPPROVED", "PENDING_BILLING_INFO",
    "CAMPAIGN_PAUSED", "ARCHIVED", "ADSET_PAUSED", "IN_PROCESS", "WITH_ISSUES"
  ]);
  const ACCOUNT_STATUS = {
    1: "Đang hoạt động", 2: "Vô hiệu", 3: "Chưa tất toán", 7: "Đang xét rủi ro",
    8: "Chờ tất toán", 9: "Trong thời gian ân hạn", 100: "Chờ đóng", 101: "Đã đóng",
    201: "Có trạng thái hoạt động", 202: "Có trạng thái đã đóng"
  };
  const CLOSED = new Set([2, 101, 202]);
  const LIMITED = new Set([3, 7, 8, 9, 100]);
  const DISABLE_REASON = {
    0: "Không có lý do vô hiệu", 1: "Chính sách toàn vẹn quảng cáo", 2: "Xét duyệt sở hữu trí tuệ",
    3: "Rủi ro thanh toán", 4: "Meta đóng tài khoản", 5: "Xét duyệt AFC", 6: "Rủi ro toàn vẹn doanh nghiệp",
    7: "Đóng vĩnh viễn", 8: "Tài khoản đại lý không dùng", 9: "Tài khoản không dùng",
    10: "Tài khoản ô", 11: "Chính sách toàn vẹn Business Manager",
    12: "Tài khoản bị trình bày sai", 13: "Yêu cầu pháp lý",
    14: "Đang xét duyệt", 15: "Tài khoản bị xâm phạm"
  };
  // Documented Meta currency offsets for reads in basic units.
  const UNIT_OFFSET = {
    ...Object.fromEntries("CLP COP CRC HUF ISK IDR JPY KRW PYG TWD VND".split(" ").map((code) => [code, 1])),
    ...Object.fromEntries(("DZD ARS AUD BHD BDT BOB BGN BRL GBP CAD CNY HRK CZK DKK EGP EUR GTQ HNL HKD INR ILS JOD KES LVL LTL MOP MYR MXN NZD NIO NGN NOK PKR PEN PHP PLN QAR RON RUB SAR RSD SGD SKK ZAR SEK CHF THB TRY AED UAH USD UYU VEF FBZ VES").split(" ").map((code) => [code, 100]))
  };

  function numeric(value, min = 0) {
    if (typeof value !== "number" && typeof value !== "string") return null;
    if (typeof value === "string" && !value.trim()) return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= min ? number : null;
  }

  function metaId(value) {
    return /^\d+$/.test(String(value ?? "")) ? String(value) : null;
  }

  function reportKey(range) {
    return "report/" + range.since + "/" + range.until;
  }

  function sameRange(left, right) {
    return left?.since === right?.since && left?.until === right?.until;
  }

  function assessmentRanges(today, days) {
    const since = offsetDateString(today, 1 - days);
    return {
      assessment: { since, until: today },
      baseline: { since: offsetDateString(since, -7), until: offsetDateString(since, -1) }
    };
  }

  function actionValue(actions, type) {
    const items = Array.isArray(actions) ? actions : [];
    return numeric(items.find((item) => item?.action_type === type)?.value);
  }

  function playbackValue(actions) {
    if (!Array.isArray(actions)) return null;
    const video = actions.find((item) => item?.action_type === "video_view");
    return numeric((video || (actions.length === 1 ? actions[0] : null))?.value);
  }

  function ratio(numerator, denominator) {
    return numerator == null || !(denominator > 0) ? null : (100 * numerator) / denominator;
  }

  function insightMetrics(row) {
    const impressions = numeric(row.impressions);
    const spend = numeric(row.spend);
    const plays = playbackValue(row.video_play_actions);
    const half = playbackValue(row.video_p50_watched_actions);
    const videoViews = actionValue(row.actions, "video_view");
    // Fold only explicit video values. Some image ads return empty video arrays.
    const explicitImage = row.is_video === false || row.is_video === "false" || row.is_video === "0";
    const video = !explicitImage && (videoViews !== null || plays !== null || half !== null
      || row.is_video === true || row.is_video === "true" || row.is_video === "1");
    const observedActions = Array.isArray(row.actions);
    const messageStarts = observedActions ? extractMessageStartCount(row.actions) : null;
    return {
      spend, impressions, video, reach: numeric(row.reach), frequency: numeric(row.frequency),
      linkCtr: numeric(row.inline_link_click_ctr), cpm: numeric(row.cpm),
      messageStarts, purchases: observedActions ? extractPurchaseCount(row.actions) : null,
      costPerMessage: spend !== null && messageStarts > 0 ? spend / messageStarts : null,
      hook: video ? ratio(videoViews, impressions) : null,
      hold: video ? ratio(half, plays) : null
    };
  }

  function adCatalogRow(row, text) {
    const id = metaId(row.id);
    if (!id) return null;
    return {
      id, adSetId: metaId(row.adset_id), campaignId: metaId(row.campaign_id),
      adSetName: text(row.adset?.name), campaignName: text(row.campaign?.name),
      name: text(row.name), status: AD_STATUS.has(row.effective_status) ? row.effective_status : null,
      reason: reasonFor(row.issues_info, text)
    };
  }

  function insightRow(row, text) {
    const id = metaId(row.ad_id);
    if (!id) return null;
    return {
      ...insightMetrics(row), id, name: text(row.ad_name),
      adSetId: metaId(row.adset_id), adSetName: text(row.adset_name),
      campaignId: metaId(row.campaign_id), campaignName: text(row.campaign_name)
    };
  }

  function baselineByAd(rows, range, dailySeries) {
    const valid = new Map();
    for (const row of rows) {
      const id = metaId(row.ad_id);
      const date = row.date_start;
      const impressions = numeric(row.impressions);
      if (!id || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)
        || date < range.since || date > range.until || !(impressions > 0)) continue;
      if (!valid.has(id)) valid.set(id, new Map());
      const metric = insightMetrics(row);
      valid.get(id).set(date, { hook: metric.hook, linkCtr: metric.linkCtr, frequency: metric.frequency, impressions });
    }
    const result = {};
    let dailyCount = 0;
    for (const [id, dates] of valid) {
      result[id] = {};
      if (dailySeries && dailyCount < 3000) {
        dailyCount += 1;
        dailySeries[id] = [...dates.entries()].map(([date, row]) =>
          ({ date, frequency: row.frequency, linkCtr: row.linkCtr }));
      }
      for (const key of ["linkCtr", "hook"]) {
        const observations = [...dates.values()].filter((row) => row[key] !== null);
        const denominator = observations.reduce((total, row) => total + row.impressions, 0);
        if (denominator > 0) {
          result[id][key] = {
            days: observations.length,
            value: observations.reduce((total, row) => total + row[key] * row.impressions, 0) / denominator
          };
        }
      }
    }
    return result;
  }

  function fatigueFor(row, baseline, config) {
    if (!(row.spend >= config.minSpend && row.impressions >= config.minImpressions
      && row.frequency >= config.minFrequency)) return null;
    const sufficient = (key) => row[key] !== null && baseline?.[key]?.days >= config.minBaselineDays
      && baseline[key].value > 0;
    const metric = row.video && sufficient("hook") ? "hook" : sufficient("linkCtr") ? "linkCtr" : null;
    if (!metric) return null;
    const base = baseline[metric].value;
    const drop = (base - row[metric]) / base * 100;
    if (drop + 1e-9 < config.dropPercent) return null;
    return {
      metric, drop: Math.round(drop * 100) / 100, current: row[metric], baseline: base,
      days: baseline[metric].days, frequency: row.frequency
    };
  }

  function reasonFor(issues, text) {
    const issue = Array.isArray(issues) && issues.find((item) => typeof item?.error_summary === "string"
      || typeof item?.error_message === "string" || Number.isInteger(item?.error_code));
    if (!issue) return null;
    const detail = text(issue.error_summary) || text(issue.error_message);
    return detail || (Number.isInteger(issue.error_code) ? "Mã Meta " + issue.error_code : null);
  }

  function accountHealth(raw, text, parseTimeZone) {
    const currency = /^[A-Z]{3}$/.test(raw.currency || "") ? raw.currency : null;
    const offset = currency ? UNIT_OFFSET[currency] : null;
    const cap = numeric(raw.spend_cap);
    const spent = numeric(raw.amount_spent);
    const balance = numeric(raw.balance, -Infinity);
    const used = ratio(spent, cap);
    return {
      accountStatus: numeric(raw.account_status), disableReason: numeric(raw.disable_reason), currency,
      timeZone: typeof raw.timezone_name === "string" ? parseTimeZone(text(raw.timezone_name)) : null,
      balance: balance !== null && offset ? balance / offset : null,
      spendCap: cap !== null && offset ? cap / offset : null,
      amountSpent: spent !== null && offset ? spent / offset : null,
      hasCap: cap === null ? null : cap > 0,
      usedPercent: used,
      remainingPercent: used !== null ? Math.max(0, 100 - used) : null
    };
  }

  function healthIssue(key, label, level, score, reason = null) {
    return { key, label, level, score, reason };
  }

  function accountObservations(account, settings) {
    const observations = new Map();
    const status = account.accountStatus;
    const reason = account.disableReason;
    const knownStatus = status !== null && Object.hasOwn(ACCOUNT_STATUS, status);
    const knownReason = reason !== null && Object.hasOwn(DISABLE_REASON, reason);
    if ((knownStatus && (CLOSED.has(status) || LIMITED.has(status))) || (knownReason && reason !== 0 && reason !== 3)) {
      const label = knownStatus && (CLOSED.has(status) || LIMITED.has(status))
        ? "Tài khoản · " + ACCOUNT_STATUS[status] : "Tài khoản bị hạn chế";
      observations.set("account/status", healthIssue("account/status", label, "red", CLOSED.has(status) ? 3 : 2,
        knownReason && reason !== 0 && reason !== 3 ? DISABLE_REASON[reason] : null));
    } else if (knownStatus && knownReason) {
      observations.set("account/status", null);
    }
    if (knownReason) {
      observations.set("account/payment", reason === 3
        ? healthIssue("account/payment", "Meta ghi nhận rủi ro thanh toán", "red", 3) : null);
    }
    if (account.hasCap === false || account.remainingPercent !== null) {
      const remaining = account.remainingPercent;
      observations.set("account/cap", remaining !== null && remaining < settings.monitoring.lowCapRemainingPercent
        ? healthIssue("account/cap", "Hạn mức chi tiêu còn " + remaining.toFixed(1) + "%", "red",
          Math.floor((100 - remaining) / 5))
        : null);
    }
    if (account.currency && /^[A-Z]{3}$/.test(settings.currency || "")) {
      observations.set("account/currency", account.currency !== settings.currency
        ? healthIssue("account/currency", "Tiền tệ Meta " + account.currency + " khác cấu hình " + settings.currency, "yellow", 1)
        : null);
    }
    return observations;
  }

  function adObservations(ads, observed) {
    for (const ad of ads) {
      if (!["ACTIVE", "PAUSED", "PREAPPROVED", "CAMPAIGN_PAUSED", "ADSET_PAUSED", "DISAPPROVED", "WITH_ISSUES"].includes(ad.status)) continue;
      const key = "ad/" + ad.id;
      const name = ad.name || ad.id;
      const issue = ad.status === "DISAPPROVED"
        ? healthIssue(key, "Ad bị từ chối · " + name, "red", 2, ad.reason)
        : ad.status === "WITH_ISSUES" ? healthIssue(key, "Ad có vấn đề · " + name, "yellow", 1, ad.reason) : null;
      observed.set(key, issue ? { ...issue, adSetId: ad.adSetId, campaignId: ad.campaignId } : null);
    }
  }

  function learningObservations(catalog, observed, text) {
    for (const raw of catalog?.values() || []) {
      const id = metaId(raw.id);
      const learning = raw.learning_stage_info?.status;
      if (!id || !["LEARNING", "FAIL", "SUCCESS"].includes(learning)) continue;
      const key = "adset/" + id;
      observed.set(key, learning === "FAIL"
        ? { ...healthIssue(key, "Ad set học hạn chế · " + (text(raw.name) || id), "yellow", 1, reasonFor(raw.issues_info, text)),
          adSetId: id, campaignId: metaId(raw.campaign?.id) }
        : null);
    }
  }

  function healthChanges(previous, observations, now, ttl) {
    const active = Object.fromEntries(Object.entries(previous || {}).filter(([, value]) => now - value.lastSeenAt <= ttl));
    const events = [];
    for (const [key, current] of observations) {
      const prior = active[key];
      if (!current) {
        if (prior) events.push({ ...prior, type: "recovered", at: now });
        delete active[key];
      } else {
        active[key] = { ...current, lastSeenAt: now };
        if (!prior || current.score > prior.score) {
          events.push({ ...current, type: prior ? "worse" : "new", at: now });
        }
      }
    }
    return { active, events };
  }

  global.AdsCommanderMonitoringMetrics = {
    accountStatusLabels: ACCOUNT_STATUS, disableReasonLabels: DISABLE_REASON, numeric, metaId,
    currencyOffset: (code) => UNIT_OFFSET[code] || null,
    reportKey, sameRange, assessmentRanges, insightRow, adCatalogRow, baselineByAd, fatigueFor,
    accountHealth, accountObservations, adObservations, learningObservations, healthChanges
  };
})(globalThis);
