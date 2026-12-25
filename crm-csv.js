(function attachCrmCsv(scope) {
  const MAX_BYTES = 1024 * 1024;
  const MAX_ROWS = 5000;
  const columns = ["date", "campaign_id", "campaign_name", "orders", "revenue", "cogs"];

  function parseCsv(source) {
    if (typeof source !== "string" || new TextEncoder().encode(source).length > MAX_BYTES) {
      throw new Error("CSV vượt giới hạn 1 MiB.");
    }
    const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const records = [];
    let cells = [];
    let cell = "";
    let quoted = false;
    let closed = false;
    let invalidSyntax = false;
    let start = 1;
    let line = 1;
    function pushCell() {
      cells.push(cell.trim());
      cell = "";
      closed = false;
    }
    for (let index = 0; index <= text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (char === undefined) {
          pushCell();
          records.push({ line: start, cells, invalidSyntax: true });
          break;
        }
        if (char === '"' && text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else if (char === '"') {
          quoted = false;
          closed = true;
        } else {
          cell += char;
          if (char === "\n") line += 1;
        }
        continue;
      }
      if (char === "," || char === "\n" || char === undefined) {
        pushCell();
        if (char !== ",") {
          if (cells.length > 1 || cells[0] || invalidSyntax) records.push({ line: start, cells, invalidSyntax });
          if (records.length > MAX_ROWS + 1) throw new Error("CSV vượt giới hạn 5.000 dòng dữ liệu.");
          cells = [];
          invalidSyntax = false;
          line += 1;
          start = line;
        }
      } else if (char === '"' && !cell && !closed) quoted = true;
      else if (char === '"' || closed) invalidSyntax = true;
      else cell += char;
    }
    const headerRecord = records.shift();
    const header = headerRecord?.cells.map((value) => value.toLowerCase()) || [];
    if (!header.length || headerRecord.invalidSyntax || new Set(header).size !== header.length || header.some((name) => !columns.includes(name))
      || !["date", "orders", "revenue"].every((name) => header.includes(name))
      || !["campaign_id", "campaign_name"].some((name) => header.includes(name))) {
      throw new Error("Dòng 1: cần các cột date, orders, revenue và campaign_id hoặc campaign_name. Cột tùy chọn: cogs.");
    }
    if (!records.length) throw new Error("CSV chưa có dòng dữ liệu.");
    if (records.length > MAX_ROWS) throw new Error("CSV vượt giới hạn 5.000 dòng dữ liệu.");
    return records.map(({ line, cells: values, invalidSyntax }) => ({
      line,
      input: Object.fromEntries(header.map((name, index) => [name, values[index] ?? ""])),
      invalidWidth: values.length !== header.length,
      invalidSyntax
    }));
  }

  function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "0001-01-01") return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  function crmKey(row) {
    return row.campaignId + "/" + row.date;
  }

  function exportCsv(rows) {
    return ["date,campaign_id,orders,revenue,cogs", ...rows.map((row) =>
      [row.date, row.campaignId, row.orders, row.revenue, row.cogs ?? ""].join(","))].join("\r\n") + "\r\n";
  }

  scope.AdsCommanderCrmCsv = { MAX_BYTES, parseCsv, validDate, crmKey, exportCsv };
})(typeof self === "object" ? self : globalThis);
