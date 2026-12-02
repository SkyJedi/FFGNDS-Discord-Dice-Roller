// Start-up and command tests: every slash command in commands.js is valid for Discord, the bot's code loads, and
// each command, run through handlers.js with a fake Discord interaction, gets an answer (or the right refusal).
// A small in-memory stand-in replaces Firestore, and index.js (which logs into Discord) is replaced by a recorder,
// so no keys or network are needed. Run: npm test (or node --test test/commands.test.js)
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const Module = require('module');
const { PermissionFlagsBits, MessageFlags } = require('discord.js');

const root = path.join(__dirname, '..');

// --- in-memory Firestore stand-in (documents keyed by path; enough for data.js and forget.js) ---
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
    listDocuments: async () => [],
    where: () => ({ get: async () => ({ docs: [] }) })
});
const db = { collection: (name) => collRef(name), recursiveDelete: async () => {} };

// --- index.js stand-in: records every answer the bot sends ---
const answers = [];
const textOf = (payload) => (typeof payload === 'string' ? payload : payload?.embeds?.[0]?.data?.description ?? payload?.content ?? '');
const main = {
    respond: async (interaction, payload) => { answers.push({ interaction, text: textOf(payload), payload }); },
    sendMessage: async ({ interaction, embed, text }) => {
        answers.push({ interaction, text: text ?? embed?.data?.description ?? '', embed });
    },
    textEmbed: (text) => ({ data: { description: text } }),
    // deliberately rethrows, so an error the bot would only log fails the test instead
    logError: (context, error) => { throw error; }
};

const stub = (file, exports) => {
    const id = path.join(root, file);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('firestore.js', { db });
stub('index.js', main);
// config.json holds the live token and isn't in git: the test gets its own, with only the keys the code reads
const config = { prefix: '!', adminID: 'admin-1', maxRollsPerDie: 100 };
stub('config.json', config);
const CONFIG = path.join(root, 'config.json');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (/(^|\/)config(\.json)?$/.test(request) && parent?.filename?.startsWith(root)
        && path.resolve(path.dirname(parent.filename), request).replace(/\.json$/, '') === CONFIG.replace(/\.json$/, '')) {
        return CONFIG;
    }
    return resolve.call(this, request, parent, ...rest);
};

const commands = require(path.join(root, 'commands.js'));
const { version } = require(path.join(root, 'package.json'));

// a rejected promise from a command the handler didn't await still counts as a failure
const stray = [];
process.on('unhandledRejection', (error) => stray.push(error));

const BOT = 'Bots/D1-C3_Discord';
const ADMIN = config.adminID;
const respawned = [];
const client = {
    user: { id: '100', username: 'D1-C3' },
    shard: {
        count: 1,
        fetchClientValues: async () => [ 3 ],
        broadcastEval: async () => [ 42 ],
        respawnAll: async () => { respawned.push(true); }
    }
};

const setMode = (channelId, mode) => store.set(`${BOT}/Guild/g1/Channel/${channelId}/Data/channelEmoji`, { channelEmoji: mode });

// A fake slash command (or button) in server g1. `allow` lists the bot's permissions in the channel.
const fakeInteraction = ({ commandName, customId, channelId = 'c1', userId = 'u1', input = null,
    allow = [ PermissionFlagsBits.UseExternalEmojis, PermissionFlagsBits.EmbedLinks ] }) => {
    const calls = [];
    const record = (kind) => async (payload) => { calls.push([ kind, payload ]); return fakeMessage; };
    const fakeMessage = { id: 'm1', edit: async () => fakeMessage, delete: async () => {}, createMessageComponentCollector: () => ({ on: () => {} }) };
    return {
        calls, commandName, customId,
        isButton: () => Boolean(customId),
        isModalSubmit: () => false,
        isChatInputCommand: () => !customId,
        guild: { id: 'g1' },
        guildId: 'g1',
        channel: { id: channelId, permissionsFor: () => ({ has: (flag) => allow.includes(flag) }) },
        channelId,
        user: { id: userId, username: 'tester' },
        member: { displayName: 'tester' },
        memberPermissions: { has: () => false },
        options: {
            getString: (name) => (name === 'input' ? input : null),
            getBoolean: () => null,
            getInteger: () => null
        },
        reply: record('reply'),
        deferReply: record('deferReply'),
        editReply: record('editReply'),
        followUp: record('followUp'),
        update: record('update'),
        showModal: record('showModal'),
        deferUpdate: record('deferUpdate'),
        deleteReply: record('deleteReply'),
        fetchReply: async () => fakeMessage
    };
};

let handlers;
const run = async (options) => {
    const interaction = fakeInteraction(options);
    answers.length = 0;
    await handlers.onInteraction({ interaction, client });
    // commands that answer without awaiting (help, crit, poly ...) finish a little later: wait up to 1 s for an answer
    const result = () => ({ interaction, answers: answers.filter((a) => a.interaction === interaction) });
    for (let waited = 0; !answered(result()) && waited < 1000; waited += 5) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setImmediate(resolve));
    return result();
};
const refused = ({ answers: list }) => list.some((a) => a.text === 'This command is not available in this channel.');
const answered = ({ interaction, answers: list }) => list.length > 0 || interaction.calls.some(([ kind ]) => kind !== 'deferReply');

test('every slash command is valid for Discord and defined once', () => {
    assert.ok(commands.length > 0 && commands.length <= 100);
    const names = new Set();
    for (const json of commands) {
        assert.match(json.name, /^[a-z0-9_-]{1,32}$/, `name ${json.name}`);
        assert.ok(json.description && json.description.length <= 100, `/${json.name} description`);
        assert.ok((json.options ?? []).length <= 25, `/${json.name} has more than 25 options`);
        assert.ok(!names.has(json.name), `/${json.name} is defined twice`);
        names.add(json.name);
    }
    for (const required of [ 'help', 'feedback', 'chipin', 'forget' ]) assert.ok(names.has(required), `/${required} missing`);
});

test('the bot starts: handlers and every module load', () => {
    handlers = require(path.join(root, 'handlers.js'));
    assert.strictEqual(typeof handlers.onInteraction, 'function');
    for (const mod of [ 'modules/SW.GENESYS/index.js', 'modules/L5R/index.js', 'modules/index.js' ]) {
        assert.ok(require(path.join(root, mod)), mod);
    }
});

test('every command gets an answer in some channel mode, nothing is left hanging', async () => {
    for (const { name } of commands) {
        if (name === 'restart') continue; // admin only, tested below
        // fresh each time: /swrpg, /genesys and /l5r switch the channel they're used in
        store.clear();
        setMode('sw', 'swrpg');
        setMode('gen', 'genesys');
        setMode('l5r', 'l5r');
        const results = [];
        for (const channelId of [ 'sw', 'gen', 'l5r' ]) {
            // a command meant for another game's channel is refused there; that's an answer too
            const result = await run({ commandName: name, channelId, input: name === 'poly' ? '1d6' : null });
            assert.ok(answered(result), `/${name} in a ${channelId} channel got no answer`);
            results.push(result);
        }
        assert.ok(results.some((r) => !refused(r)), `/${name} is refused in every channel mode: it has no handler`);
    }
    assert.deepStrictEqual(stray, [], 'a command failed without being awaited');
});

test('commands for one game are refused in the other game\'s channels', async () => {
    store.clear();
    setMode('l5r', 'l5r');
    assert.ok(refused(await run({ commandName: 'crit', channelId: 'l5r' })), '/crit in L5R');
    assert.ok(!refused(await run({ commandName: 'crit', channelId: 'sw' })), '/crit in SWRPG (the default)');
    assert.ok(refused(await run({ commandName: 'keep', channelId: 'sw', input: '1' })), '/keep in SWRPG');
    assert.ok(!refused(await run({ commandName: 'keep', channelId: 'l5r', input: '1' })), '/keep in L5R');
});

test('/feedback opens the pop-up, /chipin and /forget answer privately', async () => {
    const feedback = require(path.join(root, 'modules/feedback.js'));
    const pop = await run({ commandName: 'feedback' });
    assert.strictEqual(pop.interaction.calls[0][0], 'showModal');
    assert.strictEqual(pop.interaction.calls[0][1].toJSON().custom_id, feedback.MODAL_ID);

    for (const commandName of [ 'chipin', 'forget' ]) {
        const { interaction } = await run({ commandName });
        assert.strictEqual(interaction.calls[0][0], 'reply', `/${commandName}`);
        assert.strictEqual(interaction.calls[0][1].flags, MessageFlags.Ephemeral, `/${commandName} is private`);
    }
});

test('/ver, /poly, /help and switching game answer with the right text', async () => {
    store.clear();
    assert.match((await run({ commandName: 'ver' })).answers[0].text, new RegExp(`version: ${version.replace(/\./g, '\\.')}`));
    assert.match((await run({ commandName: 'poly', input: '2d6+1' })).answers[0].text, /^rolled: {2}`2d6\+1` \(\d+ \+ \d+\) \+ 1 = \d+\.$/);
    const help = (await run({ commandName: 'help' })).answers[0].embed.toJSON();
    assert.ok(help.fields.some((field) => field.name === 'Your data'), '/help has the Your data line');

    const switched = await run({ commandName: 'l5r', channelId: 'c7' });
    assert.match(switched.answers[0].text, /will now use l5r dice/);
    assert.strictEqual(store.get(`${BOT}/Guild/g1/Channel/c7/Data/channelEmoji`).channelEmoji, 'l5r');
});

test('menus (/roll, /destiny ...) open privately; other answers are public', async () => {
    for (const commandName of [ 'roll', 'reroll', 'character', 'destiny', 'story', 'initiative' ]) {
        const { interaction } = await run({ commandName });
        assert.deepStrictEqual(interaction.calls[0], [ 'deferReply', { flags: MessageFlags.Ephemeral } ], `/${commandName}`);
    }
    const { interaction } = await run({ commandName: 'crit' });
    assert.deepStrictEqual(interaction.calls[0], [ 'deferReply', undefined ]);
});

test('missing channel permissions get a private explanation instead of a broken reply', async () => {
    const noEmoji = await run({ commandName: 'crit', allow: [ PermissionFlagsBits.EmbedLinks ] });
    assert.strictEqual(noEmoji.interaction.calls[0][1].flags, MessageFlags.Ephemeral);
    assert.match(noEmoji.interaction.calls[0][1].embeds[0].data.description, /Use External Emoji/);

    const noEmbeds = await run({ commandName: 'crit', allow: [ PermissionFlagsBits.UseExternalEmojis ] });
    assert.match(noEmbeds.interaction.calls[0][1].content, /Embed Links/);
});

test('/restart works only for the admin', async () => {
    respawned.length = 0;
    assert.ok(refused(await run({ commandName: 'restart', userId: 'someone-else' })));
    assert.strictEqual(respawned.length, 0);
    const admin = await run({ commandName: 'restart', userId: ADMIN });
    assert.ok(!refused(admin));
    assert.strictEqual(respawned.length, 1);
});

test('no command failed without being awaited, in any test above', async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepStrictEqual(stray, []);
});
