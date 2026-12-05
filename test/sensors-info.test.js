import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Miniflare } from 'miniflare';

import {
  HISTORY_ALL_QUERY_COLUMNS,
  HISTORY_TABLE_COLUMNS,
  HISTORY_UPGRADE_COLUMNS
} from '../src/utils/historyFields.js';
import { mergeMetricsIntoServer } from '../src/utils/metrics.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { getMetricsHistory, saveMetricsHistory } from '../src/database/schema.js';

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: { DB: 'sensors-info-test' }
});
const db = await miniflare.getD1Database('DB');

after(async () => {
  await miniflare.dispose();
});

test('historyFields includes sensors_info in table, upgrade and query columns', () => {
  assert.ok(HISTORY_ALL_QUERY_COLUMNS.includes('sensors_info'));
  assert.ok(HISTORY_TABLE_COLUMNS.some(([name]) => name === 'sensors_info'));
  assert.equal(HISTORY_UPGRADE_COLUMNS.sensors_info, "TEXT DEFAULT ''");
});

test('mergeMetricsIntoServer preserves sensors_info object or string', () => {
  const payload = {
    cpu_temp: 64.6,
    temps: [{ id: 'cpu_tctl', name: 'CPU Tctl', value: 64.6 }],
    fans: [{ id: 'fan2', name: 'Fan 2', rpm: 1646, pwm: 11 }],
    power: [{ id: 'apu_ppt', name: 'APU PPT', watts: 26.2 }]
  };
  const s1 = {};
  mergeMetricsIntoServer(s1, { cpu: 12, sensors_info: payload });
  assert.deepEqual(s1.sensors_info, payload);

  const s2 = {};
  mergeMetricsIntoServer(s2, { cpu: 5 });
  assert.equal(s2.sensors_info, '');
});

test('saveMetricsHistory and getMetricsHistory auto-migrate missing sensors_info column', async () => {
  await db.prepare('DROP TABLE IF EXISTS metrics_history').run();
  await db.prepare('DROP TABLE IF EXISTS servers').run();

  // Create legacy metrics_history WITHOUT sensors_info column
  const legacyCols = HISTORY_TABLE_COLUMNS
    .filter(([name]) => name !== 'sensors_info')
    .map(([name, def]) => `${name} ${def}`)
    .join(', ');
  await db.prepare(`CREATE TABLE metrics_history (${legacyCols})`).run();
  await db.prepare(`
    CREATE TABLE servers (
      id TEXT PRIMARY KEY,
      name TEXT,
      history_partition_id INTEGER DEFAULT 1,
      timestamp INTEGER DEFAULT 0
    )
  `).run();
  await db.prepare(`INSERT INTO servers (id, name, history_partition_id, timestamp) VALUES ('pve', 'PVE', 1, 1000)`).run();

  const serverRow = { id: 'pve', history_partition_id: 1, timestamp: 1000 };
  const sampleSensors = {
    cpu_temp: 64.6,
    temps: [{ id: 'cpu_tctl', name: 'CPU Tctl', value: 64.6 }],
    fans: [{ id: 'fan2', name: 'Fan 2', rpm: 1646, pwm: 11 }],
    power: [{ id: 'apu_ppt', name: 'APU PPT', watts: 26.2 }]
  };

  // Reading before first write should auto-migrate instead of throwing "no such column: sensors_info"
  const emptyRows = await getMetricsHistory(db, 'pve', 1, 'cpu, sensors_info', serverRow);
  assert.deepEqual(emptyRows, []);

  // Writing with sensors_info object serializes to JSON and reads back cleanly
  const now = Date.now();
  await saveMetricsHistory(db, 'pve', 1, { cpu: 15, sensors_info: sampleSensors }, 'CN', now, 'v1.2.0');
  clearAllCaches();

  const rows = await getMetricsHistory(db, 'pve', 1, 'cpu, sensors_info', serverRow);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].sensors_info), sampleSensors);
});
