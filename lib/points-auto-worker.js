(function () {
  'use strict';
  const api = globalThis.LinuxSbPointsAuto, store = globalThis.LinuxSbStoreWorker;
  let activePromise = null, activeId = '', mutations = Promise.resolve();
  const serialize = fn => { const next = mutations.then(fn); mutations = next.catch(() => {}); return next; };
  async function raw() {
    const data = await chrome.storage.local.get([api.CONFIG_KEY, api.RUNTIME_KEY]);
    return { exists: Boolean(data[api.CONFIG_KEY]), config: api.normalize(data[api.CONFIG_KEY]), runtime: {
      phase: 'idle', requestId: '', accountId: '', lastAttemptAt: '', lastSuccessAt: '', lastError: '', nextRunAt: 0, progress: null,
      retryCount: 0, retryAt: 0,
      ...data[api.RUNTIME_KEY]
    } };
  }
  async function alarm(config, runtime) {
    if (config.mode === 'off') { await chrome.alarms.clear(api.ALARM); return; }
    const when = Math.max(Date.now() + 1000, runtime.nextRunAt);
    const current = await chrome.alarms.get(api.ALARM);
    if (!current || Math.abs(current.scheduledTime - when) > 1000 || current.periodInMinutes) await chrome.alarms.create(api.ALARM, { when });
  }
  const ready = (async () => {
    const { exists, config, runtime } = await raw();
    if (['running', 'cancelling'].includes(runtime.phase)) {
      await globalThis.LinuxSbOffscreen.reset();
      runtime.phase = 'idle'; runtime.requestId = ''; runtime.progress = null;
      runtime.lastError = config.mode === 'off' ? '' : '上次自动同步被中断，将重新尝试；原有数据保留';
      runtime.nextRunAt = config.mode === 'off' ? 0 : Date.now() + 60000;
    }
    if (config.mode === 'off') { runtime.nextRunAt = 0; runtime.retryAt = 0; runtime.retryCount = 0; }
    else if (!Number.isFinite(runtime.nextRunAt) || !runtime.nextRunAt) {
      runtime.nextRunAt = api.nextAt(config);
      if (!exists) {
        const cached = await store.request('GET');
        const lastSync = Date.parse(cached.sync.pointsRows?.updatedAt || '');
        if (cached.userId && (!Number.isFinite(lastSync) || Date.now() - lastSync >= 86400000)) runtime.nextRunAt = Date.now() + 1000;
      }
    }
    await chrome.storage.local.set({ [api.CONFIG_KEY]: config, [api.RUNTIME_KEY]: runtime });
    await alarm(config, runtime);
  })();
  async function read() { await ready; return raw(); }
  async function status() {
    const { config, runtime } = await read();
    const snapshot = await store.request('GET');
    return { config, runtime, accountIds: await store.request('ACCOUNTS'), effectiveAccountId: config.accountId || snapshot.userId || runtime.accountId };
  }
  async function finishCancelled(runtime, id) {
    if (runtime.requestId === id) {
      runtime.phase = 'idle'; runtime.requestId = ''; runtime.progress = null;
      await chrome.storage.local.set({ [api.RUNTIME_KEY]: runtime });
    }
  }
  function run(manual = false) {
    if (activePromise) return activePromise;
    activePromise = (async () => {
      await ready;
      const initial = await serialize(async () => {
        const { config, runtime } = await read();
        if (!manual && (config.mode === 'off' || runtime.nextRunAt > Date.now() + 1000)) {
          await alarm(config, runtime); return null;
        }
        const selected = config.accountId ? { userId: config.accountId } : {};
        const snapshot = await store.request('GET', selected);
        activeId = crypto.randomUUID();
        if (manual) runtime.retryCount = 0;
        Object.assign(runtime, { phase: 'running', requestId: activeId, accountId: snapshot.userId,
          lastAttemptAt: new Date().toISOString(), lastError: '', progress: null, retryAt: 0 });
        await chrome.storage.local.set({ [api.RUNTIME_KEY]: runtime });
        return { config, snapshot, id: activeId };
      });
      if (!initial) return status();
      const { config, snapshot, id } = initial;
      try {
        const response = await globalThis.LinuxSbOffscreen.run('POINTS_SCAN', { requestId: id, expectedUserId: snapshot.userId }, async () => {
          if ((await read()).config.revision !== config.revision) throw new Error('自动更新设置已变化，本次任务已取消');
        });
        await serialize(async () => {
          const latest = await read();
          if (latest.config.revision !== config.revision) { await finishCancelled(latest.runtime, id); return; }
          const result = response.result;
          if (!/^\d+$/.test(result?.userId || '') || (snapshot.userId && result.userId !== snapshot.userId)) throw new Error('同步账号不匹配，原有数据保留');
          if (snapshot.userId && result.generation !== snapshot.historyGeneration) throw new Error('统计已被清除，本次旧同步结果未保存');
          if (!config.accountId) {
            const current = await store.request('GET');
            if (snapshot.userId && current.userId && current.userId !== snapshot.userId) throw new Error('同步期间统计账号已变化，原有数据保留');
          }
          await store.request('HISTORY', { userId: result.userId, generation: result.generation,
            pointsRows: result.pointsRows, historyRows: result.historyRows, sync: result.sync,
            currentPoints: result.points, balanceVersion: snapshot.updatedAt, activateIfEmpty: true });
          Object.assign(latest.runtime, { phase: 'idle', requestId: '', accountId: result.userId, progress: null,
            lastSuccessAt: new Date().toISOString(), lastError: '', nextRunAt: api.nextAt(latest.config), retryCount: 0, retryAt: 0 });
          await chrome.storage.local.set({ [api.RUNTIME_KEY]: latest.runtime });
          await alarm(latest.config, latest.runtime);
        });
      } catch (error) {
        await serialize(async () => {
          const latest = await read();
          if (latest.config.revision !== config.revision) { await finishCancelled(latest.runtime, id); return; }
          if (snapshot.userId) {
            const cached = await store.request('GET', { userId: snapshot.userId });
            await store.request('HISTORY', { userId: snapshot.userId, generation: snapshot.historyGeneration,
              sync: { pointsRows: { ...cached.sync.pointsRows, error: error.message } } }).catch(() => {});
          }
          Object.assign(latest.runtime, { phase: 'idle', requestId: '', progress: null, lastError: error.message,
            ...api.afterFailure(latest.config, latest.runtime, error) });
          await chrome.storage.local.set({ [api.RUNTIME_KEY]: latest.runtime });
          await alarm(latest.config, latest.runtime);
        });
      } finally { activeId = ''; }
      return status();
    })().finally(() => { activePromise = null; });
    return activePromise;
  }
  async function save(patch) {
    await ready;
    return serialize(async () => {
      const { config: old, runtime } = await read(), config = api.patch(old, patch || {});
      if (config.revision === old.revision) return { config, runtime };
      runtime.nextRunAt = api.nextAt(config); runtime.lastError = ''; runtime.retryCount = 0; runtime.retryAt = 0;
      if (activeId) {
        runtime.phase = 'cancelling';
        chrome.runtime.sendMessage({ type: 'POINTS_SCAN_CANCEL', target: 'offscreen', requestId: activeId }).catch(() => {});
      }
      await chrome.storage.local.set({ [api.CONFIG_KEY]: config, [api.RUNTIME_KEY]: runtime });
      await alarm(config, runtime);
      return { config, runtime };
    });
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === 'POINTS_AUTO_PROGRESS') {
      if (sender.url !== chrome.runtime.getURL('market-offscreen.html') || message.requestId !== activeId) return undefined;
      serialize(async () => {
        const { runtime } = await read();
        if (runtime.phase === 'running' && runtime.requestId === message.requestId) {
          runtime.progress = message.retry ? { retry: message.retry } : { page: message.page, total: message.total };
          await chrome.storage.local.set({ [api.RUNTIME_KEY]: runtime });
        }
      }).then(() => respond({ ok: true }), () => respond({ ok: false })); return true;
    }
    if (!['POINTS_AUTO_GET', 'POINTS_AUTO_SAVE', 'POINTS_AUTO_RUN'].includes(message?.type)) return undefined;
    const task = message.type === 'POINTS_AUTO_SAVE' ? save(message.patch).then(status) : message.type === 'POINTS_AUTO_RUN' ? run(true) : status();
    task.then(result => respond({ ok: true, result }), error => respond({ ok: false, error: error.message })); return true;
  });
  chrome.alarms.onAlarm.addListener(value => { if (value.name === api.ALARM) run().catch(() => {}); });
  chrome.runtime.onStartup.addListener(() => { ready.then(async () => { const value = await read(); await alarm(value.config, value.runtime); }).catch(() => {}); });
  ready.catch(() => {});
})();
