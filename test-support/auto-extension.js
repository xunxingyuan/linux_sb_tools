const vm = require('node:vm');
const crypto = require('node:crypto');
const { source } = require('./extension');
const state = require('../lib/state');
const api = require('../lib/points-auto');
const clone = value => value === undefined ? undefined : structuredClone(value);
function autoExtension(initial = {}, hooks = {}) {
  const data = clone(initial), messages = [], alarms = new Map(), alarmListeners = [], startupListeners = [], listeners = [];
  let now = Date.parse('2026-12-03T08:00:00+08:00'), opened = false, created = 0, closed = 0, scans = 0;
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  const local = {
    async get(keys) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, clone(data[key])])); },
    async set(values) { Object.assign(data, clone(values)); }, async remove(key) { delete data[key]; }
  };
  const chrome = {
    storage: { local },
    alarms: { async get(name) { return clone(alarms.get(name)); }, async create(name, config) { alarms.set(name, { name, scheduledTime: config.when, periodInMinutes: config.periodInMinutes }); }, async clear(name) { return alarms.delete(name); }, onAlarm: { addListener(fn) { alarmListeners.push(fn); } } },
    offscreen: { async createDocument() { if (opened) throw new Error('Only one offscreen document permitted'); opened = true; created++; }, async closeDocument() { if (opened) closed++; opened = false; } },
    runtime: { getURL: path => `chrome-extension://test/${path}`, async getContexts() { return opened ? [{}] : []; }, onStartup: { addListener(fn) { startupListeners.push(fn); } }, onMessage: { addListener(fn) { listeners.push(fn); } },
      async sendMessage(message) {
        messages.push(clone(message));
        if (message.type === 'POINTS_SCAN_CANCEL') { hooks.cancel?.(message); return { ok: true }; }
        if (message.type === 'MARKET_SCAN') return hooks.market ? hooks.market(message) : { ok: true };
        if (message.type === 'POINTS_SCAN') { scans++; return hooks.scan ? hooks.scan(message) : success(message.expectedUserId || '1'); }
        throw new Error('Unexpected background message');
      }
    }
  };
  const context = vm.createContext({ chrome, crypto, Date: Clock, console });
  for (const file of ['lib/state.js', 'lib/forge.js', 'lib/store-worker.js', 'lib/offscreen-worker.js', 'lib/points-auto.js', 'lib/points-auto-worker.js']) vm.runInContext(source(file), context);
  async function success(userId = '1', extra = {}) {
    const snapshot = await context.LinuxSbStoreWorker.request('GET', { userId });
    return { ok: true, result: { userId, generation: snapshot.historyGeneration, points: 200,
      pointsRows: [{ id: 'auto-new', reason: '每日签到', change: 20, time: '2026-12-03 09:00:00' }], historyRows: [],
      sync: { pointsRows: { complete: true, updatedAt: new Clock().toISOString(), error: '' } }, ...extra } };
  }
  function request(type, patch) {
    return new Promise((resolve, reject) => {
      for (const listener of listeners) {
        let replied = false;
        const keep = listener({ type, patch }, {}, response => { replied = true; response.ok ? resolve(clone(response.result)) : reject(new Error(response.error)); });
        if (keep === true || replied) return;
      }
      reject(new Error(`No listener for ${type}`));
    });
  }
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { data, alarms, messages, success, request, flush,
    store: (action, payload) => context.LinuxSbStoreWorker.request(action, payload),
    market: () => context.LinuxSbOffscreen.run('MARKET_SCAN', {}),
    fire: async () => { for (const listener of alarmListeners) listener({ name: api.ALARM }); await flush(); },
    startup: async () => { for (const listener of startupListeners) listener(); await flush(); },
    setNow: value => { now = typeof value === 'number' ? value : Date.parse(value); },
    counts: () => ({ created, closed, scans }), key: state.STORAGE_KEY };
}
module.exports = { autoExtension };
