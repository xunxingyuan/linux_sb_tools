const test = require('node:test');
const assert = require('node:assert/strict');
const auto = require('../lib/points-auto');
const state = require('../lib/state');
const { autoExtension } = require('../test-support/auto-extension');
const { extension, source, tick } = require('../test-support/extension');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const seed = () => ({ [state.STORAGE_KEY]: { version: 2, forgeDefaultsVersion: 2, activeUserId: '1', accounts: {
  '1': { ...state.emptyAccount(), updatedAt: '2026-12-01T00:00:00Z', current: { ...state.emptyAccount().current, points: 100 },
    pointsRows: [{ id: 'old', reason: '每日签到', change: 10, time: '2026-12-01 09:00:00' }] }
} } });

test('default is daily 09:00 in UTC+8; fixed-time scheduling survives midnight and year changes', () => {
  assert.deepEqual(auto.normalize(), { mode: 'daily', dailyTime: '09:00', accountId: '', revision: 0 });
  assert.equal(new Date(auto.nextAt(auto.normalize(), Date.parse('2026-12-03T08:00:00+08:00'))).toISOString(), '2026-12-03T01:00:00.000Z');
  assert.equal(new Date(auto.nextAt(auto.normalize(), Date.parse('2026-12-31T09:00:00+08:00'))).toISOString(), '2027-01-01T01:00:00.000Z');
  assert.equal(auto.nextAt({ mode: 'hourly' }, 1000), 3601000);
  assert.equal(auto.nextAt({ mode: 'six-hours' }, 1000), 21601000);
  assert.equal(auto.nextAt({ mode: 'off' }, 1000), 0);
  assert.throws(() => auto.patch(auto.normalize(), { dailyTime: '25:00' }), /有效/);
  assert.throws(() => auto.patch(auto.normalize(), { mode: 'minute' }), /有效/);
});

test('background creates a default alarm, persists frequency changes, and can disable automatic refresh', async () => {
  const initial = seed(); initial[state.STORAGE_KEY].accounts['1'].sync.pointsRows = { updatedAt: '2026-12-03T08:00:00+08:00' };
  const app = autoExtension(initial);
  const status = await app.request('POINTS_AUTO_GET');
  assert.equal(status.config.mode, 'daily'); assert.equal(status.effectiveAccountId, '1');
  assert.equal(app.counts().scans, 0); assert.equal(app.alarms.get(auto.ALARM).scheduledTime, Date.parse('2026-12-03T09:00:00+08:00'));
  await app.request('POINTS_AUTO_SAVE', { mode: 'hourly' });
  assert.equal(app.alarms.get(auto.ALARM).scheduledTime, Date.parse('2026-12-03T09:00:00+08:00'));
  await app.request('POINTS_AUTO_SAVE', { dailyTime: '10:30' });
  assert.equal(app.data[auto.CONFIG_KEY].mode, 'hourly');
  await app.request('POINTS_AUTO_SAVE', { mode: 'off' });
  assert.equal(app.alarms.has(auto.ALARM), false);
  await app.fire(); assert.equal(app.counts().scans, 0);
});

test('first upgrade automatically refreshes an already-known account with stale cached history', async () => {
  const app = autoExtension(seed());
  const result = await app.request('POINTS_AUTO_GET');
  assert.equal(result.runtime.nextRunAt, Date.parse('2026-12-03T08:00:01+08:00'));
  await app.fire(); assert.equal(app.counts().scans, 1);
});

test('an overdue persisted schedule runs once on recovery and schedules the next fixed daily time', async () => {
  const app = autoExtension({ ...seed(), [auto.CONFIG_KEY]: auto.normalize(), [auto.RUNTIME_KEY]: { nextRunAt: Date.parse('2026-12-01T09:00:00+08:00') } });
  await app.request('POINTS_AUTO_GET');
  assert.equal(app.alarms.get(auto.ALARM).scheduledTime, Date.parse('2026-12-03T08:00:01+08:00'));
  await app.fire();
  const result = await app.request('POINTS_AUTO_GET');
  assert.equal(app.counts().scans, 1); assert.equal(result.runtime.lastError, '');
  assert.equal(result.runtime.nextRunAt, Date.parse('2026-12-03T09:00:00+08:00'));
  const saved = await app.store('GET', { userId: '1' }); assert.equal(saved.pointsRows.length, 2); assert.equal(saved.current.points, 200);
  await app.startup(); await app.fire(); assert.equal(app.counts().scans, 1, 'a duplicate/stale wakeup must not sync twice');
});

test('failure and wrong account preserve all cached history and expose an error instead of changing accounts', async () => {
  const app = autoExtension(seed(), { scan: async () => ({ ok: false, error: '登录已失效' }) });
  let result = await app.request('POINTS_AUTO_RUN'); assert.match(result.runtime.lastError, /登录已失效/);
  assert.equal((await app.store('GET', { userId: '1' })).pointsRows.length, 1);
  const wrong = autoExtension(seed(), { scan: async () => ({ ok: true, result: { userId: '2' } }) });
  result = await wrong.request('POINTS_AUTO_RUN'); assert.match(result.runtime.lastError, /账号不匹配/);
  assert.equal((await wrong.store('GET', { userId: '2' })).pointsRows.length, 0);
  assert.equal((await wrong.store('GET')).userId, '1');
  assert.equal(result.runtime.retryAt, 0, 'account errors must not trigger a delayed retry');
});

test('transient background failures persist bounded delayed retries and resume the regular schedule after recovery', async () => {
  let failing = true;
  const app = autoExtension(seed(), { scan: async message => failing
    ? { ok: false, error: '积分流水第 2 页请求失败（HTTP 520）', retryable: true }
    : app.success(message.expectedUserId) });
  let result = await app.request('POINTS_AUTO_RUN');
  assert.equal(result.runtime.retryCount, 1);
  assert.equal(result.runtime.retryAt, Date.parse('2026-12-03T08:05:00+08:00'));
  assert.equal(app.alarms.get(auto.ALARM).scheduledTime, result.runtime.retryAt);
  assert.equal((await app.store('GET', { userId: '1' })).pointsRows.length, 1);
  // Simulate a worker restart: retry budget and due time must survive in storage.
  const restored = autoExtension(app.data, { scan: async () => ({ ok: false, error: '520', retryable: true }) });
  result = await restored.request('POINTS_AUTO_GET');
  assert.equal(result.runtime.retryCount, 1);
  restored.setNow(result.runtime.retryAt); await restored.fire();
  result = await restored.request('POINTS_AUTO_GET');
  assert.equal(result.runtime.retryCount, 2);
  assert.equal(result.runtime.retryAt, Date.parse('2026-12-03T08:20:00+08:00'));
  restored.setNow(result.runtime.retryAt); await restored.fire();
  result = await restored.request('POINTS_AUTO_GET');
  assert.equal(result.runtime.retryAt, 0);
  assert.equal(result.runtime.nextRunAt, Date.parse('2026-12-03T09:00:00+08:00'));
  failing = false; app.setNow('2026-12-03T08:05:00+08:00'); await app.fire();
  result = await app.request('POINTS_AUTO_GET');
  assert.equal(result.runtime.lastError, ''); assert.equal(result.runtime.retryCount, 0);
  assert.equal(result.runtime.nextRunAt, Date.parse('2026-12-03T09:00:00+08:00'));
});

test('disabling auto updates clears a pending retry; manual-only failures do not schedule alarms', async () => {
  const app = autoExtension(seed(), { scan: async () => ({ ok: false, error: '520', retryable: true }) });
  await app.request('POINTS_AUTO_RUN');
  let result = await app.request('POINTS_AUTO_SAVE', { mode: 'off' });
  assert.equal(result.runtime.retryAt, 0); assert.equal(result.runtime.retryCount, 0);
  assert.equal(app.alarms.has(auto.ALARM), false);
  result = await app.request('POINTS_AUTO_RUN');
  assert.equal(result.runtime.nextRunAt, 0); assert.equal(app.alarms.has(auto.ALARM), false);
});

test('an earlier regular run takes priority over backoff; server cooldown delays are respected', () => {
  const now = Date.parse('2026-12-03T08:59:00+08:00');
  const earlier = auto.afterFailure(auto.normalize(), {}, { retryable: true }, now);
  assert.equal(earlier.nextRunAt, Date.parse('2026-12-03T09:00:00+08:00'));
  assert.equal(earlier.retryAt, 0);
  const cooldown = auto.afterFailure(auto.normalize(), {}, { retryable: true, retryAfterMs: 600000 }, now);
  assert.equal(cooldown.nextRunAt, now + 600000);
  assert.equal(cooldown.retryCount, 1);
  assert.equal(auto.afterFailure(auto.normalize(), { retryCount: 2 }, { retryable: true, retryAfterMs: 600000 }, now).nextRunAt, now + 600000);
});

test('saving disabled while a scan runs cancels it and prevents late writes', async () => {
  const gate = deferred(); const app = autoExtension(seed(), { scan: () => gate.promise });
  await app.request('POINTS_AUTO_GET');
  const pending = app.request('POINTS_AUTO_RUN'); await app.flush();
  assert.equal(app.counts().scans, 1);
  await app.request('POINTS_AUTO_SAVE', { mode: 'off' });
  gate.resolve(await app.success()); await pending;
  const result = await app.request('POINTS_AUTO_GET');
  assert.equal(result.runtime.phase, 'idle'); assert.equal(result.runtime.nextRunAt, 0);
  assert.equal((await app.store('GET', { userId: '1' })).pointsRows.length, 1);
  assert.equal(app.messages.some(message => message.type === 'POINTS_SCAN_CANCEL'), true);
});

test('market and points share a serial offscreen queue without closing each other’s documents', async () => {
  const gate = deferred(); const app = autoExtension(seed(), { market: () => gate.promise });
  await app.request('POINTS_AUTO_GET');
  const market = app.market(); await app.flush();
  const points = app.request('POINTS_AUTO_RUN'); await app.flush();
  assert.deepEqual(app.counts(), { created: 1, closed: 0, scans: 0 });
  gate.resolve({ ok: true }); await market; await points;
  assert.deepEqual(app.counts(), { created: 2, closed: 2, scans: 1 });
});

test('clear during an automatic scan invalidates its generation and cannot restore the cleared history', async () => {
  const gate = deferred(); const app = autoExtension(seed(), { scan: () => gate.promise });
  await app.request('POINTS_AUTO_GET'); const pending = app.request('POINTS_AUTO_RUN'); await app.flush();
  const result = await app.success(); await app.store('CLEAR_HISTORY', { userId: '1' });
  gate.resolve(result); await pending;
  assert.equal((await app.store('GET', { userId: '1' })).pointsRows.length, 0);
  assert.match((await app.request('POINTS_AUTO_GET')).runtime.lastError, /统计已被清除/);
});

test('automatic sync never overwrites a newer manual balance or switches the active account', async () => {
  const gate = deferred(); const app = autoExtension({ ...seed(), [auto.CONFIG_KEY]: { ...auto.normalize(), accountId: '1' } }, { scan: () => gate.promise });
  await app.request('POINTS_AUTO_GET'); const pending = app.request('POINTS_AUTO_RUN'); await app.flush();
  app.setNow('2026-12-03T08:00:01+08:00');
  await app.store('CURRENT', { userId: '1', current: { points: 999 } });
  await app.store('CURRENT', { userId: '2', current: { points: 22 } });
  gate.resolve(await app.success()); await pending;
  assert.equal((await app.store('GET', { userId: '1' })).current.points, 999);
  assert.equal((await app.store('GET')).userId, '2');
  assert.equal((await app.store('GET', { userId: '1' })).pointsRows.length, 2);
});

test('interrupted worker state is recovered without leaving the UI stuck in running state', async () => {
  const app = autoExtension({ ...seed(), [auto.CONFIG_KEY]: auto.normalize(), [auto.RUNTIME_KEY]: { phase: 'running', requestId: 'old' } });
  const result = await app.request('POINTS_AUTO_GET');
  assert.equal(result.runtime.phase, 'idle'); assert.match(result.runtime.lastError, /中断/);
  assert.equal(result.runtime.nextRunAt, Date.parse('2026-12-03T08:01:00+08:00'));
});

test('frequency form is available in both pages and saves only changed settings', async t => {
  for (const file of ['points.html', 'options.html']) {
    const ext = extension(), dom = ext.dom(source(file), `https://extension.test/${file}`); t.after(dom.close);
    ['lib/points-auto.js', 'lib/points-auto-ui.js'].forEach(dom.evaluate); await tick();
    const $ = id => dom.document.getElementById(id);
    assert.equal($('pointsAutoMode').value, 'daily'); assert.match($('pointsAutoLabel').textContent, /每天 09:00/);
    $('pointsAutoMode').value = 'six-hours'; $('pointsAutoForm').dispatchEvent(new dom.window.Event('change'));
    assert.equal($('pointsAutoTimeField').hidden, true);
    $('pointsAutoForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true })); await tick();
    assert.equal(ext.data[auto.CONFIG_KEY].mode, 'six-hours'); assert.match($('pointsAutoMessage').textContent, /已保存/);
  }
});
