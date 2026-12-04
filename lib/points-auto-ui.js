(function () {
  'use strict';
  const api = globalThis.LinuxSbPointsAuto;
  const $ = id => document.getElementById(id);
  if (!$('pointsAutoForm')) return;
  let displayed = null, dirty = false, running = false, loading = null, queued = false;
  const formatTime = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai',
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '尚未执行';
  async function request(type, patch) {
    const response = await chrome.runtime.sendMessage({ type, patch });
    if (!response?.ok) throw new Error(response?.error || '自动更新接口尚未加载，请重新加载扩展并刷新本页');
    return response.result;
  }
  function timeField() {
    const daily = $('pointsAutoMode').value === 'daily';
    $('pointsAutoTimeField').hidden = !daily; $('pointsAutoTime').required = daily;
  }
  function render({ config, runtime, accountIds = [], effectiveAccountId = '' }, force = false) {
    if (displayed && config.revision < displayed.revision) return;
    if (!dirty || force) {
      displayed = { ...config }; dirty = false;
      $('pointsAutoMode').value = config.mode; $('pointsAutoTime').value = config.dailyTime;
      $('pointsAutoAccount').replaceChildren(new Option('最近同步账号（首次自动识别）', ''));
      const ids = new Set(accountIds); if (config.accountId) ids.add(config.accountId);
      for (const id of ids) $('pointsAutoAccount').add(new Option(`账号 ${id}`, id));
      $('pointsAutoAccount').value = config.accountId; timeField();
    }
    const busy = ['running', 'cancelling'].includes(runtime.phase);
    const retry = runtime.progress?.retry;
    $('pointsAutoLabel').textContent = runtime.phase === 'cancelling' ? '正在停止同步…' : runtime.phase === 'running'
      ? retry ? `正在重试${retry.label}（${retry.attempt}/${retry.maxAttempts} 次）…`
        : `正在后台同步${runtime.progress ? ` ${runtime.progress.page}/${runtime.progress.total} 页` : '…'}` : api.label(config);
    $('pointsAutoLabel').classList.toggle('auto-error', Boolean(runtime.lastError));
    $('pointsAutoLast').textContent = `上次后台更新：${formatTime(runtime.lastSuccessAt)}${runtime.accountId ? ` · 账号 ${runtime.accountId}` : ''}`;
    $('pointsAutoNext').textContent = busy ? '完成后安排下次更新' : config.mode === 'off' ? '保留手动更新'
      : `${runtime.retryAt ? '失败后补试' : '下次'}：${formatTime(runtime.nextRunAt)}${effectiveAccountId ? ` · 账号 ${effectiveAccountId}` : ''}`;
    $('pointsAutoError').hidden = !runtime.lastError;
    $('pointsAutoError').textContent = runtime.lastError;
    $('pointsAutoRun').disabled = busy || running;
  }
  function load() {
    if (loading) { queued = true; return loading; }
    loading = request('POINTS_AUTO_GET').then(result => render(result)).catch(error => {
      $('pointsAutoLabel').textContent = '自动更新暂不可用'; $('pointsAutoError').hidden = false; $('pointsAutoError').textContent = error.message;
    }).finally(() => { loading = null; if (queued) { queued = false; load(); } });
    return loading;
  }
  $('pointsAutoForm').addEventListener('change', () => { dirty = true; timeField(); });
  $('pointsAutoForm').addEventListener('submit', async event => {
    event.preventDefault(); $('pointsAutoSave').disabled = true; $('pointsAutoMessage').textContent = '正在保存…';
    try {
      const values = { mode: $('pointsAutoMode').value,
        dailyTime: $('pointsAutoMode').value === 'daily' ? $('pointsAutoTime').value : displayed?.dailyTime || api.DEFAULT.dailyTime,
        accountId: $('pointsAutoAccount').value };
      const patch = Object.fromEntries(Object.entries(values).filter(([key, value]) => !displayed || value !== displayed[key]));
      const result = await request('POINTS_AUTO_SAVE', patch); render(result, true);
      $('pointsAutoMessage').textContent = `已保存 · ${api.label(result.config)}`;
    } catch (error) { $('pointsAutoMessage').textContent = error.message; }
    finally { $('pointsAutoSave').disabled = false; }
  });
  $('pointsAutoRun').addEventListener('click', async () => {
    if (dirty) { $('pointsAutoMessage').textContent = '请先保存自动更新设置，再立即更新'; return; }
    running = true; $('pointsAutoRun').disabled = true; $('pointsAutoMessage').textContent = '正在按本节设置的账号同步…';
    try {
      const result = await request('POINTS_AUTO_RUN'); running = false; render(result);
      $('pointsAutoMessage').textContent = result.runtime.lastError ? `更新失败：${result.runtime.lastError}` : '积分流水已更新';
    } catch (error) { $('pointsAutoMessage').textContent = error.message; }
    finally { running = false; load(); }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes[api.CONFIG_KEY] || changes[api.RUNTIME_KEY] || changes.linuxSbTitleAssistantState)) load();
  });
  load();
})();
