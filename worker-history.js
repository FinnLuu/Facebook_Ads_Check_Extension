const HistoryDb = globalThis.AdsCommanderHistoryDb;
const HISTORY_DAYS = 30;
const HISTORY_RETENTION = 60;
const HISTORY_SEGMENT_DAYS = 7;
const HISTORY_REQUEST_LIMIT = 2;
const HISTORY_RETRY_MS = 5 * 60000;
const HISTORY_CURSOR_PREFIX = "adsCommanderHistoryCursor";
const HISTORY_STATUSES = new Set([
  "ACTIVE", "PAUSED", "CAMPAIGN_PAUSED", "ARCHIVED", "DELETED",
  "WITH_ISSUES", "IN_PROCESS", "LEARNING", "LEARNING_LIMITED", "UNKNOWN"
]);
let historyRun;

function historyScope(settings) {
  return HistoryDb.scopeFor(settings.adAccountId);
}

function newHistoryJob(scope, today, backfill) {
  return {
    scope, generation: crypto.randomUUID(), tasks: {},
    backfillSince: backfill ? offsetDateString(today, -HISTORY_DAYS) : null,
    backfillNext: backfill ? offsetDateString(today, -1) : null,
    backfillDone: 0,
    collectFrom: backfill ? null : today,
    refreshThrough: null, retryAt: 0, rateCount: 0
  };
}

function historyHour(timeZone, now) {
  const clock = accountClock(timeZone, now);
  return {
    date: clock.date,
    hour: clock.hour,
    // Use an instant for the key so the two occurrences of a repeated local hour are distinct.
    hourStart: Math.floor(now.getTime() / 60000) * 60000 - clock.minute * 60000,
    at: now.getTime()
  };
}

function historyMetrics(row) {
  const metric = (key) => {
    const value = Number(row[key] || 0);
    return Number.isFinite(value) && value >= 0 ? value : 0;
  };
  return {
    spend: metric("spend"), impressions: metric("impressions"), clicks: metric("clicks"),
    messageStarts: metric("messageStarts"), purchases: metric("purchases"), purchaseValue: metric("purchaseValue")
  };
}

function historyId(value) {
  return /^\d+$/.test(String(value ?? "")) ? String(value) : "";
}

function hourlyHistoryRow(row, scope, bucket, timeZone) {
  if (!historyId(row.id)) return null;
  return {
    scope, id: historyId(row.id), campaignId: historyId(row.campaignId),
    ...bucket, timeZone, ...historyMetrics(row),
    status: HISTORY_STATUSES.has(row.status) ? row.status : "UNKNOWN"
  };
}

function nextDailyTask(job, today) {
  const yesterday = offsetDateString(today, -1);
  const cutoff = offsetDateString(today, 1 - HISTORY_RETENTION);
  // Retain the 30-day target on the dashboard even if Chrome was closed for
  // longer than our retention window; expired dates no longer require fetches.
  if (job.backfillNext && job.backfillNext >= cutoff) {
    const since = [job.backfillSince, cutoff, offsetDateString(job.backfillNext, 1 - HISTORY_SEGMENT_DAYS)].sort().at(-1);
    return dailyTask(since, job.backfillNext, "adset", true);
  }
  if (job.refreshThrough && job.refreshThrough >= yesterday) return null;
  const recent = offsetDateString(yesterday, 1 - HISTORY_SEGMENT_DAYS);
  const afterLast = job.refreshThrough ? offsetDateString(job.refreshThrough, 1) : recent;
  const since = [afterLast < recent ? afterLast : recent, cutoff, job.collectFrom || cutoff].sort().at(-1);
  if (since > yesterday) return null;
  const until = [offsetDateString(since, HISTORY_SEGMENT_DAYS - 1), yesterday].sort()[0];
  return dailyTask(since, until, "adset", false);
}

function dailyTask(since, until, level, backfill) {
  return { key: crypto.randomUUID(), step: 0, since, until, level, backfill };
}

function finishHistoryPage(job, task, lane) {
  if (lane === "hourly") {
    job.lastHour = task.hourStart;
    delete job.tasks.hourly;
    return;
  }
  if (task.level === "adset") {
    job.tasks.daily = dailyTask(task.since, task.until, "campaign", task.backfill);
    return;
  }
  const days = (Date.parse(task.until) - Date.parse(task.since)) / 86400000 + 1;
  if (task.backfill) {
    job.backfillDone += days;
    job.refreshThrough ||= task.until;
    job.backfillNext = task.since > job.backfillSince ? offsetDateString(task.since, -1) : null;
  } else {
    job.refreshThrough = task.until;
  }
  delete job.tasks.daily;
}

function historyCursorKey(scope, lane) {
  return HISTORY_CURSOR_PREFIX + "." + scope + "." + lane;
}

async function clearHistoryCursors(scope) {
  await chrome.storage.session?.remove(["daily", "hourly"].map((lane) => historyCursorKey(scope, lane)));
}

async function historySettingChanged(previous, current) {
  const scope = historyScope(current);
  if (activeHistoryChanged(previous, current)) historyRun?.controller.abort();
  if (!scope || !current.historyEnabled || previous.historyEnabled || !globalThis.indexedDB) return;

  const job = await HistoryDb.getJob(scope);
  if (!job?.collectFrom) return;
  const { accountTimeZone } = await getStore();
  const today = accountClock(accountTimeZone).date;
  const next = await HistoryDb.restart(scope, job.generation, newHistoryJob(scope, today, true));
  if (next) {
    await clearHistoryCursors(scope);
    await publishHistoryStatus(current, next);
  }
}

function activeHistoryChanged(previous, current) {
  return previous.historyEnabled !== current.historyEnabled || !sameConnection(previous, current);
}

async function eraseHistory(expectedAccountId) {
  const { settings, accountTimeZone } = await getStore();
  const scope = historyScope(settings);
  if (!scope || settings.adAccountId !== expectedAccountId) throw new Error("Tài khoản đã thay đổi. Hãy mở lại dashboard.");
  if (historyRun?.scope === scope) historyRun.controller.abort();
  const job = newHistoryJob(scope, accountClock(accountTimeZone).date, false);
  job.clearedAt = Date.now();
  await HistoryDb.clear(scope, job);
  await clearHistoryCursors(scope);
  return publishHistoryStatus(settings, job);
}

async function publishHistoryStatus(settings, job, report = {}, run) {
  const scope = historyScope(settings);
  if (!scope) return null;
  const status = {
    accountId: settings.adAccountId,
    generation: job?.generation || null,
    days: job?.backfillDone || 0, total: HISTORY_DAYS, cleared: !!job?.collectFrom,
    backfilling: Boolean(job?.backfillNext),
    retryAt: job?.retryAt || null,
    measuredAt: new Date().toISOString(),
    ...(await historyUsage(scope)),
    ...report
  };
  await updateStore((latest) => {
    if (run?.controller.signal.aborted || !sameConnection(latest.settings, settings)) return {};
    const previous = latest.historyStatus;
    if (previous?.generation === status.generation && previous.quotaWarning && !status.quotaWarning) {
      status.quotaWarning = previous.quotaWarning;
    }
    return { historyStatus: status };
  });
  return status;
}

async function historyUsage(scope) {
  try { return { bytes: await HistoryDb.estimate(scope) }; }
  catch (_error) { return { bytes: null }; }
}

async function maintainStoredHistory() {
  if (historyRun || !globalThis.indexedDB) return;
  const { settings, historyStatus, accountTimeZone } = await getStore();
  const scope = historyScope(settings);
  if (!scope || !accountTimeZone || historyStatus?.accountId !== settings.adAccountId) return;
  try {
    const job = await HistoryDb.getJob(scope);
    const today = accountClock(accountTimeZone).date;
    if (!job || job.cleanedOn === today) return;
    await HistoryDb.cleanBefore(scope, offsetDateString(today, 1 - HISTORY_RETENTION));
    const updated = await HistoryDb.editJob(scope, (live) => live?.generation === job.generation
      ? { ...live, cleanedOn: today } : null);
    if (updated?.generation === job.generation) {
      await publishHistoryStatus(settings, updated, { requests: 0, issue: historyStatus.issue || null });
    }
  } catch (error) {
    await logEvent("history.cleanup_failed", redactText(error.message || "Không dọn được lịch sử cũ.", settings));
  }
}

async function fetchHistoryBaseline(settings, today, decisionRowsPromise, errors) {
  if (!settings.historyEnabled) return fetchBaselineMetrics(settings, today);

  const rows = await decisionRowsPromise;
  if (!Array.isArray(rows)) return fetchBaselineMetrics(settings, today);
  const rule = settings.rules.messageStartCost;
  const candidates = rows.filter((row) => row.id && row.spend >= rule.minSpend);
  if (!candidates.length) return new Map();
  let local;
  try {
    const scope = historyScope(settings);
    const daily = await HistoryDb.readRows(scope, "daily", offsetDateString(today, -7), offsetDateString(today, -1), "adset");
    local = buildBaselines(daily, rule);
  } catch (_error) {
    return fetchBaselineMetrics(settings, today);
  }
  if (candidates.every((row) => local.get(row.id)?.days >= rule.baselineMinDays)) return local;
  const api = await optionalTask(() => fetchBaselineMetrics(settings, today), errors, new Map());
  for (const [id, baseline] of local) {
    if (baseline.days >= rule.baselineMinDays) api.set(id, baseline);
  }
  return api;
}

async function runHistoryCycle(sample) {
  const { settings, timeZone, now, todayRows, catalog, verifiedTimeZone } = sample;
  const scope = historyScope(settings);
  if (!settings.historyEnabled || !scope || historyRun || !globalThis.indexedDB) return { requests: 0 };
  const run = { scope, controller: new AbortController(), requests: 0 };
  historyRun = run;
  let job;
  const control = {
    signal: run.controller.signal,
    retry: false,
    beforeAttempt() {
      run.controller.signal.throwIfAborted();
      if (run.requests >= HISTORY_REQUEST_LIMIT) throw new Error("Đã dùng hết ngân sách request lịch sử.");
      run.requests += 1;
    }
  };
  try {
    const live = await getStore();
    if (!live.settings.historyEnabled || !sameConnection(live.settings, settings)) return { requests: 0 };
    if (!verifiedTimeZone) {
      job = await HistoryDb.getJob(scope);
      await publishHistoryStatus(settings, job, { requests: 0, issue: "Meta chưa cung cấp múi giờ tài khoản hợp lệ. Lịch sử đang tạm dừng." }, run);
      return { requests: 0 };
    }
    const bucket = historyHour(timeZone, now);
    run.controller.signal.throwIfAborted();
    job = await HistoryDb.editJob(scope, (previous) => previous || newHistoryJob(scope, bucket.date, true));
    if (job.clearedAt != null && bucket.at <= job.clearedAt) return { requests: 0 };
    run.generation = job.generation;
    run.controller.signal.throwIfAborted();
    if (job.backfillNext && job.backfillSince < offsetDateString(bucket.date, 1 - HISTORY_RETENTION)) {
      job = await HistoryDb.restart(scope, run.generation, newHistoryJob(scope, bucket.date, true));
      if (!job) return { requests: 0 };
      run.generation = job.generation;
      await clearHistoryCursors(scope);
    }

    if (job.cleanedOn !== bucket.date) {
      await HistoryDb.cleanBefore(scope, offsetDateString(bucket.date, 1 - HISTORY_RETENTION));
      job = await HistoryDb.editJob(scope, (liveJob) => liveJob?.generation === run.generation
        ? { ...liveJob, cleanedOn: bucket.date } : null);
    }
    if (todayRows) {
      const rows = withCatalogZeros(todayRows, catalog).map((row) => hourlyHistoryRow(row, scope, bucket, timeZone)).filter(Boolean);
      run.controller.signal.throwIfAborted();
      job = await HistoryDb.saveSnapshot(scope, run.generation, rows, bucket.hourStart);
      if (!job) return { requests: 0 };
    }
    if (job.retryAt <= Date.now()) {
      // One slot each first, so a large hourly query cannot starve backfill.
      for (const lane of ["hourly", "daily", "daily"]) {
        if (run.requests >= HISTORY_REQUEST_LIMIT) break;
        run.controller.signal.throwIfAborted();
        if (lane === "hourly" && (todayRows || job.lastHour === bucket.hourStart)) continue;
        if (lane === "daily" && job.tasks.daily?.since < offsetDateString(bucket.date, 1 - HISTORY_RETENTION)) {
          job = await HistoryDb.replaceTask(scope, run.generation, lane, null);
        }
        if (!job) break;
        let task = job.tasks[lane];
        if (!task || (lane === "hourly" && task.hourStart !== bucket.hourStart)) {
          task = lane === "daily" ? nextDailyTask(job, bucket.date) : {
            key: crypto.randomUUID(), step: 0, since: bucket.date, until: bucket.date, ...bucket
          };
          if (!task) continue;
          job = await HistoryDb.replaceTask(scope, run.generation, lane, task);
        }
        if (!job) break;
        job = await fetchHistoryPage(sample, run, control, lane, job);
        if (!job) break;
      }
    }
    if (job && !run.controller.signal.aborted) await publishHistoryStatus(settings, job, { requests: run.requests }, run);
    return { requests: run.requests };
  } catch (error) {
    if (!run.controller.signal.aborted) await handleHistoryError(settings, job, run, error);
    return { requests: run.requests };
  } finally {
    historyRun = null;
  }
}

function withCatalogZeros(rows, catalog) {
  if (!catalog) return rows;
  const known = new Set(rows.map((row) => row.id));
  const zeros = [...catalog.values()].filter((item) => !known.has(item.id)).map((item) => ({
    id: item.id, campaignId: item.campaign?.id, status: effectiveStatus(item)
  }));
  return rows.concat(zeros);
}

function cursorFrom(next, base, settings) {
  const parsed = new URL(next, base);
  if (parsed.origin !== base.origin || parsed.pathname.replace(/\/$/, "") !== base.pathname.replace(/\/$/, "")
    || parsed.username || parsed.password) throw new Error("Liên kết phân trang lịch sử không hợp lệ.");
  const after = parsed.searchParams.get("after");
  const offset = parsed.searchParams.get("offset");
  const cursor = after && /^[A-Za-z0-9+\/=_-]{1,2048}$/.test(after) && redactText(after, settings) === after
    ? { after }
    : !after && /^\d{1,10}$/.test(offset || "") ? { offset } : null;
  if (!cursor) throw new Error("Meta không trả con trỏ phân trang lịch sử hợp lệ.");
  return cursor;
}

async function fetchHistoryPage(sample, run, control, lane, job) {
  let task = job.tasks[lane];
  const key = historyCursorKey(job.scope, lane);
  // Never store a URL or cursor in IndexedDB. The temporary coordinate in
  // storage.session can disappear or expire at any time; replay then starts at page 1.
  const checkpoint = (await chrome.storage.session?.get(key))?.[key];
  let cursor = null;
  let seen = [];
  if (task.step) {
    if (checkpoint?.generation === job.generation && checkpoint.key === task.key && checkpoint.step === task.step
      && Date.now() - checkpoint.at <= 15 * 60000) {
      cursor = checkpoint.cursor;
      seen = checkpoint.seen || [];
    } else {
      task = { ...task, key: crypto.randomUUID(), step: 0 };
      job = await HistoryDb.replaceTask(job.scope, job.generation, lane, task);
      if (!job) return null;
    }
  }
  const isDaily = lane === "daily";
  const level = isDaily ? task.level : "adset";
  const fields = level === "campaign"
    ? "campaign_id,date_start,spend,impressions,clicks,actions,action_values"
    : "adset_id,campaign_id,date_start,spend,impressions,clicks,actions,action_values";
  const base = graphUrl(sample.settings, accountPath(sample.settings) + "/insights", {
    level, fields, limit: "200", time_range: JSON.stringify({ since: task.since, until: task.until }),
    ...(isDaily ? { time_increment: "1" } : {})
  });
  const page = new URL(base);
  for (const [param, value] of Object.entries(cursor || {})) page.searchParams.set(param, value);
  let payload;
  try {
    payload = await graphRequest(sample.settings, page, isDaily ? "history_daily" : "history_hourly", {}, control);
  } catch (error) {
    if (cursor && error.code === 100 && !run.controller.signal.aborted) {
      await HistoryDb.replaceTask(job.scope, job.generation, lane, { ...task, key: crypto.randomUUID(), step: 0 });
      await chrome.storage.session?.remove(key);
    }
    throw error;
  }
  control.signal.throwIfAborted();
  if (!Array.isArray(payload.data)) throw new Error("Meta không trả dữ liệu phân trang lịch sử hợp lệ.");
  const next = payload.paging?.next ? cursorFrom(payload.paging.next, base, sample.settings) : null;
  const nextFingerprint = next ? await hashCursor(next) : null;
  if (next && (JSON.stringify(next) === JSON.stringify(cursor) || seen.includes(nextFingerprint))) {
    throw new Error("Meta trả lại con trỏ phân trang vừa dùng.");
  }
  const rows = payload.data.map((item) => {
    const id = historyId(item[level === "campaign" ? "campaign_id" : "adset_id"]);
    if (!id) return null;
    const metrics = readMetrics(item);
    if (!isDaily) {
      return hourlyHistoryRow({ ...metrics, id, campaignId: item.campaign_id,
        status: effectiveStatus(sample.catalog?.get(id)) }, job.scope,
      { date: task.date, hour: task.hour, hourStart: task.hourStart, at: Date.now() }, sample.timeZone);
    }
    const date = item.date_start;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !Number.isFinite(Date.parse(date))
      || offsetDateString(date, 0) !== date || date < task.since || date > task.until) {
      throw new Error("Meta trả về ngày không hợp lệ trong đoạn lịch sử.");
    }
    return {
      scope: job.scope, level, id, campaignId: historyId(item.campaign_id), date: item.date_start,
      ...historyMetrics(metrics)
    };
  }).filter(Boolean);

  const emptyRows = lane === "hourly" && !next
    ? withCatalogZeros([], sample.catalog).map((row) => hourlyHistoryRow(row, job.scope,
      { date: task.date, hour: task.hour, hourStart: task.hourStart, at: Date.now() }, sample.timeZone)).filter(Boolean)
    : [];
  control.signal.throwIfAborted();
  job = await HistoryDb.savePage(job.scope, job.generation, lane, task, rows, !next,
    (current, done) => finishHistoryPage(current, done, lane), emptyRows);
  if (!job || control.signal.aborted) return null;
  if (next) {
    await chrome.storage.session?.set({ [key]: {
      generation: job.generation, key: task.key, step: job.tasks[lane].step, at: Date.now(), cursor: next, seen: [...seen, nextFingerprint].slice(-32)
    } });
  } else {
    await chrome.storage.session?.remove(key);
  }
  return job;
}

async function hashCursor(cursor) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(cursor)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function handleHistoryError(settings, job, run, error) {
  let report = { requests: run.requests, issue: "Không cập nhật được lịch sử. Sẽ thử lại ở chu kỳ sau." };
  if (error.name === "QuotaExceededError") {
    let evicted = 0;
    try { if (job) evicted = await HistoryDb.evictOldest(job.scope, job.generation); } catch (_error) { /* Keep the warning. */ }
    report = {
      requests: run.requests, issue: null,
      quotaWarning: evicted
        ? "IndexedDB đã đầy. Đã dọn " + evicted + " ngày cũ nhất. Lần ghi bị hủy và sẽ thử lại ở chu kỳ sau."
        : "IndexedDB đã đầy. Lần ghi bị hủy. Có thể cần xóa lịch sử để giải phóng dung lượng."
    };
    await logEvent("history.quota", report.quotaWarning);
  } else if (job && (RATE_LIMIT_CODES.has(error.code) || error.code === 80004 || error.httpStatus === 429)) {
    job = await HistoryDb.editJob(job.scope, (live) => {
      if (live?.generation !== job.generation) return null;
      const rateCount = (live.rateCount || 0) + 1;
      const backoff = HISTORY_RETRY_MS * 2 ** Math.min(rateCount - 1, 4);
      return { ...live, rateCount, retryAt: Date.now() + Math.max(backoff, error.retryAfterMs || 0) };
    });
    report.issue = "Backfill tạm dừng do Meta giới hạn request.";
  } else if (isAuthError(error)) {
    report.issue = makeIssue(error).message;
  } else {
    await logEvent("history.failed", redactText(error.message || report.issue, settings));
  }
  if (!run.controller.signal.aborted) await publishHistoryStatus(settings, job, report, run);
}
