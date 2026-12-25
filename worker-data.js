// The legacy key is a migration marker. Each section has its own storage key
// so a sync can publish results without rewriting settings or history.
const STORE_KEY = "adsCommanderStore";
const storeFields = Object.keys(defaultStore());
const storageKey = (field) => STORE_KEY + "." + field;
const storageKeys = [STORE_KEY, ...storeFields.map(storageKey)];
let storageQueue = Promise.resolve();
let migrationPromise;

function migrateStore() {
  if (!migrationPromise) {
    migrationPromise = migrateStorage().catch((error) => {
      migrationPromise = null;
      throw error;
    });
  }
  return migrationPromise;
}

async function migrateStorage() {
  const updated = await updateStore((store) => {
    const summarySlots = bindLegacySummarySlots(store.settings, store.scheduledSummarySlots);
    const schedule = summarySlots !== store.scheduledSummarySlots ? { scheduledSummarySlots: summarySlots } : {};
    if (store.schemaVersion >= 2) return schedule;
    const deliveryIssues = { ...store.deliveryIssues };
    delete deliveryIssues.google_sheets;
    if (store.schemaVersion === 1) {
      return { ...schedule, settings: store.settings, deliveryIssues, schemaVersion: 2 };
    }
    const patch = Object.fromEntries(storeFields.map((field) => [field, store[field]]));
    const fixRatios = (row) => ({
      ...row,
      cpa: costPerResult(row.spend, row.purchases),
      costPerMessageStart: costPerResult(row.spend, row.messageStarts)
    });
    for (const field of ["snapshots", "campaigns", "demographics", "placements", "trend", "actions"]) {
      patch[field] = patch[field].map(fixRatios);
    }
    patch.summary = {
      ...store.summary,
      averageCpa: costPerResult(store.summary.totalSpend, store.summary.totalPurchases),
      averageMessageStartCost: costPerResult(store.summary.totalSpend, store.summary.totalMessageStarts)
    };
    patch.comparisons = { current: null, previous: null, deltas: null };
    patch.topCampaignInsights = buildTopCampaignInsights(patch.campaigns);
    if (store.lastScheduledSummarySlot) {
      patch.scheduledSummarySlots = bindLegacySummarySlots(store.settings,
        { ...summarySlots, [store.lastScheduledSummarySlot]: true });
    } else if (schedule.scheduledSummarySlots) {
      patch.scheduledSummarySlots = summarySlots;
    }
    for (const action of store.actions.slice().reverse()) {
      if (action.autoPaused && action.adSetId && action.at) {
        patch.pauseRecords[action.adSetId] = { at: action.at, ruleKey: action.ruleKey };
      }
    }
    for (const entry of store.changeHistory.slice().reverse()) {
      if (entry.type === "manual_pause" && entry.detail?.adSetId && entry.at) {
        const id = entry.detail.adSetId;
        if (!patch.pauseRecords[id] || entry.at > patch.pauseRecords[id].at) {
          patch.pauseRecords[id] = { at: entry.at, ruleKey: "manual" };
        }
      }
    }
    return { ...patch, deliveryIssues, schemaVersion: 2 };
  });
  await chrome.storage.local.remove([
    "googleSheetsLastSyncAt", "googleSheetsLastSyncStatus",
    ...["googleSheetsLastSyncAt", "googleSheetsLastSyncStatus", "ruleSnapshot"].map(storageKey)
  ]);
  return updated;
}

async function getStore() {
  const data = await chrome.storage.local.get(storageKeys);
  const legacy = data[STORE_KEY] || {};
  const store = { ...defaultStore(), ...legacy };
  for (const field of storeFields) {
    if (Object.hasOwn(data, storageKey(field))) store[field] = data[storageKey(field)];
  }
  store.schemaVersion = Number(legacy.schemaVersion) || 0;
  if (!store.lastSuccessfulSyncAt && !Object.hasOwn(data, storageKey("lastSuccessfulSyncAt")) && store.lastSyncStatus === "success") {
    store.lastSuccessfulSyncAt = store.lastSyncAt;
  }
  store.settings = normalizeSettings(store.settings);
  return store;
}

function updateStore(update) {
  const pending = storageQueue.then(async () => {
    const store = await getStore();
    const patch = update(store);
    const items = {};
    for (const [field, value] of Object.entries(patch)) {
      if (field === "schemaVersion") items[STORE_KEY] = { schemaVersion: value };
      else {
        const scrub = ["logs", "changeHistory", "operationHistory", "actions"].includes(field);
        items[storageKey(field)] = scrub
          ? JSON.parse(JSON.stringify(value, (_key, item) => typeof item === "string" ? redactText(item, store.settings) : item))
          : value;
      }
    }
    if (Object.keys(items).length) await chrome.storage.local.set(items);
    return { ...store, ...patch };
  });
  storageQueue = pending.catch(() => {});
  return pending;
}

function appendEntries(entries, existing) {
  return [...entries, ...existing].slice(0, 200);
}

function logEvent(key, message, detail) {
  return updateStore((store) => ({
    logs: appendEntries([createLog(key, message, detail)], store.logs)
  }));
}

function redactText(value, settings) {
  let text = String(value);
  for (const secret of [settings.accessToken, settings.telegramBotToken]) {
    if (secret) text = text.replaceAll(secret, "[đã ẩn]").replaceAll(encodeURIComponent(secret), "[đã ẩn]");
  }
  return text
    .replace(/Object with ID '\d+' does not exist/gi, "Object with ID '[đã ẩn]' does not exist")
    .replace(/(access_token|input_token|appsecret_proof)=([^&\s]+)/gi, "$1=[đã ẩn]")
    .replace(/(\/bot)\d+(?::|%3A)[\w-]+/gi, "$1[đã ẩn]");
}

function publicStore(store, exporting = false) {
  const secretFields = new Set(["accessToken", "telegramBotToken", "googleSheetsSyncKey", "syncLock", "automationEpoch", "dailyPauseLedger", "ruleConfirmations", "resumedAdSets", "scaleLedger", "telegramReportProgress", "taskDismissals", "taskAdSets"]);
  const tail = (value) => value.length > 4 ? value.slice(-4) : "";
  const payload = JSON.parse(JSON.stringify(store, (key, value) => {
    if (secretFields.has(key) || key === "schemaVersion") return undefined;
    return typeof value === "string" ? redactText(value, store.settings) : value;
  }));
  if (!exporting) {
    payload.settings.accessTokenHint = tail(store.settings.accessToken);
    payload.settings.telegramBotTokenHint = tail(store.settings.telegramBotToken);
    payload.settings.hasAccessToken = Boolean(store.settings.accessToken);
    payload.settings.hasTelegramBotToken = Boolean(store.settings.telegramBotToken);
  }
  return payload;
}

const GRAPH_ORIGIN = "https://graph.facebook.com";
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);
const PERMISSION_CODES = new Set([10, 200, 294, 299]);

function graphUrl(settings, path, params = {}) {
  const url = new URL("/" + settings.apiVersion + "/" + path, GRAPH_ORIGIN);
  url.search = new URLSearchParams(params).toString();
  return url;
}

function graphError(payload, response) {
  const details = payload?.error || {};
  const code = Number(details.code) || null;
  const status = response?.status ?? null;
  const explicitPermissionError = /requires? .{0,120}permission|insufficient privileges|is not authorized/i.test(details.message || "");
  const kind = code === 190 || code === 102 || status === 401
    ? "token"
    : PERMISSION_CODES.has(code) || (code >= 200 && code <= 299) || status === 403 || explicitPermissionError
      ? "permission" : "request";
  const message = kind === "token"
    ? "Token lỗi/hết hạn. Hãy cập nhật access token trong Thiết lập."
    : kind === "permission"
      ? "Meta từ chối quyền truy cập. Hãy kiểm tra quyền token và quyền trên tài khoản quảng cáo."
      : details.message || "Phản hồi Meta không hợp lệ.";
  return Object.assign(new Error(message), {
    kind,
    code,
    subcode: details.error_subcode ?? null,
    httpStatus: status,
    traceId: details.fbtrace_id ?? null
  });
}

async function graphRequest(settings, target, operation, init = {}, control) {
  const url = new URL(target);
  if (url.origin !== GRAPH_ORIGIN || url.username || url.password) {
    const error = new Error("Meta trả về liên kết phân trang không hợp lệ.");
    await logEvent("meta.failed", error.message, { operation });
    throw error;
  }
  for (const key of ["access_token", "input_token", "appsecret_proof"]) url.searchParams.delete(key);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    control?.beforeAttempt();
    const timeout = AbortSignal.timeout(20000);
    const signal = control?.signal ? AbortSignal.any([timeout, control.signal]) : timeout;
    let failure;
    try {
      const response = await fetch(url, {
        ...init,
        headers: { ...init.headers, Authorization: "Bearer " + settings.accessToken },
        redirect: "error",
        signal
      });
      const payload = await response.json().catch(() => null);
      const nestedRateLimit = operation === "historical_adset_statuses" && payload
        ? Object.values(payload).find((item) => RATE_LIMIT_CODES.has(Number(item?.error?.code)))
        : null;
      if (response.ok && payload && !payload.error && !nestedRateLimit) return payload;
      failure = graphError(nestedRateLimit || payload, response);
      if (control) failure.retryAfterMs = retryAfterMilliseconds(response.headers.get("Retry-After"));
    } catch (_error) {
      control?.signal?.throwIfAborted();
      failure = new Error("Không kết nối được với Meta hoặc yêu cầu đã quá hạn.");
    }
    failure.message = redactText(failure.message, settings);
    const retry = control?.retry !== false && !init.method && attempt < 3 && RATE_LIMIT_CODES.has(failure.code);
    await logEvent(retry ? "meta.rate_limit" : "meta.failed", operation==="messenger_read"
      ? "Không đọc được dữ liệu Messenger." : failure.message, {
      operation,
      attempt: attempt + 1,
      code: failure.code ?? null,
      subcode: failure.subcode ?? null,
      httpStatus: failure.httpStatus ?? null,
      traceId: failure.traceId ?? null
    });
    if (!retry) throw failure;
    await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt + Math.random() * 250));
  }
}

function retryAfterMilliseconds(header) {
  if (!header) return 0;
  return /^\d+$/.test(header) ? Number(header) * 1000 : Math.max(0, Date.parse(header) - Date.now()) || 0;
}

async function graphPages(settings, firstUrl, operation, control) {
  const rows = [];
  const visited = new Set();
  let next = firstUrl;
  while (next) {
    const page = new URL(next, firstUrl);
    for (const key of ["access_token", "input_token", "appsecret_proof"]) page.searchParams.delete(key);
    if (visited.has(page.href)) {
      const error = new Error("Meta trả về liên kết phân trang lặp.");
      await logEvent("meta.failed", error.message, { operation });
      throw error;
    }
    visited.add(page.href);
    const payload = await graphRequest(settings, page, operation, {}, control);
    if (!Array.isArray(payload.data)) {
      const error = new Error("Dữ liệu phân trang của Meta không hợp lệ.");
      await logEvent("meta.failed", error.message, { operation });
      throw error;
    }
    rows.push(...payload.data);
    next = payload.paging?.next;
  }
  return rows;
}

function makeIssue(error) {
  const code = error.code ? " (Meta " + error.code + (error.subcode ? "/" + error.subcode : "") + ")" : "";
  return {
    kind: error.kind || "request",
    code: error.code ?? null,
    message: error.message + code,
    at: new Date().toISOString()
  };
}

function isAuthError(error) {
  return error.kind === "token" || error.kind === "permission";
}
