(function (global) {
  'use strict';
  // Chrome permits one offscreen document. Serialize all consumers, including
  // closeDocument(), so a market scan cannot close an active points scan.
  let queue = Promise.resolve();
  async function ensure() {
    const url = chrome.runtime.getURL('market-offscreen.html');
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    if (!contexts.length) await chrome.offscreen.createDocument({ url: 'market-offscreen.html', reasons: ['DOM_PARSER'],
      justification: 'Parse forum market listings and user-configured points history in the background' });
  }
  function run(type, payload, beforeStart = async () => {}) {
    const next = queue.then(async () => {
      await beforeStart();
      await ensure();
      try {
        const response = await chrome.runtime.sendMessage({ type, target: 'offscreen', ...payload });
        if (!response?.ok) throw Object.assign(new Error(response?.error || '后台页面读取失败'), {
          retryable: response?.retryable === true, retryAfterMs: response?.retryAfterMs || 0
        });
        return response;
      } finally { await chrome.offscreen.closeDocument().catch(() => {}); }
    });
    queue = next.catch(() => {});
    return next;
  }
  function reset() {
    const next = queue.then(() => chrome.offscreen.closeDocument().catch(() => {}));
    queue = next.catch(() => {}); return next;
  }
  global.LinuxSbOffscreen = { run, reset };
})(globalThis);
