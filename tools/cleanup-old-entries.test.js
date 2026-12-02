// Offline test for tools/cleanup-old-entries.js with a small in-memory Firestore stand-in.
// Run: npm test (or node --test tools/cleanup-old-entries.test.js)
const test = require('node:test');
const assert = require('node:assert');
const { cleanup, report } = require('./cleanup-old-entries');

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 2);
const BOT = 'Bots/D1-C3_Discord';
const RECENT = `${BOT}/Guild/g1/Channel/c1/User/u3/Data/diceResult`;

// path -> { data, updated (ms) }
const makeDb = (entries, { failOn = [] } = {}) => {
    const store = new Map(Object.entries(entries));
    const ref = (path) => ({ path });
    return {
        store,
        collectionGroup: (name) => ({
            select: (field) => ({
                stream: async function* () {
                    for (const [path, { data, updated }] of store) {
                        const parts = path.split('/');
                        if (parts[parts.length - 2] !== name) continue;
                        const projected = field in data ? { [field]: data[field] } : {};
                        yield { ref: ref(path), get: (f) => projected[f], updateTime: { toMillis: () => updated } };
                    }
                }
            })
        }),
        // like the real BulkWriter: nothing is sent (no delete promise settles) until close()
        bulkWriter: () => {
            const queued = [];
            const write = (r, pre, apply) => new Promise((resolve, reject) => queued.push(() => {
                if (failOn.includes(r.path)) return reject(new Error('write failed'));
                if (pre && pre.lastUpdateTime.toMillis() !== store.get(r.path).updated) return reject(new Error('FAILED_PRECONDITION'));
                apply();
                resolve();
            }));
            return {
                delete: (r, pre) => write(r, pre, () => store.delete(r.path)),
                update: (r, fields, pre) => write(r, pre, () => {
                    const e = store.get(r.path);
                    store.set(r.path, { data: { ...e.data, ...fields }, updated: e.updated + 1 });
                }),
                close: async () => { queued.splice(0).forEach((send) => send()); }
            };
        }
    };
};

const entries = () => ({
    // old, no date: deleted
    [`${BOT}/Guild/g1/Channel/c1/User/u1/Data/diceResult`]: { data: { diceResult: {} }, updated: NOW - 90 * DAY },
    [`${BOT}/Guild/g1/Channel/c2/User/u2/Data/trackDraft`]: { data: { trackDraft: {} }, updated: NOW - 31 * DAY },
    [`${BOT}/Channel/dm1/User/u1/Data/diceResult`]: { data: { diceResult: {} }, updated: NOW - 400 * DAY },
    // no date but used recently: kept, and given a date 30 days after its last save
    [RECENT]: { data: { diceResult: { roll: 'kept' } }, updated: NOW - 5 * DAY },
    // has expireAt (3.7.0+), even if old: TTL's job, kept
    [`${BOT}/Guild/g1/Channel/c1/User/u4/Data/diceResult`]: { data: { diceResult: {}, expireAt: new Date(NOW - DAY) }, updated: NOW - 31 * DAY },
    // shared data, however old: never touched
    [`${BOT}/Guild/g1/Channel/c1/Data/characterStatus`]: { data: { characterStatus: {} }, updated: NOW - 900 * DAY },
    [`${BOT}/Guild/g1/Channel/c1/Data/diceResult`]: { data: { diceResult: {} }, updated: NOW - 900 * DAY },
    [`${BOT}/Guild/g1/Data/prefix`]: { data: { prefix: '!' }, updated: NOW - 900 * DAY },
    [`${BOT}/Channel/dm1/Data/destinyPool`]: { data: { destinyPool: {} }, updated: NOW - 900 * DAY },
    // a user doc under some other path shape: not ours
    [`Other/x/User/u1/Data/diceResult`]: { data: { diceResult: {} }, updated: NOW - 900 * DAY }
});
const OLD = [
    `${BOT}/Guild/g1/Channel/c1/User/u1/Data/diceResult`,
    `${BOT}/Guild/g1/Channel/c2/User/u2/Data/trackDraft`,
    `${BOT}/Channel/dm1/User/u1/Data/diceResult`
];

test('dry run counts and changes nothing', async () => {
    const db = makeDb(entries());
    const c = await cleanup(db, { now: NOW });
    assert.deepStrictEqual(c, { checked: 10, userEntries: 5, dated: 1, recent: 1, old: 3, deleted: 0, dateAdded: 0, failed: 0 });
    assert.strictEqual(db.store.size, 10);
    assert.strictEqual(db.store.get(RECENT).data.expireAt, undefined);
    assert.match(report(c, false), /Dry run: nothing was changed/);
    assert.match(report(c, false), /would be kept and given a date 30 days after their last save/);
});

test('--delete removes old undated entries and dates the recent ones', async () => {
    const before = entries();
    const db = makeDb(before);
    const c = await cleanup(db, { now: NOW, apply: true });
    assert.strictEqual(c.deleted, 3);
    assert.strictEqual(c.dateAdded, 1);
    assert.strictEqual(c.failed, 0);
    for (const p of OLD) assert.ok(!db.store.has(p), `${p} deleted`);
    assert.strictEqual(db.store.size, 7);
    // the recent entry keeps its roll and gets expireAt = last save + 30 days (25 days from now)
    const kept = db.store.get(RECENT).data;
    assert.deepStrictEqual(kept.diceResult, { roll: 'kept' });
    assert.ok(kept.expireAt instanceof Date);
    assert.strictEqual(kept.expireAt.getTime(), NOW - 5 * DAY + 30 * DAY);
    // nothing else changed: the already-dated entry and shared data are as they were
    for (const [p, e] of Object.entries(before)) {
        if (p === RECENT || OLD.includes(p)) continue;
        assert.deepStrictEqual(db.store.get(p), e, `${p} untouched`);
    }
    assert.match(report(c, true), /Deleted 3, dated 1, not changed 0/);
    // a second run finds nothing more to delete or date
    const again = await cleanup(db, { now: NOW, apply: true });
    assert.strictEqual(again.old, 0);
    assert.strictEqual(again.recent, 0);
    assert.strictEqual(again.dated, 2);
});

test('a date lands after now, so a kept entry still reads as a live roll', async () => {
    // the oldest entry still counted as recent (a minute inside the 30 days) gets a date a minute ahead of now
    const p = `${BOT}/Guild/g/Channel/c/User/u/Data/trackDraft`;
    const db = makeDb({ [p]: { data: { trackDraft: {} }, updated: NOW - 30 * DAY + 60000 } });
    const c = await cleanup(db, { now: NOW, apply: true });
    assert.strictEqual(c.dateAdded, 1);
    assert.strictEqual(db.store.get(p).data.expireAt.getTime(), NOW + 60000);
});

test('exactly 30 days old is deleted, a minute younger is kept', async () => {
    const p = `${BOT}/Guild/g/Channel/c/User/u/Data/diceResult`;
    assert.strictEqual((await cleanup(makeDb({ [p]: { data: {}, updated: NOW - 30 * DAY } }), { now: NOW })).old, 1);
    assert.strictEqual((await cleanup(makeDb({ [p]: { data: {}, updated: NOW - 30 * DAY + 60000 } }), { now: NOW })).recent, 1);
});

test('a failed delete is counted and the report says to run again', async () => {
    const db = makeDb(entries(), { failOn: [OLD[0]] });
    const c = await cleanup(db, { now: NOW, apply: true });
    assert.strictEqual(c.deleted, 2);
    assert.strictEqual(c.failed, 1);
    assert.ok(db.store.has(OLD[0]));
    assert.match(report(c, true), /Run again with --delete/);
});

test('a failed dating is counted and leaves the entry as it was', async () => {
    const db = makeDb(entries(), { failOn: [RECENT] });
    const c = await cleanup(db, { now: NOW, apply: true });
    assert.strictEqual(c.dateAdded, 0);
    assert.strictEqual(c.failed, 1);
    assert.strictEqual(db.store.get(RECENT).data.expireAt, undefined);
    assert.match(report(c, true), /Run again with --delete/);
});

test('a recent entry rewritten after the count (user rolled again) keeps the bot\'s date', async () => {
    const db = makeDb(entries());
    const realBulkWriter = db.bulkWriter;
    const botDate = new Date(NOW + 30 * DAY);
    db.bulkWriter = () => {
        db.store.set(RECENT, { data: { diceResult: { roll: 'new' }, expireAt: botDate }, updated: NOW });
        return realBulkWriter();
    };
    const c = await cleanup(db, { now: NOW, apply: true });
    assert.strictEqual(c.dateAdded, 0);
    assert.strictEqual(c.failed, 1);
    assert.deepStrictEqual(db.store.get(RECENT).data, { diceResult: { roll: 'new' }, expireAt: botDate });
});

test('an entry rewritten after the count (user rolled again) is not deleted', async () => {
    const db = makeDb(entries());
    const realBulkWriter = db.bulkWriter;
    // the user rolls between the scan and the delete: the bot rewrites the entry with expireAt
    db.bulkWriter = () => {
        db.store.set(OLD[0], { data: { diceResult: {}, expireAt: new Date(NOW + 30 * DAY) }, updated: NOW });
        return realBulkWriter();
    };
    const c = await cleanup(db, { now: NOW, apply: true });
    assert.strictEqual(c.deleted, 2);
    assert.strictEqual(c.failed, 1);
    assert.ok(db.store.has(OLD[0]));
});

test('the report never prints ids', async () => {
    const text = report(await cleanup(makeDb(entries()), { now: NOW }), false);
    assert.ok(!/g1|c1|u1|dm1/.test(text));
});
