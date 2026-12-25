(function attachMonitoringDb(global) {
  const NAME = "adsCommanderMonitoring";
  const MAX_REPORTS = 3;
  const REPORT_TTL = 48 * 3600000;
  const STATE_TTL = 30 * 86400000;
  const MAX_BYTES = 8 * 1024 * 1024;
  let opening;

  function request(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function open() {
    if (!opening) {
      const req = global.indexedDB.open(NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("cache", { keyPath: ["accountId", "key"] });
      opening = request(req).then((db) => {
        db.onversionchange = () => { db.close(); opening = null; };
        db.onclose = () => { opening = null; };
        return db;
      }).catch((error) => { opening = null; throw error; });
    }
    return opening;
  }

  async function read(accountId, key) {
    const db = await open();
    return (await request(db.transaction("cache").objectStore("cache").get([accountId, key])))?.value;
  }

  async function write(accountId, entries, now) {
    const encoder = new TextEncoder();
    const incoming = Object.entries(entries).map(([key, value]) => ({
      accountId, key, value, updatedAt: now, bytes: encoder.encode(JSON.stringify(value)).byteLength
    }));
    const total = incoming.reduce((size, record) => size + record.bytes, 0);
    if (total > MAX_BYTES) throw new DOMException("Kỳ báo cáo vượt dung lượng cache giám sát.", "QuotaExceededError");
    const db = await open();
    const tx = db.transaction("cache", "readwrite");
    const store = tx.objectStore("cache");
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new DOMException("Cache chưa được ghi.", "AbortError"));
    });
    done.catch(() => {});
    try {
      const keys = new Set(incoming.map((record) => record.key));
      const retained = [];
      await new Promise((resolve, reject) => {
        const req = store.openCursor();
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) { resolve(); return; }
          const { accountId: owner, key, updatedAt, bytes } = cursor.value;
          const report = key.startsWith("report/");
          if (now - updatedAt > (report ? REPORT_TTL : STATE_TTL)) cursor.delete();
          else if (owner !== accountId || !keys.has(key)) retained.push({ owner, key, updatedAt, bytes, report });
          cursor.continue();
        };
      });
      const ownReports = retained.filter((record) => record.owner === accountId && record.report)
        .sort((left, right) => right.updatedAt - left.updatedAt);
      const maxOld = MAX_REPORTS - incoming.filter((record) => record.key.startsWith("report/")).length;
      const expired = new Set(ownReports.slice(Math.max(0, maxOld)));
      let retainedSize = total + retained.reduce((size, record) => size + (expired.has(record) ? 0 : record.bytes), 0);
      const oldest = retained.filter((record) => !expired.has(record))
        .sort((left, right) => Number(right.report) - Number(left.report) || left.updatedAt - right.updatedAt);
      for (const record of oldest) {
        if (retainedSize <= MAX_BYTES) break;
        expired.add(record);
        retainedSize -= record.bytes;
      }
      for (const record of expired) store.delete([record.owner, record.key]);
      for (const record of incoming) store.put(record);
      await done;
    } catch (error) {
      try { tx.abort(); } catch (_error) { /* Browser already ended the transaction. */ }
      await done.catch(() => {});
      throw error;
    }
  }

  global.AdsCommanderMonitoringDb = { read, write };
})(globalThis);
