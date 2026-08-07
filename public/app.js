// 原生 ES 模块，无打包器。浏览器直接加载。
// Task 11 会在此基础上构建五个视图；当前只验证认证与健康检查链路可用。

const statusElement = document.getElementById("status");

/** 统一的 API 调用。凭据由浏览器的 Basic 认证会话携带，前端不持有密码。 */
async function callApi(path) {
  const response = await fetch(path, { headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`${path} 返回 ${response.status}`);
  }
  return await response.json();
}

function setStatus(text, state) {
  if (statusElement === null) return;
  statusElement.textContent = text;
  statusElement.dataset.state = state;
}

async function refreshHealth() {
  try {
    const health = await callApi("/api/health");
    setStatus(`已连接 · 版本 ${health.version}`, "ok");
  } catch (error) {
    setStatus(`连接失败：${error.message}`, "bad");
  }
}

await refreshHealth();
