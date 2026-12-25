let todayTasksVersion = 0;
let todayTasksData = null;
let todayTasksTimer;

function bindTodayTasks() {
  document.getElementById("today-tasks-list").addEventListener("click", withErrors(async (event) => {
    const button = event.target.closest("button[data-task-action]");
    if (!button || !todayTasksData) return;
    const task = todayTasksData.tasks.find((item) => item.key === button.dataset.taskKey);
    if (!task) return;
    const { action } = task;
    button.disabled = true;
    try {
      if (button.dataset.taskAction === "dismiss") {
        const request = ++todayTasksVersion;
        const { accountId, date } = todayTasksData;
        const result = await sendMessage({ type: "dismiss-today-task", accountId, date, key: task.key });
        if (request === todayTasksVersion) {
          showTodayTasks(result);
          scheduleTodayTasks();
        }
      } else if (action?.type === "settings") {
        await sendMessage({ type: "open-settings" });
      } else if (action?.type === "details") {
        openDashboardSection(action.section);
      } else if (action?.type === "resume") {
        await sendMessage({ type: "resume-adset", adSetId: action.id, operationId: action.operationId });
        await refresh();
        toast("Đã bật lại ad set.");
      }
    } finally {
      button.disabled = false;
    }
  }));
}

function showTodayTasks(data) {
  todayTasksData = data;
  updateDashboardQueueBadge();
  const date = document.getElementById("today-tasks-date");
  date.textContent = data.accountId ? data.date : "";
  const list = document.getElementById("today-tasks-list");
  if (!data.tasks.length) {
    list.innerHTML = "<p>Chưa có việc cần làm.</p>";
    return;
  }
  const actionLabels = { settings: "Mở thiết lập", details: "Mở chi tiết", resume: "Bật lại ad set" };
  const button = (type, task, label) => '<button type="button" class="action-button muted" data-task-action="'
    + type + '" data-task-key="' + escapeHtml(task.key) + '">' + escapeHtml(label) + '</button>';
  list.innerHTML = data.tasks.map((task) => '<article class="today-task"><div><p class="today-task-title">'
    + '<span class="today-task-priority' + (task.priority === "Gấp" ? " urgent" : "") + '">'
    + escapeHtml(task.priority) + '</span><strong>' + escapeHtml(task.object) + '</strong></p><p>'
    + escapeHtml(task.reason) + '</p></div><div class="today-task-actions">'
    + (actionLabels[task.action?.type] ? button("act", task, actionLabels[task.action.type]) : "")
    + button("dismiss", task, "Bỏ qua") + '</div></article>').join("");
}

async function refreshTodayTasks() {
  const version = ++todayTasksVersion;
  const previous = todayTasksData;
  if (previous && latestStore.settings.adAccountId !== previous.accountId) {
    showTodayTasks({ accountId: "", date: "", tasks: [] });
  }
  try {
    const result = await sendMessage({ type: "get-today-tasks" });
    if (version === todayTasksVersion) showTodayTasks(result);
  } catch (_error) {
    if (version === todayTasksVersion) {
      todayTasksData = null;
      updateDashboardQueueBadge();
      document.getElementById("today-tasks-list").textContent = "Chưa đọc được danh sách việc từ dữ liệu local.";
    }
  } finally {
    if (version === todayTasksVersion) {
      scheduleTodayTasks();
    }
  }
}

function scheduleTodayTasks() {
  clearTimeout(todayTasksTimer);
  todayTasksTimer = setTimeout(refreshTodayTasks, 60000);
}
