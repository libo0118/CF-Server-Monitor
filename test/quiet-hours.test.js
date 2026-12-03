import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkOfflineNodes,
  evaluateTrafficAlert,
  flushQuietNotificationQueue,
  isNotificationQuietTime,
  resetQuietNotificationQueueCache,
  sendNotification
} from '../src/services/notification.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { GB } from '../src/utils/traffic.js';
import { SITE_FIELDS } from '../src/utils/settings.js';

function makeSettings(overrides = {}) {
  return {
    ...Object.fromEntries(SITE_FIELDS.map(field => [field, ''])),
    jwt_secret: 'x'.repeat(32),
    tg_notify: '2',
    notification_timezone: 'Asia/Shanghai',
    notification_language: 'zh',
    notification_quiet_hours_enabled: 'true',
    notification_quiet_start: '23',
    notification_quiet_end: '8',
    notification_webhook_enabled: 'true',
    notification_webhook_url: 'https://www.pushplus.plus/send',
    notification_webhook_method: 'POST',
    notification_webhook_format: 'json',
    notification_webhook_body: '{"token":"demo","title":"{{summary}}","content":"{{html_card}}","template":"html"}',
    traffic_alert_threshold: '80',
    resource_alert_rules: [],
    ...overrides
  };
}

function makeDb(siteSettings, servers = []) {
  const stats = { queueReads: 0, queueWrites: 0, queueDeletes: 0 };
  const db = {
    stats,
    siteSettings,
    servers,
    alertState: {},
    quietQueue: null,
    timestamps: new Map(),
    prepare(sql) {
      return {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("key = 'site_options'")) {
            return { value: JSON.stringify(db.siteSettings) };
          }
          if (sql.includes("key = 'alert_state'")) {
            return { value: JSON.stringify(db.alertState) };
          }
          if (this.args[0] === 'notification_quiet_queue') {
            stats.queueReads += 1;
            return db.quietQueue === null ? null : { value: JSON.stringify(db.quietQueue) };
          }
          return null;
        },
        async all() {
          if (sql.includes('FROM servers')) {
            return { results: db.servers };
          }
          return { results: [] };
        },
        async run() {
          if (sql.startsWith('DELETE') && this.args[0] === 'notification_quiet_queue') {
            stats.queueDeletes += 1;
            const had = db.quietQueue !== null;
            db.quietQueue = null;
            return { success: true, meta: { changes: had ? 1 : 0 } };
          }
          if (sql.includes('"alert_state"')) {
            db.alertState = JSON.parse(this.args[0]);
            return { success: true, meta: { changes: 1 } };
          }
          if (this.args[0] === 'notification_quiet_queue') {
            stats.queueWrites += 1;
            db.quietQueue = JSON.parse(this.args[1]);
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 1 } };
        }
      };
    },
    async batch(statements) {
      return statements.map(statement => {
        const partition = Math.floor(statement.args[0] / 10_000_000_000_000);
        const server = db.servers.find(item => item.history_partition_id === partition);
        const timestamp = db.timestamps.get(server?.id);
        return { results: timestamp === undefined ? [] : [{ timestamp }] };
      });
    }
  };
  return db;
}

test('isNotificationQuietTime handles overnight wrap, same-day range, equal bounds and disabled mode', () => {
  const cfg = {
    notification_timezone: 'Asia/Shanghai',
    notification_quiet_hours_enabled: 'true',
    notification_quiet_start: '23',
    notification_quiet_end: '8'
  };
  // Asia/Shanghai is UTC+8
  assert.equal(isNotificationQuietTime(cfg, Date.UTC(2026, 11, 3, 14, 59)), false); // 22:59 CST
  assert.equal(isNotificationQuietTime(cfg, Date.UTC(2026, 11, 3, 15, 0)), true);   // 23:00 CST
  assert.equal(isNotificationQuietTime(cfg, Date.UTC(2026, 11, 3, 16, 0)), true);   // 00:00 CST
  assert.equal(isNotificationQuietTime(cfg, Date.UTC(2026, 11, 3, 19, 30)), true);  // 03:30 CST
  assert.equal(isNotificationQuietTime(cfg, Date.UTC(2026, 11, 3, 23, 59)), true);  // 07:59 CST
  assert.equal(isNotificationQuietTime(cfg, Date.UTC(2026, 11, 4, 0, 0)), false);   // 08:00 CST

  const sameDay = { ...cfg, notification_quiet_start: '1', notification_quiet_end: '6' };
  assert.equal(isNotificationQuietTime(sameDay, Date.UTC(2026, 11, 3, 16, 59)), false); // 00:59 CST
  assert.equal(isNotificationQuietTime(sameDay, Date.UTC(2026, 11, 3, 17, 0)), true);   // 01:00 CST
  assert.equal(isNotificationQuietTime(sameDay, Date.UTC(2026, 11, 3, 22, 0)), false);  // 06:00 CST

  assert.equal(isNotificationQuietTime({ ...cfg, notification_quiet_start: '8', notification_quiet_end: '8' }, Date.UTC(2026, 11, 3, 19, 30)), false);
  assert.equal(isNotificationQuietTime({ ...cfg, notification_quiet_hours_enabled: 'false' }, Date.UTC(2026, 11, 3, 19, 30)), false);
});

test('alerts during quiet hours queue into D1 and merge into one flat morning digest after 08:00', async t => {
  clearAllCaches();
  resetQuietNotificationQueueCache();
  t.after(() => {
    clearAllCaches();
    resetQuietNotificationQueueCache();
  });

  // 2026-12-04 03:30:00 Asia/Shanghai = 2026-12-03 19:30:00 UTC
  const nightMs = Date.UTC(2026, 11, 3, 19, 30, 0);
  t.mock.timers.enable({ apis: ['Date'], now: nightMs });

  const sentPayloads = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    sentPayloads.push(JSON.parse(options.body));
    return new Response('{"code":200}', { status: 200 });
  });

  const server = {
    id: 'srv-1',
    name: '极空间-虚拟机',
    server_group: 'Home',
    region: 'CN',
    history_partition_id: 1,
    timestamp: 0,
    traffic_limit: '1000',
    traffic_calc_type: 'total',
    traffic_alert_percent: null,
    traffic_alert_state: null
  };
  const settings = makeSettings();
  const db = makeDb(settings, [server]);

  // 1) Offline alert at 03:30 CST -> queued, 0 fetches
  await checkOfflineNodes(db, { siteSettings: settings });
  assert.equal(sentPayloads.length, 0);
  assert.equal(db.quietQueue.length, 1);
  assert.equal(db.quietQueue[0].eventKind, 'offline');

  // 2) Traffic alert at 04:00 CST -> appended to queue, still 0 fetches
  t.mock.timers.setTime(Date.UTC(2026, 11, 3, 20, 0, 0));
  await evaluateTrafficAlert({ DB: db }, server, { net_rx_monthly: 850 * GB, net_tx_monthly: 0 });
  assert.equal(sentPayloads.length, 0);
  assert.equal(db.quietQueue.length, 2);
  assert.equal(db.quietQueue[1].eventKind, 'traffic_alert');

  // 3) Manual test notification at 04:05 CST -> bypasses quiet hours and sends immediately
  const testErr = await sendNotification(settings, '测试消息', { eventKind: 'test', event: '测试通知' });
  assert.equal(testErr, undefined);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].title, '告警通知测试正常');

  // 4) Flush check at 07:59 CST -> still quiet, keeps queue
  const before8 = Date.UTC(2026, 11, 3, 23, 59, 0);
  t.mock.timers.setTime(before8);
  const skipRes = await flushQuietNotificationQueue(db, { siteSettings: settings, now: before8 });
  assert.equal(skipRes.flushed, 0);
  assert.equal(skipRes.reason, 'quiet_hours');
  assert.equal(db.quietQueue.length, 2);
  assert.equal(sentPayloads.length, 1);

  // 5) Flush right at 08:00 CST -> sends ONE unified morning digest and clears queue
  const at8 = Date.UTC(2026, 11, 4, 0, 0, 0);
  t.mock.timers.setTime(at8);
  const flushRes = await flushQuietNotificationQueue(db, { siteSettings: settings, now: at8 });
  assert.equal(flushRes.flushed, 2);
  assert.equal(sentPayloads.length, 2);
  assert.equal(db.quietQueue, null);

  const digest = sentPayloads[1];
  assert.equal(digest.title, '夜间通知汇总（2条）');
  assert.doesNotMatch(digest.content, /\n/);
  assert.doesNotMatch(digest.content, /linear-gradient|box-shadow/i);
  assert.match(digest.content, /夜间通知汇总/);
  assert.match(digest.content, /23:00–08:00/);
  assert.match(digest.content, /极空间-虚拟机/);
  assert.match(digest.content, /已离线/);
  assert.match(digest.content, /流量超限/);

  // 6) Next daytime minute at 08:01 CST -> zero extra D1 queue reads (cache knows empty)
  const readsAfterFlush = db.stats.queueReads;
  const at801 = Date.UTC(2026, 11, 4, 0, 1, 0);
  t.mock.timers.setTime(at801);
  const idleRes = await flushQuietNotificationQueue(db, { siteSettings: settings, now: at801 });
  assert.equal(idleRes.reason, 'known_empty');
  assert.equal(db.stats.queueReads, readsAfterFlush);
});

test('flushQuietNotificationQueue preserves D1 queue on push failure and retries cleanly', async t => {
  clearAllCaches();
  resetQuietNotificationQueueCache();
  t.after(() => {
    clearAllCaches();
    resetQuietNotificationQueueCache();
  });

  t.mock.method(console, 'warn', () => {});
  let shouldFail = true;
  const attempts = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    attempts.push(JSON.parse(options.body));
    if (shouldFail) {
      return new Response('upstream error', { status: 500 });
    }
    return new Response('{"code":200}', { status: 200 });
  });

  const settings = makeSettings();
  const db = makeDb(settings);
  db.quietQueue = [{
    ts: Date.UTC(2026, 11, 3, 19, 30, 0),
    time: '2026/12/4 03:30:00',
    event: '节点离线告警',
    eventKind: 'offline',
    emoji: '❌',
    summary: 'PVE 已离线',
    message: 'PVE 最后上报: 2026/12/4 03:25:00',
    clients: ['PVE'],
    count: 1,
    items: [{ name: 'PVE', statusLabel: '已离线', rows: [{ label: '离线判定', value: '超过 2 分钟未上报' }] }]
  }];

  const at8 = Date.UTC(2026, 11, 4, 0, 0, 0);
  const failRes = await flushQuietNotificationQueue(db, { siteSettings: settings, now: at8 });
  assert.equal(failRes.flushed, 0);
  assert.ok(failRes.error);
  assert.equal(db.quietQueue.length, 1, 'queue must remain intact after failed send');

  shouldFail = false;
  const okRes = await flushQuietNotificationQueue(db, { siteSettings: settings, now: at8 + 60_000 });
  assert.equal(okRes.flushed, 1);
  assert.equal(db.quietQueue, null);
  assert.equal(attempts[attempts.length - 1].title, '夜间汇总 · PVE 已离线');
});
