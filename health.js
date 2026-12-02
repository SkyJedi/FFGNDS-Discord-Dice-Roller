// Docker health check: is the bot still connected to Discord?
//
// The running bot writes a small heartbeat file every 30 s: how many of its gateway connections
// (shards) are Ready, out of how many. Docker runs this same file as `node health.js` (Dockerfile
// HEALTHCHECK); it exits 0 when the heartbeat is fresh and every shard is connected, 1 otherwise,
// so a bot that is running but stuck shows as "unhealthy" in `docker ps`. It only reports:
// restarting or alerting on it is up to whoever watches Docker.
//
// No dependencies on purpose: the check runs once a minute as its own short-lived node process.
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = process.env.HEALTH_FILE || path.join(os.tmpdir(), 'discord-health.json');
const INTERVAL_MS = 30 * 1000;
// older than this and the bot (or its event loop) is treated as stuck
const MAX_AGE_MS = 2 * 60 * 1000;

const write = (ready, total, file = FILE) => {
    const tmp = `${file}.${process.pid}.tmp`;
    // write then rename, so the check never reads a half-written file
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), ready, total }));
    fs.renameSync(tmp, file);
};

const check = ({ file = FILE, now = Date.now() } = {}) => {
    let beat;
    try {
        beat = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        return { ok: false, reason: error.code === 'ENOENT' ? 'no heartbeat yet' : `heartbeat unreadable (${error.code || error.message})` };
    }
    const age = now - Number(beat.at);
    if (!(age <= MAX_AGE_MS)) return { ok: false, reason: `last heartbeat ${Math.round(age / 1000)}s ago` };
    if (!(beat.total > 0) || beat.ready !== beat.total) {
        return { ok: false, reason: `${beat.ready}/${beat.total} shards connected to Discord` };
    }
    return { ok: true, reason: `${beat.ready}/${beat.total} shards connected to Discord` };
};

const safeWrite = (ready, total) => {
    try {
        write(ready, total);
    } catch (error) {
        console.error('health: could not write heartbeat:', error.message);
    }
};

// One process, one client (no ShardingManager). getClient is a function because the client can be replaced.
const watchClient = (getClient) => setInterval(() => {
    const client = getClient();
    safeWrite(client?.isReady() ? 1 : 0, 1);
}, INTERVAL_MS).unref();

// ShardingManager process: ask every shard whether its client is Ready.
const watchShards = (manager) => {
    let asking = false;
    return setInterval(() => {
        // a shard that never answers leaves `asking` set, so the heartbeat goes stale and the check fails
        if (asking) return;
        const total = typeof manager.totalShards === 'number' ? manager.totalShards : 0;
        asking = true;
        manager.broadcastEval((client) => client.isReady())
               .then((states) => safeWrite(states.filter(Boolean).length, total))
               // a shard with no process (dead, respawning) makes broadcastEval reject
               .catch(() => safeWrite(0, total))
               .finally(() => { asking = false; });
    }, INTERVAL_MS).unref();
};

module.exports = { FILE, INTERVAL_MS, MAX_AGE_MS, write, check, watchClient, watchShards };

if (require.main === module) {
    const { ok, reason } = check();
    console.log(`${ok ? 'healthy' : 'unhealthy'}: ${reason}`);
    process.exit(ok ? 0 : 1);
}
