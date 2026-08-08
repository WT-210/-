const statusElement = document.getElementById("status");
const pageTitle = document.getElementById("page-title");
const state = { view: "overview", sessions: [], sessionId: undefined, models: [], staged: [], report: undefined, sse: undefined, sseAttempt: 0, pending: false };

async function callApi(path, options = {}) {
  const response = await fetch(path, { credentials: "include", ...options, headers: { accept: "application/json", ...(options.headers ?? {}) } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(payload.error ?? `${path} 返回 ${response.status}`), { payload, status: response.status });
  return payload;
}

function setStatus(text, stateName = "ok") { if (statusElement) { statusElement.textContent = text; statusElement.dataset.state = stateName; } }
function setPending(button, pending) { if (button) { button.disabled = pending; button.dataset.pending = pending ? "true" : "false"; } }
function esc(value) { return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;"); }

function showView(view) {
  state.view = view;
  document.querySelectorAll(".view").forEach((element) => element.classList.toggle("active", element.id === `view-${view}`));
  document.querySelectorAll("[data-view-target]").forEach((button) => button.classList.toggle("active", button.dataset.viewTarget === view));
  const active = document.querySelector(`#view-${view} h2`);
  if (pageTitle && active) pageTitle.textContent = active.textContent;
}

async function refreshOverview() {
  try {
    const [health, deadlines, staged] = await Promise.all([callApi("/api/health"), callApi("/api/deadlines"), callApi("/api/staging")]);
    setStatus(`已连接 · 版本 ${health.version}`);
    const items = [deadlines.md5Deadline, deadlines.fileDeadline];
    document.querySelectorAll("#deadlines strong").forEach((element, index) => { element.textContent = index < 2 ? formatDate(items[index]) : deadlines.phase; });
    state.staged = staged.files ?? [];
    renderStaged();
    document.getElementById("network-dot").style.background = "var(--ok)";
    document.getElementById("network-label").textContent = "联网策略已接入";
  } catch (error) { setStatus(`连接失败：${error.message}`, "bad"); }
}
function formatDate(value) { return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "未知"; }

async function loadModels() { try { state.models = (await callApi("/api/chat/models")).models ?? []; const select = document.getElementById("model-select"); select.innerHTML = state.models.map((model) => `<option value="${esc(`${model.providerID}|${model.modelID}`)}">${esc(model.name)} · ${esc(model.providerID)}/${esc(model.modelID)}</option>`).join("") || "<option>暂无模型</option>"; } catch (error) { setStatus(`模型加载失败：${error.message}`, "bad"); } }
async function loadSessions() { try { state.sessions = (await callApi("/api/chat/sessions")).sessions ?? []; renderSessions(); if (state.sessions.length > 0 && !state.sessionId) await selectSession(state.sessions[0].id); } catch (error) { setStatus(`会话加载失败：${error.message}`, "bad"); } }
function renderSessions() { document.getElementById("session-list").innerHTML = state.sessions.map((session) => `<button class="session-button ${session.id === state.sessionId ? "active" : ""}" data-session-id="${esc(session.id)}">${esc(session.title || session.id)}</button>`).join("") || `<p class="muted">暂无会话</p>`; document.querySelectorAll("[data-session-id]").forEach((button) => button.addEventListener("click", () => selectSession(button.dataset.sessionId))); }
async function selectSession(id) { state.sessionId = id; renderSessions(); try { const payload = await callApi(`/api/chat/sessions/${encodeURIComponent(id)}/messages`); document.getElementById("message-list").innerHTML = payload.messages.flatMap((message) => message.parts.filter((part) => part.type === "text").map((part) => `<article class="message ${message.info.role}"><div class="message-role">${message.info.role === "user" ? "队员" : "AI"}</div><div>${esc(part.text)}</div></article>`)).join("") || `<p class="muted">暂无消息</p>`; } catch (error) { setStatus(`消息加载失败：${error.message}`, "bad"); } }

async function newSession() { const title = window.prompt("会话标题", "数模建模"); if (!title) return; try { const payload = await callApi("/api/chat/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) }); state.sessions.unshift(payload.session); await selectSession(payload.session.id); renderSessions(); } catch (error) { setStatus(`新建会话失败：${error.message}`, "bad"); } }
async function sendPrompt(form) { if (!state.sessionId || state.pending) return; const input = document.getElementById("prompt-input"); const selected = (document.getElementById("model-select").value || "|").split("|"); const button = form.querySelector("button"); state.pending = true; setPending(button, true); try { await callApi(`/api/chat/sessions/${encodeURIComponent(state.sessionId)}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: input.value, providerID: selected[0], modelID: selected[1], stage: document.getElementById("stage-select").value }) }); input.value = ""; setStatus("消息已发送，等待事件流"); } catch (error) { setStatus(`发送失败：${error.message}`, "bad"); } finally { state.pending = false; setPending(button, false); } }

async function upload(kind) { const input = document.getElementById(kind === "paper" ? "paper-file" : "support-file"); const file = input.files[0]; if (!file) return setStatus("请先选择文件", "bad"); const button = document.querySelector(`[data-upload="${kind}"]`); setPending(button, true); try { const payload = await callApi(`/api/staging/${kind}?filename=${encodeURIComponent(file.name)}`, { method: "PUT", body: file }); state.staged = state.staged.filter((item) => item.kind !== kind).concat(payload.file); document.getElementById(`${kind}-meta`).textContent = `${payload.file.filename} · ${payload.file.size} bytes`; renderStaged(); setStatus(`${kind === "paper" ? "论文" : "支撑材料"}已暂存`); } catch (error) { setStatus(`上传失败：${error.message}`, "bad"); } finally { setPending(button, false); } }
async function runCompliance(button) { setPending(button, true); try { const payload = await callApi("/api/compliance/check", { method: "POST" }); state.report = payload.report; renderCompliance(); setStatus("体检完成"); } catch (error) { setStatus(`体检失败：${error.message}`, "bad"); } finally { setPending(button, false); } }
function renderCompliance() { const report = state.report; if (!report) return; const summary = report.summary; document.getElementById("compliance-summary").textContent = `通过 ${summary.pass} · 失败 ${summary.fail} · 人工 ${summary.manual} · 不可用 ${summary.unavailable}`; document.getElementById("compliance-results").innerHTML = report.findings.map((finding) => `<article class="finding ${finding.status}"><div class="finding-head"><strong>${esc(finding.id)} · ${esc(finding.title)}</strong><span class="status-badge ${finding.status}">${esc(finding.status)}</span></div><p>${esc(finding.detail)}</p><small>${esc(finding.location || "全文")}</small></article>`).join(""); }
function renderStaged() { const node = document.getElementById("staged-files"); node.innerHTML = `<h3>当前暂存文件</h3><table class="data-table"><thead><tr><th>类型</th><th>文件名</th><th>大小</th><th>MD5</th></tr></thead><tbody>${state.staged.map((file) => `<tr><td>${esc(file.kind)}</td><td>${esc(file.filename)}</td><td>${esc(file.size)}</td><td>${esc(file.md5)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">暂无暂存文件</td></tr>`}</tbody></table>`; }
async function loadLog() { try { const payload = await callApi("/api/ai-reviews"); const validation = payload.validation; document.getElementById("log-validation").textContent = validation.valid ? "人工核验已完整，可以导出。" : `尚缺：审查 ${validation.missingReviews.length} 条，核验说明 ${validation.missingVerification.length} 条。`; document.getElementById("log-validation").className = `callout ${validation.valid ? "success" : "danger"}`; document.getElementById("ai-log-list").innerHTML = (payload.entries ?? []).map((entry) => { const review = (payload.reviews ?? []).find((item) => item.entryId === entry.id) ?? {}; return `<article class="log-entry"><div class="log-head"><strong>${esc(entry.stage)} · ${esc(entry.model)}</strong><small>${esc(entry.id)}</small></div><p>${esc(entry.output || entry.prompt)}</p><form class="review-form" data-review-entry="${esc(entry.id)}"><select name="decision"><option value="adopted" ${review.decision === "adopted" ? "selected" : ""}>采纳</option><option value="modified" ${review.decision === "modified" ? "selected" : ""}>修改后采纳</option><option value="rejected" ${review.decision === "rejected" ? "selected" : ""}>不采纳</option></select><input name="reviewer" placeholder="审查人" value="${esc(review.reviewer || "")}" required><input name="verification" placeholder="人工核验说明" value="${esc(review.verification || "")}"><button class="button secondary" type="submit">保存</button></form></article>`; }).join("") || `<p class="muted">暂无 AI 日志</p>`; document.querySelectorAll("[data-review-entry]").forEach((form) => form.addEventListener("submit", saveReview)); } catch (error) { setStatus(`日志加载失败：${error.message}`, "bad"); } }
async function saveReview(event) { event.preventDefault(); const form = event.currentTarget; const data = Object.fromEntries(new FormData(form)); try { await callApi("/api/ai-reviews", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...data, entryId: form.dataset.reviewEntry }) }); await loadLog(); setStatus("审查记录已保存"); } catch (error) { setStatus(`保存失败：${error.message}`, "bad"); } }
async function exportReport() { try { await callApi("/api/ai-report/export", { method: "POST" }); setStatus("详情 PDF 已导出"); } catch (error) { setStatus(error.payload?.validation ? "仍有未完成的人工核验" : `导出失败：${error.message}`, "bad"); } }
async function revalidateMd5() { try { const payload = await callApi("/api/md5/revalidate", { method: "POST" }); document.getElementById("md5-records").innerHTML = `<h3>MD5 登记</h3><table class="data-table"><thead><tr><th>文件</th><th>登记人</th><th>MD5</th><th>状态</th></tr></thead><tbody>${(payload.records ?? []).map((record) => `<tr><td>${esc(record.filename)}</td><td>${esc(record.actor)}</td><td>${esc(record.md5)}</td><td class="${record.valid ? "success" : "danger"}">${record.valid ? "有效" : esc(record.invalidReason)}</td></tr>`).join("") || `<tr><td colspan="4">暂无登记</td></tr>`}</tbody></table>`; setStatus("MD5 已重新核验"); } catch (error) { setStatus(`MD5 核验失败：${error.message}`, "bad"); } }
// EventSource automatically sends Last-Event-ID on reconnect; resync tells us to refetch history.
function connectEvents() { const source = new EventSource("/api/chat/events"); state.sse = source; source.addEventListener("network.permission", (event) => showPermission(JSON.parse(event.data))); source.addEventListener("network.source-warning", (event) => addAlert(JSON.parse(event.data))); source.addEventListener("resync", () => { if (state.sessionId) selectSession(state.sessionId); }); source.onerror = () => { source.close(); const delay = Math.min(10000, 500 * 2 ** state.sseAttempt++); setTimeout(connectEvents, delay); }; source.onopen = () => { state.sseAttempt = 0; }; }
function showPermission(payload) { const dialog = document.getElementById("permission-dialog"); document.getElementById("permission-detail").textContent = `${payload.decision.domain || "未知域名"}：${payload.decision.reason}`; dialog.dataset.sessionId = payload.permission.sessionID; dialog.dataset.permissionId = payload.permission.id; dialog.showModal(); }
function addAlert(value) { const node = document.getElementById("alerts"); const item = document.createElement("p"); item.textContent = `红区来源：${value.url || value.domain || "未知"}`; node.prepend(item); }

document.querySelectorAll("[data-view-target]").forEach((button) => button.addEventListener("click", () => showView(button.dataset.viewTarget)));
document.querySelector("[data-action=refresh]").addEventListener("click", refreshOverview);
document.querySelector("[data-action=new-session]").addEventListener("click", newSession);
document.querySelector("[data-action=run-compliance]").addEventListener("click", (event) => runCompliance(event.currentTarget));
document.querySelector("[data-action=refresh-log]").addEventListener("click", loadLog);
document.querySelector("[data-action=export-report]").addEventListener("click", exportReport);
document.querySelector("[data-action=revalidate-md5]").addEventListener("click", revalidateMd5);
document.querySelectorAll("[data-upload]").forEach((button) => button.addEventListener("click", () => upload(button.dataset.upload)));
document.getElementById("prompt-form").addEventListener("submit", (event) => { event.preventDefault(); sendPrompt(event.currentTarget); });
document.querySelectorAll("[data-permission-response]").forEach((button) => button.addEventListener("click", async (event) => { const dialog = document.getElementById("permission-dialog"); const response = event.currentTarget.dataset.permissionResponse; try { await callApi(`/api/chat/permissions/${encodeURIComponent(dialog.dataset.permissionId)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: dialog.dataset.sessionId, response }) }); dialog.close(); } catch (error) { setStatus(`权限处理失败：${error.message}`, "bad"); } }));

await refreshOverview();
await Promise.all([loadModels(), loadSessions(), loadLog()]);
connectEvents();
showView("overview");
