(function (global) {
  'use strict';
  const RETRY_DELAYS = [2000, 5000];
  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  // Retry only read requests. Identity and HTML validation stay outside this loop.
  async function fetchText(url, { signal, credentials = 'include', onRetry = () => {}, fetchImpl = global.fetch, sleep = wait } = {}) {
    const page = new URL(url, 'https://linux.sb').searchParams.get('p') || '1';
    const label = new URL(url, 'https://linux.sb').pathname.startsWith('/user/') ? `积分流水第 ${page} 页` : '称号页面';
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let error;
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000);
      try {
        const response = await fetchImpl(url, { credentials, cache: 'no-store', headers: { Accept: 'text/html' },
          signal: requestSignal });
        if (response.ok) return await response.text();
        const status = response.status;
        error = Object.assign(new Error(`${label}请求失败（HTTP ${status}）`), {
          retryable: [408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527].includes(status), status
        });
        const retryAfter = response.headers?.get('Retry-After');
        const retryMs = /^\d+$/.test(retryAfter || '') ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        if (Number.isFinite(retryMs) && retryMs > 0) error.retryAfterMs = Math.min(retryMs, 86400000);
        await response.body?.cancel().catch(() => {});
      } catch (cause) {
        signal?.throwIfAborted();
        if (requestSignal.aborted) cause = requestSignal.reason;
        if (!['TypeError', 'TimeoutError', 'NetworkError'].includes(cause.name)) throw cause;
        error = Object.assign(new Error(`${label}${cause.name === 'TimeoutError' ? '请求超时' : '网络连接失败'}`), { retryable: true });
      }
      if (!error.retryable || attempt >= RETRY_DELAYS.length || error.retryAfterMs > 60000) {
        error.message = `${error.retryable ? '站点或网络暂时异常：' : ''}${error.message}；已尝试 ${attempt + 1} 次，原有数据已保留`;
        throw error;
      }
      const waitMs = Math.max(RETRY_DELAYS[attempt], error.retryAfterMs || 0);
      onRetry({ label, attempt: attempt + 2, maxAttempts: RETRY_DELAYS.length + 1, waitMs });
      await sleep(waitMs, signal);
    }
  }
  async function collect({ snapshot, fetchPage, rebuild = false, onProgress }) {
    const parser = global.LinuxSbTitleStats;
    const store = global.LinuxSbState;
    const previous = snapshot.sync.pointsRows || {};
    const result = await global.LinuxSbHistory.collectPages({
      firstUrl: `https://linux.sb/user/${snapshot.userId}?tab=points_rewards&p=1`,
      fetchPage: async url => {
        const doc = await fetchPage(url);
        if (parser.findUserId(doc) !== snapshot.userId) throw new Error('登录状态或账号已变化，旧积分流水已保留');
        if (!doc.querySelector('.points-rewards-detail') && !/暂无|没有.*(?:记录|流水)|尚无|空空如也/.test(parser.textOf(doc.querySelector('main')))) {
          throw new Error('未识别到积分流水列表，旧数据已保留');
        }
        return doc;
      },
      parsePage: parser.parseAllPointsHistoryPage,
      pageUrls: (doc, url) => parser.parsePaginationUrls(doc, url, 'points_rewards'),
      known: snapshot.pointsRows, incremental: !rebuild && previous.complete === true,
      key: store.recordKey, onProgress
    });
    const rows = store.mergeRecords([], result.rows);
    const meta = { updatedAt: new Date().toISOString(), pages: result.pages, mode: result.mode,
      complete: result.reachedEnd || previous.complete === true,
      firstTime: rows[0]?.time || '', lastTime: rows.at(-1)?.time || '', error: '' };
    return {
      pointsRows: rows, historyRows: rows.filter(row => parser.isTitleHistoryReason(row.reason)),
      sync: { pointsRows: meta, historyRows: { ...meta } }
    };
  }
  global.LinuxSbPointsSync = { collect, fetchText };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.LinuxSbPointsSync;
})(globalThis);
