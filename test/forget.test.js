// Offline tests for /forget, the 30-day removal clean-up and per-user expiry (modules/forget.js, modules/data.js).
// A small in-memory stand-in replaces Firestore, so no keys or network are needed.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const root = path.join(__dirname, '..');

// --- in-memory Firestore stand-in: documents keyed by their full path ---
const store = new Map();
const docRef = (p) => ({
    path: p,
    id: p.split('/').pop(),
    collection: (name) => collRef(`${p}/${name}`),
    get: async () => ({ exists: store.has(p), id: p.split('/').pop(), data: () => store.get(p) }),
    set: async (fields, { merge } = {}) => { store.set(p, merge ? { ...store.get(p), ...fields } : { ...fields }); },
    delete: async () => { store.delete(p); }
});
const collRef = (p) => ({
    doc: (id) => docRef(`${p}/${id}`),
    // like Firestore, lists documents that only hold subcollections too
    listDocuments: async () => {
        const ids = new Set();
        for (const key of store.keys()) {
            if (key.startsWith(`${p}/`)) ids.add(key.slice(p.length + 1).split('/')[0]);
        }
        return [...ids].map((id) => docRef(`${p}/${id}`));
    },
    where: (field, op, value) => ({
        get: async () => {
            assert.strictEqual(op, '<=');
            const docs = [];
            for (const [key, data] of store) {
                const rest = key.slice(p.length + 1);
                if (key.startsWith(`${p}/`) && !rest.includes('/') && data[field] <= value) {
                    docs.push({ id: rest, ref: docRef(key), data: () => data });
                }
            }
            return { docs };
        }
    })
});
const db = {
    collection: (name) => collRef(name),
    recursiveDelete: async (ref) => {
        for (const key of [...store.keys()]) if (key === ref.path || key.startsWith(`${ref.path}/`)) store.delete(key);
    }
};

const stub = (file, exports) => {
    const id = require.resolve(path.join(root, file));
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('firestore.js', { db });
stub('config.json', { prefix: '!' });
stub('index.js', { logError: (context, error) => { throw error; } });

const forget = require(path.join(root, 'modules/forget.js'));
const data = require(path.join(root, 'modules/data.js'));

const BOT = 'Bots/D1-C3_Discord';
const client = { user: { username: 'D1-C3' }, guilds: { cache: new Set() } };

const seed = () => {
    store.clear();
    const g = `${BOT}/Guild/g1`;
    store.set(`${g}/Channel/c1/Data/characterStatus`, { characterStatus: { Han: {} } });
    store.set(`${g}/Channel/c1/User/u1/Data/diceResult`, { diceResult: { y: [1] } });
    store.set(`${g}/Channel/c1/User/u2/Data/diceResult`, { diceResult: { g: [2] } });
    store.set(`${g}/Channel/c2/User/u1/Data/trackDraft`, { trackDraft: { name: 'Han' } });
    store.set(`${g}/Data/prefix`, { prefix: '!' });
    store.set(`${BOT}/Guild/g2/Channel/c9/User/u1/Data/diceResult`, { diceResult: {} });
    store.set(`${BOT}/Channel/dm1/Data/characterStatus`, { characterStatus: {} });
    store.set(`${BOT}/Channel/dm1/User/u1/Data/diceResult`, { diceResult: {} });
};
const keys = () => [...store.keys()].sort();

test('Delete my data in a server removes only that user\'s rolls and edits there', async () => {
    seed();
    await forget.forgetUser(client, { guildId: 'g1', channelId: 'c1', userId: 'u1' });
    assert.deepStrictEqual(keys(), [
        `${BOT}/Channel/dm1/Data/characterStatus`,
        `${BOT}/Channel/dm1/User/u1/Data/diceResult`,
        `${BOT}/Guild/g1/Channel/c1/Data/characterStatus`,
        `${BOT}/Guild/g1/Channel/c1/User/u2/Data/diceResult`,
        `${BOT}/Guild/g1/Data/prefix`,
        `${BOT}/Guild/g2/Channel/c9/User/u1/Data/diceResult`
    ]);
});

test('Delete my data in a direct message removes that whole chat', async () => {
    seed();
    await forget.forgetUser(client, { guildId: null, channelId: 'dm1', userId: 'u1' });
    assert.ok(!keys().some((k) => k.includes('/Channel/dm1/')));
    assert.ok(store.has(`${BOT}/Guild/g1/Channel/c1/User/u1/Data/diceResult`));
});

test('Delete all server data removes everything for that server only', async () => {
    seed();
    await forget.forgetGuild(client, 'g1');
    assert.ok(!keys().some((k) => k.includes('/Guild/g1/')));
    assert.ok(store.has(`${BOT}/Guild/g2/Channel/c9/User/u1/Data/diceResult`));
    assert.ok(store.has(`${BOT}/Channel/dm1/Data/characterStatus`));
});

test('removal waits 30 days, an outage is not a removal, re-adding calls it off', async () => {
    seed();
    const now = Date.UTC(2026, 11, 2);
    await forget.markRemoved(client, { id: 'g1', available: false }, now);
    assert.ok(!store.has(`${BOT}/Removed/g1`), 'outage must not mark');
    await forget.markRemoved(client, { id: 'g1', available: true }, now);
    await forget.markRemoved(client, { id: 'g2', available: true }, now);
    await forget.unmarkRemoved(client, { id: 'g2' });

    assert.strictEqual(await forget.sweepRemoved(client, now + 29 * 86400000), 0);
    assert.ok(store.has(`${BOT}/Guild/g1/Data/prefix`), 'kept before 30 days');

    assert.strictEqual(await forget.sweepRemoved(client, now + 30 * 86400000), 1);
    assert.ok(!keys().some((k) => k.includes('/Guild/g1/')), 'g1 deleted after 30 days');
    assert.ok(!store.has(`${BOT}/Removed/g1`));
    assert.ok(store.has(`${BOT}/Guild/g2/Channel/c9/User/u1/Data/diceResult`), 'g2 was re-added');
});

test('sweep keeps a server the bot is back in, and asks every shard', async () => {
    seed();
    const now = Date.UTC(2026, 11, 2);
    await forget.markRemoved(client, { id: 'g1' }, now);
    const sharded = { ...client, shard: { ids: [0], broadcastEval: async (fn, { context }) => [false, context.id === 'g1'] } };
    assert.strictEqual(await forget.sweepRemoved(sharded, now + 31 * 86400000), 0);
    assert.ok(store.has(`${BOT}/Guild/g1/Data/prefix`));
    assert.ok(!store.has(`${BOT}/Removed/g1`), 'marker cleared');

    await forget.markRemoved(client, { id: 'g1' }, now);
    const broken = { ...client, shard: { ids: [0], broadcastEval: async () => { throw new Error('shard down'); } } };
    const quiet = console.error;
    console.error = () => {};
    try {
        assert.strictEqual(await forget.sweepRemoved(broken, now + 31 * 86400000), 0);
    } finally {
        console.error = quiet;
    }
    assert.ok(store.has(`${BOT}/Guild/g1/Data/prefix`), 'nothing deleted when a shard cannot answer');
});

test('last rolls and edits get expireAt; shared data does not; expired reads come back empty', async () => {
    store.clear();
    const message = { guild: { id: 'g1' }, channel: { id: 'c1' }, author: { id: 'u1' } };
    await data.writeData(client, message, 'diceResult', { y: [1] });
    await data.writeData(client, message, 'trackDraft', { name: 'Han' });
    await data.writeData(client, message, 'characterStatus', { Han: {} });
    const roll = store.get(`${BOT}/Guild/g1/Channel/c1/User/u1/Data/diceResult`);
    const days = (roll.expireAt.getTime() - Date.now()) / 86400000;
    assert.ok(days > 29.9 && days <= 30, `expireAt ~30 days ahead, got ${days}`);
    assert.ok(store.get(`${BOT}/Guild/g1/Channel/c1/User/u1/Data/trackDraft`).expireAt instanceof Date);
    assert.strictEqual(store.get(`${BOT}/Guild/g1/Channel/c1/Data/characterStatus`).expireAt, undefined);
    assert.deepStrictEqual(await data.readData(client, message, 'diceResult'), { y: [1] });

    roll.expireAt = new Date(Date.now() - 1000);
    assert.deepStrictEqual(await data.readData(client, message, 'diceResult'), {});
});

// --- the /forget menu and buttons, with a fake interaction ---
const fakeInteraction = ({ customId, guildId = 'g1', admin = false }) => {
    const calls = [];
    return {
        calls, customId, guildId, channelId: guildId ? 'c1' : 'dm1', user: { id: 'u1' },
        memberPermissions: guildId ? { has: () => admin } : null,
        reply: async (p) => calls.push(['reply', p]),
        update: async (p) => calls.push(['update', p]),
        editReply: async (p) => calls.push(['editReply', p])
    };
};
const buttonIds = (payload) => payload.components.flatMap((row) => row.toJSON().components.map((c) => c.custom_id));

test('menu: everyone gets Delete my data; only admins get Delete all server data', () => {
    assert.deepStrictEqual(buttonIds(forget.forgetMenu(fakeInteraction({}))), ['forget:me']);
    assert.deepStrictEqual(buttonIds(forget.forgetMenu(fakeInteraction({ admin: true }))), ['forget:me', 'forget:server']);
    assert.deepStrictEqual(buttonIds(forget.forgetMenu(fakeInteraction({ guildId: null }))), ['forget:me']);
});

test('server delete needs a confirm, and is refused to non-admins at every click', async () => {
    seed();
    const first = fakeInteraction({ customId: 'forget:server', admin: true });
    await forget.forgetComponent({ interaction: first, client });
    assert.deepStrictEqual(buttonIds(first.calls[0][1]), ['forget:server-yes', 'forget:cancel']);
    assert.ok(store.has(`${BOT}/Guild/g1/Data/prefix`), 'nothing deleted before the confirm');

    const sneaky = fakeInteraction({ customId: 'forget:server-yes', admin: false });
    await forget.forgetComponent({ interaction: sneaky, client });
    assert.match(sneaky.calls[0][1].content, /Manage Server/);
    assert.ok(store.has(`${BOT}/Guild/g1/Data/prefix`));

    const cancel = fakeInteraction({ customId: 'forget:cancel', admin: true });
    await forget.forgetComponent({ interaction: cancel, client });
    assert.strictEqual(cancel.calls[0][1].content, 'Nothing was deleted.');

    const yes = fakeInteraction({ customId: 'forget:server-yes', admin: true });
    await forget.forgetComponent({ interaction: yes, client });
    assert.ok(!keys().some((k) => k.includes('/Guild/g1/')));
    assert.match(yes.calls.at(-1)[1], /^Done/);
});

test('Delete my data button deletes and says so; a failure says to try again', async () => {
    seed();
    const me = fakeInteraction({ customId: 'forget:me' });
    await forget.forgetComponent({ interaction: me, client });
    assert.ok(!store.has(`${BOT}/Guild/g1/Channel/c1/User/u1/Data/diceResult`));
    assert.match(me.calls.at(-1)[1], /^Done/);

    const saved = db.recursiveDelete;
    db.recursiveDelete = async () => { throw new Error('offline'); };
    const quiet = console.error;
    console.error = () => {};
    try {
        const fail = fakeInteraction({ customId: 'forget:me' });
        await forget.forgetComponent({ interaction: fail, client });
        assert.match(fail.calls.at(-1)[1], /try \/forget again/);
    } finally {
        db.recursiveDelete = saved;
        console.error = quiet;
    }
});
