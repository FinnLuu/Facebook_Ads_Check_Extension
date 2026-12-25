(function attachHistoryDb(global) {
  const DB_NAME = "adsCommanderHistory";
  const DATA_STORES = ["hourly", "daily"];
  let connection;

  function scopeFor(accountId) {
    const id = String(accountId ?? "");
    return /^\d+$/.test(id) ? id + "/meta-default" : null;
  }

  function request(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function open() {
    if (!connection) {
      const req = global.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        const hourly = db.createObjectStore("hourly", { keyPath: ["scope", "id", "hourStart"] });
        const daily = db.createObjectStore("daily", { keyPath: ["scope", "level", "id", "date"] });
        for (const store of [hourly, daily]) store.createIndex("byScopeDate", ["scope", "date"]);
        daily.createIndex("byLevelDate", ["scope", "level", "date"]);
        const staging = db.createObjectStore("staging", { keyPath: ["scope", "lane", "id", "date"] });
        staging.createIndex("byLane", ["scope", "lane"]);
        db.createObjectStore("jobs", { keyPath: "scope" });
      };
      connection = request(req).then((db) => {
        db.onversionchange = () => { db.close(); connection = null; };
        db.onclose = () => { connection = null; };
        return db;
      }).catch((error) => { connection = null; throw error; });
    }
    return connection;
  }

  async function transaction(names, mode, run) {
    const db = await open();
    const tx = db.transaction(names, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
    let failure;
    const finished = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = (event) => {
        const error = event.target.error;
        if (!failure || error?.name === "QuotaExceededError") failure = error;
      };
      tx.onabort = () => reject(failure || tx.error || new DOMException("Transaction aborted", "AbortError"));
    });
    // A synchronous throw in the transaction body can race the abort event.
    finished.catch(() => {});
    try {
      const stores = Object.fromEntries(names.map((name) => [name, tx.objectStore(name)]));
      const result = await run(stores);
      await finished;
      return result;
    } catch (error) {
      try { tx.abort(); } catch (_error) { /* Already committed or aborted. */ }
      await finished.catch(() => {});
      // Aborting after a synchronous failure causes queued requests to emit
      // AbortError. Preserve the original failure that prompted the abort.
      throw error.name === "AbortError" && failure ? failure : error;
    }
  }

  function each(source, range, callback) {
    return new Promise((resolve, reject) => {
      const req = source.openCursor(range);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return resolve();
        try {
          callback(cursor);
          cursor.continue();
        } catch (error) {
          reject(error);
        }
      };
    });
  }

  function dates(prefix, from = "", to = "\uffff") {
    return IDBKeyRange.bound([...prefix, from], [...prefix, to]);
  }

  function getJob(scope) {
    return transaction(["jobs"], "readonly", ({ jobs }) => request(jobs.get(scope)));
  }

  function editJob(scope, edit) {
    return transaction(["jobs"], "readwrite", async ({ jobs }) => {
      const previous = await request(jobs.get(scope));
      const job = edit(previous);
      if (job) await request(jobs.put(job));
      return job || previous;
    });
  }

  function deleteStage(store, scope, lane) {
    return each(store.index("byLane"), IDBKeyRange.only([scope, lane]), (cursor) => cursor.delete());
  }

  function clear(scope, job) {
    return transaction([...DATA_STORES, "staging", "jobs"], "readwrite", async (stores) => {
      for (const name of DATA_STORES) {
        await each(stores[name].index("byScopeDate"), dates([scope]), (cursor) => cursor.delete());
      }
      for (const lane of DATA_STORES) await deleteStage(stores.staging, scope, lane);
      await request(stores.jobs.put(job));
      return job;
    });
  }

  function restart(scope, generation, next) {
    return transaction(["jobs", "staging"], "readwrite", async ({ jobs, staging }) => {
      const live = await request(jobs.get(scope));
      if (live?.generation !== generation) return null;
      for (const lane of DATA_STORES) await deleteStage(staging, scope, lane);
      await request(jobs.put(next));
      return next;
    });
  }

  function replaceTask(scope, generation, lane, task) {
    return transaction(["jobs", "staging"], "readwrite", async ({ jobs, staging }) => {
      const job = await request(jobs.get(scope));
      if (job?.generation !== generation) return null;
      await deleteStage(staging, scope, lane);
      if (task) job.tasks[lane] = task;
      else delete job.tasks[lane];
      await request(jobs.put(job));
      return job;
    });
  }

  function saveSnapshot(scope, generation, rows, hourStart) {
    return transaction(["jobs", "hourly", "staging"], "readwrite", async ({ jobs, hourly, staging }) => {
      const job = await request(jobs.get(scope));
      if (job?.generation !== generation || (job.lastHour != null && job.lastHour > hourStart)) return null;
      const existing = await Promise.all(rows.map((row) => request(hourly.get([scope, row.id, hourStart]))));
      rows.forEach((row, index) => {
        if (!existing[index] || existing[index].at <= row.at) hourly.put(row);
      });
      if (job.tasks.hourly?.hourStart <= hourStart) {
        await deleteStage(staging, scope, "hourly");
        delete job.tasks.hourly;
      }
      job.lastHour = hourStart;
      await request(jobs.put(job));
      return job;
    });
  }

  function savePage(scope, generation, lane, ticket, rows, last, advance, emptyRows = []) {
    return transaction(["jobs", "staging", lane], "readwrite", async (stores) => {
      const { jobs, staging } = stores;
      const job = await request(jobs.get(scope));
      const task = job?.tasks[lane];
      if (job?.generation !== generation || !task || task.key !== ticket.key || task.step !== ticket.step) return null;

      // Pages are invisible to readers until the entire segment has been fetched.
      for (const row of rows) staging.put({ ...row, lane });

      if (last) {
        const target = stores[lane];
        if (lane === "daily") {
          await each(target.index("byLevelDate"), dates([scope, task.level], task.since, task.until), (cursor) => cursor.delete());
        }
        const observed = new Set();
        await each(staging.index("byLane"), IDBKeyRange.only([scope, lane]), (cursor) => {
          const { lane: _lane, ...row } = cursor.value;
          observed.add(row.id);
          target.put(row);
          cursor.delete();
        });
        for (const row of emptyRows) {
          if (!observed.has(row.id)) await request(target.put(row));
        }
        advance(job, task);
      } else {
        task.step += 1;
      }
      job.retryAt = 0;
      job.rateCount = 0;
      await request(jobs.put(job));
      return job;
    });
  }

  function readRows(scope, lane, from, to, level) {
    return transaction([lane], "readonly", (stores) => {
      const byLevel = lane === "daily" && level;
      const index = stores[lane].index(byLevel ? "byLevelDate" : "byScopeDate");
      return request(index.getAll(dates(byLevel ? [scope, level] : [scope], from, to)));
    });
  }

  function cleanBefore(scope, cutoff) {
    return transaction(DATA_STORES, "readwrite", async (stores) => {
      for (const name of DATA_STORES) {
        await each(stores[name].index("byScopeDate"), IDBKeyRange.bound([scope, ""], [scope, cutoff], false, true),
          (cursor) => cursor.delete());
      }
    });
  }

  function evictOldest(scope, generation) {
    return transaction(["jobs", ...DATA_STORES, "staging"], "readwrite", async (stores) => {
      const job = await request(stores.jobs.get(scope));
      if (job?.generation !== generation) return 0;
      let days = 0;
      for (; days < 3; days += 1) {
        const first = await Promise.all(DATA_STORES.map((name) =>
          request(stores[name].index("byScopeDate").openKeyCursor(dates([scope])))));
        const oldest = first.map((cursor) => cursor?.key[1]).filter(Boolean).sort()[0];
        if (!oldest) break;
        for (const name of DATA_STORES) {
          await each(stores[name].index("byScopeDate"), IDBKeyRange.only([scope, oldest]), (cursor) => cursor.delete());
        }
      }
      if (!days) {
        // Only staged pages remain. Discard their checkpoints as a single unit.
        for (const lane of DATA_STORES) {
          await deleteStage(stores.staging, scope, lane);
          if (job.tasks[lane]) job.tasks[lane].step = 0;
        }
        await request(stores.jobs.put(job));
      }
      return days;
    });
  }

  async function estimate(scope) {
    // Prefer the browser's IndexedDB usage estimate. With no per-type estimate
    // use row counts and an approximate serialized record size.
    try {
      const result = await global.navigator?.storage?.estimate();
      if (Number.isFinite(result?.usageDetails?.indexedDB)) return result.usageDetails.indexedDB;
    } catch (_error) { /* Fall back to the record-count estimate. */ }
    return transaction([...DATA_STORES, "staging"], "readonly", async (stores) => {
      const counts = await Promise.all([
        request(stores.hourly.index("byScopeDate").count(dates([scope]))),
        request(stores.daily.index("byScopeDate").count(dates([scope]))),
        ...DATA_STORES.map((lane) => request(stores.staging.index("byLane").count(IDBKeyRange.only([scope, lane]))))
      ]);
      return counts[0] * 300 + counts[1] * 220 + (counts[2] + counts[3]) * 275;
    });
  }

  global.AdsCommanderHistoryDb = {
    scopeFor, getJob, editJob, clear, restart, replaceTask, saveSnapshot, savePage, readRows, cleanBefore, evictOldest, estimate
  };
})(globalThis);
