(function attachCrmDb(scope) {
  const DB_NAME = "ads-commander-crm";
  let opening;

  function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        database.createObjectStore("sales", { keyPath: ["accountId", "campaignId", "date"] }).createIndex("account", "accountId");
        database.createObjectStore("imports", { autoIncrement: true }).createIndex("account", "accountId");
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => { database.close(); opening = null; };
        resolve(database);
      };
    }).catch((error) => { opening = null; throw error; });
    return opening;
  }

  async function list(accountId, storeName = "sales") {
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(storeName).objectStore(storeName).index("account").getAll(accountId);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function apply(accountId, changes, entry) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["sales", "imports"], "readwrite");
      const sales = transaction.objectStore("sales");
      let conflict = false;
      let failure;
      let remaining = changes.length;
      transaction.oncomplete = () => resolve(true);
      transaction.onabort = () => conflict ? resolve(false)
        : reject(failure || transaction.error || new Error("Không thể lưu dữ liệu CRM."));
      const write = () => {
        try {
          for (const { row, remove } of changes) {
            if (remove) sales.delete([accountId, row.campaignId, row.date]);
            else sales.put({ ...row, accountId });
          }
          if (entry) transaction.objectStore("imports").add({ ...entry, accountId });
        } catch (error) {
          failure = error;
          transaction.abort();
        }
      };
      if (!remaining) write();
      for (const change of changes) {
        const check = sales.get([accountId, change.row.campaignId, change.row.date]);
        check.onsuccess = () => {
          if ((check.result?.revision ?? null) !== change.expected) {
            conflict = true;
            transaction.abort();
          } else if (--remaining === 0) write();
        };
      }
    });
  }

  scope.AdsCommanderCrmDb = { list, apply };
})(typeof self === "object" ? self : globalThis);
