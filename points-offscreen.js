(function () {
  'use strict';
  const stats = globalThis.LinuxSbTitleStats;
  let active = null;
  async function scan({ requestId, expectedUserId }) {
    const controller = new AbortController();
    active = { requestId, controller };
    let userId = expectedUserId || '';
    const fetchPage = async url => {
      const response = await fetch(url, { credentials: 'include', cache: 'no-store', headers: { Accept: 'text/html' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]) });
      if (!response.ok) throw new Error(`积分页面请求失败（${response.status}）`);
      const doc = new DOMParser().parseFromString(globalThis.LinuxSbMarket.inertHtml(await response.text()), 'text/html');
      const current = stats.findUserId(doc);
      if (!current) throw new Error('登录已失效，请先登录 linux.sb；原有积分数据已保留');
      if (userId && current !== userId) throw new Error(`登录账号为 ${current}，与自动更新账号 ${userId} 不同；请切换登录或调整同步账号`);
      userId = current;
      return doc;
    };
    const timeout = setTimeout(() => controller.abort(), 8 * 60000);
    try {
      const doc = await fetchPage('https://linux.sb/gacha');
      const snapshot = await globalThis.LinuxSbState.request('GET', { userId });
      const result = await globalThis.LinuxSbPointsSync.collect({ snapshot, fetchPage,
        onProgress: (page, total) => {
          // Progress messages also keep the worker informed during long scans.
          chrome.runtime.sendMessage({ type: 'POINTS_AUTO_PROGRESS', requestId, userId, page, total }).catch(() => {});
        } });
      if (controller.signal.aborted) throw new Error('积分同步已取消或超时，原有记录保留');
      return { ...result, userId, generation: snapshot.historyGeneration, points: stats.parseGachaPage(doc).points };
    } finally { clearTimeout(timeout); active = null; }
  }
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.target !== 'offscreen') return undefined;
    if (message.type === 'POINTS_SCAN_CANCEL') {
      if (active?.requestId === message.requestId) active.controller.abort();
      respond({ ok: true }); return false;
    }
    if (message.type !== 'POINTS_SCAN') return undefined;
    scan(message).then(result => respond({ ok: true, result }), error => respond({ ok: false,
      error: error.name === 'AbortError' ? '积分同步已取消或超时，原有记录保留' : error.message }));
    return true;
  });
})();
