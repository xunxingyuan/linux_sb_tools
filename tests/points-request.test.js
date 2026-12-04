const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchText } = require('../lib/points-sync');
const url = 'https://linux.sb/user/1?tab=points_rewards&p=2';
const response = status => ({ ok: status === 200, status, text: async () => 'points history' });

test('a transient 520 retries the same GET page with bounded backoff and keeps request credentials', async () => {
  const requests = [], waits = [], progress = [];
  const html = await fetchText(url, {
    fetchImpl: async (target, options) => { requests.push({ target, options }); return response(requests.length < 3 ? 520 : 200); },
    sleep: async ms => waits.push(ms), onRetry: info => progress.push(info)
  });
  assert.equal(html, 'points history');
  assert.deepEqual(waits, [2000, 5000]);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(r => r.target === url && r.options.credentials === 'include' && !r.options.method));
  assert.equal(progress[1].label, '积分流水第 2 页');
  assert.equal(progress[1].attempt, 3);
});

test('persistent server failure stops after three attempts and carries retry metadata and page detail', async () => {
  let attempts = 0;
  await assert.rejects(fetchText(url, { fetchImpl: async () => { attempts++; return response(520); }, sleep: async () => {} }), error => {
    assert.equal(error.retryable, true);
    assert.match(error.message, /积分流水第 2 页.*520.*3 次.*已保留/); return true;
  });
  assert.equal(attempts, 3);
});

test('access and login HTTP errors do not retry; network and timeouts may recover', async () => {
  for (const status of [401, 403, 404]) {
    let attempts = 0;
    await assert.rejects(fetchText(url, { fetchImpl: async () => { attempts++; return response(status); } }), error => error.retryable === false);
    assert.equal(attempts, 1);
  }
  for (const name of ['TypeError', 'TimeoutError']) {
    let attempts = 0;
    assert.equal(await fetchText(url, { fetchImpl: async () => {
      if (++attempts === 1) throw Object.assign(new Error('network'), { name }); return response(200);
    }, sleep: async () => {} }), 'points history');
    assert.equal(attempts, 2);
  }
});

test('cancellation during retry delay stops immediately without issuing another request', async () => {
  const controller = new AbortController(); let attempts = 0;
  await assert.rejects(fetchText(url, { signal: controller.signal,
    fetchImpl: async () => { attempts++; return response(520); },
    onRetry: () => queueMicrotask(() => controller.abort())
  }), error => error.name === 'AbortError');
  assert.equal(attempts, 1);
});

test('server Retry-After is respected without keeping a background request open for a long delay', async () => {
  let attempts = 0;
  await assert.rejects(fetchText(url, { fetchImpl: async () => {
    attempts++; return { ...response(429), headers: { get: () => '600' } };
  } }), error => error.retryable === true && error.retryAfterMs === 600000);
  assert.equal(attempts, 1);
});
