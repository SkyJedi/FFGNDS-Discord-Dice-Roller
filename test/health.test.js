// Tests for health.js (the Docker health check). Run: node --test test/health.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-test-'));
const file = path.join(dir, 'beat.json');
process.env.HEALTH_FILE = file;
const health = require('../health');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('no heartbeat file is unhealthy', () => {
    fs.rmSync(file, { force: true });
    assert.deepStrictEqual(health.check({ file }), { ok: false, reason: 'no heartbeat yet' });
});

test('all shards ready and fresh is healthy', () => {
    health.write(3, 3, file);
    assert.strictEqual(health.check({ file }).ok, true);
});

test('a shard not ready is unhealthy', () => {
    health.write(2, 3, file);
    assert.deepStrictEqual(health.check({ file }), { ok: false, reason: '2/3 shards connected to Discord' });
});

test('zero shards known is unhealthy', () => {
    health.write(0, 0, file);
    assert.strictEqual(health.check({ file }).ok, false);
});

test('a stale heartbeat is unhealthy', () => {
    health.write(1, 1, file);
    const later = Date.now() + health.MAX_AGE_MS + 1000;
    assert.strictEqual(health.check({ file, now: later }).ok, false);
});

test('a garbled file is unhealthy, not a crash', () => {
    fs.writeFileSync(file, '{not json');
    assert.strictEqual(health.check({ file }).ok, false);
});

test('watchShards counts Ready shards', async () => {
    fs.rmSync(file, { force: true });
    const manager = { totalShards: 2, broadcastEval: async (fn) => [fn({ isReady: () => true }), fn({ isReady: () => false })] };
    test.mock.timers.enable({ apis: ['setInterval'] });
    const timer = health.watchShards(manager);
    test.mock.timers.tick(health.INTERVAL_MS);
    await new Promise((resolve) => setImmediate(resolve));
    clearInterval(timer);
    test.mock.timers.reset();
    assert.deepStrictEqual(health.check({ file }), { ok: false, reason: '1/2 shards connected to Discord' });
});

test('watchShards writes 0 when a shard has no process', async () => {
    const manager = { totalShards: 1, broadcastEval: async () => { throw new Error('SHARDING_NO_CHILD_EXISTS'); } };
    test.mock.timers.enable({ apis: ['setInterval'] });
    const timer = health.watchShards(manager);
    test.mock.timers.tick(health.INTERVAL_MS);
    await new Promise((resolve) => setImmediate(resolve));
    clearInterval(timer);
    test.mock.timers.reset();
    assert.deepStrictEqual(health.check({ file }), { ok: false, reason: '0/1 shards connected to Discord' });
});

test('watchClient writes 1/1 for a ready client', () => {
    test.mock.timers.enable({ apis: ['setInterval'] });
    const timer = health.watchClient(() => ({ isReady: () => true }));
    test.mock.timers.tick(health.INTERVAL_MS);
    clearInterval(timer);
    test.mock.timers.reset();
    assert.strictEqual(health.check({ file }).ok, true);
});

test('run as a command it exits 0 when healthy, 1 when not', () => {
    const script = path.join(__dirname, '..', 'health.js');
    const env = { ...process.env, HEALTH_FILE: file };
    health.write(1, 1, file);
    assert.match(execFileSync(process.execPath, [script], { env }).toString(), /^healthy/);
    health.write(0, 1, file);
    assert.throws(() => execFileSync(process.execPath, [script], { env, stdio: 'pipe' }), (error) => error.status === 1);
});
