(function (global) {
  'use strict';
  const CONFIG_KEY = 'linuxSbPointsAutoConfig';
  const RUNTIME_KEY = 'linuxSbPointsAutoRuntime';
  const ALARM = 'linux-sb-points-auto-sync';
  const MODES = ['daily', 'hourly', 'six-hours', 'off'];
  const DEFAULT = { mode: 'daily', dailyTime: '09:00', accountId: '', revision: 0 };
  function normalize(saved = {}) {
    return { mode: MODES.includes(saved.mode) ? saved.mode : DEFAULT.mode,
      dailyTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(saved.dailyTime || '') ? saved.dailyTime : DEFAULT.dailyTime,
      accountId: /^\d+$/.test(saved.accountId || '') ? saved.accountId : '',
      revision: Number.isSafeInteger(saved.revision) && saved.revision >= 0 ? saved.revision : 0 };
  }
  function patch(config, values) {
    const next = { ...config };
    if (Object.hasOwn(values, 'mode')) {
      if (!MODES.includes(values.mode)) throw new Error('请选择有效的更新频率');
      next.mode = values.mode;
    }
    if (Object.hasOwn(values, 'dailyTime')) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(values.dailyTime)) throw new Error('请选择有效的每日更新时间');
      next.dailyTime = values.dailyTime;
    }
    if (Object.hasOwn(values, 'accountId')) {
      if (values.accountId !== '' && !/^\d+$/.test(values.accountId)) throw new Error('请选择有效的同步账号');
      next.accountId = values.accountId;
    }
    const changed = ['mode', 'dailyTime', 'accountId'].some(key => next[key] !== config[key]);
    return { ...next, revision: config.revision + (changed ? 1 : 0) };
  }
  function nextAt(config, now = Date.now()) {
    if (config.mode === 'off') return 0;
    if (config.mode !== 'daily') return now + (config.mode === 'hourly' ? 60 : 360) * 60000;
    const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
    const today = Date.parse(`${day}T${config.dailyTime}:00+08:00`);
    return today > now ? today : today + 86400000;
  }
  function label(config) {
    return config.mode === 'off' ? '自动更新已关闭' : config.mode === 'hourly' ? '每小时自动更新'
      : config.mode === 'six-hours' ? '每 6 小时自动更新' : `每天 ${config.dailyTime} 自动更新`;
  }
  function afterFailure(config, runtime, error, now = Date.now()) {
    const regular = nextAt(config, now);
    const count = Number.isSafeInteger(runtime.retryCount) && runtime.retryCount >= 0 ? runtime.retryCount : 0;
    const delays = [5 * 60000, 15 * 60000];
    const cooldown = Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0 ? Math.min(error.retryAfterMs, 86400000) : 0;
    if (regular && error.retryable === true && count < delays.length) {
      const delay = Math.max(delays[count], cooldown);
      const retryAt = now + delay;
      if (retryAt < regular || cooldown > 0) return { nextRunAt: retryAt, retryAt, retryCount: count + 1 };
    }
    return { nextRunAt: regular ? Math.max(regular, cooldown ? now + cooldown : 0) : 0, retryAt: 0, retryCount: 0 };
  }
  global.LinuxSbPointsAuto = { CONFIG_KEY, RUNTIME_KEY, ALARM, DEFAULT, MODES, normalize, patch, nextAt, label, afterFailure };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.LinuxSbPointsAuto;
})(globalThis);
