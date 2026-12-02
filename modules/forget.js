const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { db } = require('../firestore');

//How long data is kept: a server's data after the bot is removed (so an accidental kick loses
//nothing), and each user's last roll / unfinished /character edit after it was last written.
const KEEP_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const keepUntil = (now = Date.now()) => new Date(now + KEEP_DAYS * DAY_MS);

//how often shard 0 looks for removed servers whose 30 days are up
const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;

//same root as modules/data.js's getDbRef()
const botRef = (client) => db.collection('Bots').doc(`${client.user.username}_Discord`);
const guildRef = (client, guildId) => botRef(client).collection('Guild').doc(guildId);
const removedRef = (client, guildId) => botRef(client).collection('Removed').doc(guildId);

//One user's own data: in a server, their per-user documents (last roll, unfinished /character edit)
//in every channel of that server. Character sheets, pools and initiative belong to the channel, so
//they stay. In a direct message the whole chat is theirs, so everything for it goes.
const forgetUser = async (client, { guildId, channelId, userId }) => {
    if (!guildId) {
        await db.recursiveDelete(botRef(client).collection('Channel').doc(channelId));
        return;
    }
    //listDocuments() also returns channels that only hold subcollections (no fields of their own)
    const channels = await guildRef(client, guildId).collection('Channel').listDocuments();
    for (const channel of channels) {
        await db.recursiveDelete(channel.collection('User').doc(userId));
    }
};

//Everything the bot keeps for one server: characters, pools, initiative, dice settings, every user's data.
const forgetGuild = async (client, guildId) => {
    await db.recursiveDelete(guildRef(client, guildId));
    await removedRef(client, guildId).delete();
};

//guildDelete also fires when a server is only unavailable (a Discord outage); that's not a removal
const markRemoved = (client, guild, now = Date.now()) => {
    if (!guild || guild.available === false) return Promise.resolve();
    return removedRef(client, guild.id).set({ removedAt: new Date(now), deleteAfter: keepUntil(now) });
};

//the bot was added back within the 30 days: keep the server's data
const unmarkRemoved = (client, guild) => removedRef(client, guild.id).delete();

//true if any shard is in the server; throws if a shard can't answer, so nothing is deleted on a guess
const stillInGuild = async (client, guildId) => {
    if (!client.shard) return client.guilds.cache.has(guildId);
    const answers = await client.shard.broadcastEval((c, { id }) => c.guilds.cache.has(id), { context: { id: guildId } });
    return answers.some(Boolean);
};

//Deletes the data of servers the bot left more than 30 days ago. Runs on one shard only.
const sweepRemoved = async (client, now = Date.now()) => {
    const due = await botRef(client).collection('Removed').where('deleteAfter', '<=', new Date(now)).get();
    let deleted = 0;
    for (const doc of due.docs) {
        try {
            //re-added while the bot was offline: guildCreate never fired, so check before deleting
            if (await stillInGuild(client, doc.id)) {
                await doc.ref.delete();
                continue;
            }
            await forgetGuild(client, doc.id);
            deleted++;
        } catch (error) {
            console.error(`forget sweep: server ${doc.id} skipped, tried again next sweep`, error);
        }
    }
    if (deleted) console.log(`forget sweep: deleted data of ${deleted} server(s) removed over ${KEEP_DAYS} days ago`);
    return deleted;
};

let sweeperStarted = false;
const startSweeper = (client) => {
    if (sweeperStarted || (client.shard && !client.shard.ids.includes(0))) return;
    sweeperStarted = true;
    const run = () => sweepRemoved(client).catch((error) => console.error('forget sweep failed', error));
    //wait a few minutes after start so every shard is in its servers before stillInGuild() asks
    setTimeout(run, 5 * 60 * 1000).unref();
    setInterval(run, SWEEP_EVERY_MS).unref();
};

const isAdmin = (interaction) => Boolean(interaction.guildId && interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));

const AUTO_NOTE = `Last rolls and unfinished character edits are deleted by themselves ${KEEP_DAYS} days after they were last used, and everything for a server is deleted ${KEEP_DAYS} days after the bot is removed from it.`;

const button = (id, label, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);

//Plain text (no embeds), so it works even without the Embed Links permission.
const forgetMenu = (interaction) => {
    const lines = [];
    const buttons = [button('forget:me', 'Delete my data', ButtonStyle.Danger)];
    if (!interaction.guildId) {
        lines.push('**Delete my data** removes everything this bot keeps for this direct message chat: last roll, characters, pools and settings.');
    } else {
        lines.push('**Delete my data** removes your last roll and any unfinished character edit in every channel of this server. Characters belong to their channel, so they stay.');
        if (isAdmin(interaction)) {
            lines.push('**Delete all server data** removes everything this bot keeps for this server: characters, destiny and story pools, initiative, dice settings and everyone\'s last rolls.');
            buttons.push(button('forget:server', 'Delete all server data', ButtonStyle.Danger));
        } else {
            lines.push('Someone with the Manage Server permission can delete everything this bot keeps for this server.');
        }
    }
    lines.push('Deleted data can\'t be recovered.', AUTO_NOTE);
    return { content: lines.join('\n\n'), components: [new ActionRowBuilder().addComponents(...buttons)] };
};

//the slash command: a private menu, so nothing is deleted by a mistyped command
const forgetCommand = (interaction) => interaction.reply({ ...forgetMenu(interaction), flags: MessageFlags.Ephemeral });

const runDelete = async (interaction, work, doneText) => {
    await interaction.update({ content: 'Deleting...', components: [] });
    try {
        await work();
    } catch (error) {
        console.error('forget failed', error);
        return interaction.editReply('Sorry, something went wrong and the data may not all be deleted. Please try /forget again.');
    }
    return interaction.editReply(doneText);
};

const forgetComponent = async ({ interaction, client }) => {
    const notAdmin = 'Only someone with the Manage Server permission can delete all server data.';
    switch (interaction.customId) {
        case 'forget:me':
            return runDelete(interaction,
                () => forgetUser(client, { guildId: interaction.guildId, channelId: interaction.channelId, userId: interaction.user.id }),
                interaction.guildId ? 'Done: your last rolls and unfinished character edits in this server are deleted.' : 'Done: everything for this chat is deleted.');
        case 'forget:server':
            if (!isAdmin(interaction)) return interaction.update({ content: notAdmin, components: [] });
            return interaction.update({
                content: 'This deletes **everything** this bot keeps for this server, for every channel and every member. It can\'t be undone. Are you sure?',
                components: [new ActionRowBuilder().addComponents(
                    button('forget:server-yes', 'Yes, delete everything', ButtonStyle.Danger),
                    button('forget:cancel', 'Cancel', ButtonStyle.Secondary))]
            });
        case 'forget:server-yes':
            if (!isAdmin(interaction)) return interaction.update({ content: notAdmin, components: [] });
            return runDelete(interaction, () => forgetGuild(client, interaction.guildId), 'Done: everything this bot kept for this server is deleted.');
        case 'forget:cancel':
            return interaction.update({ content: 'Nothing was deleted.', components: [] });
    }
};

module.exports = {
    KEEP_DAYS, keepUntil, forgetUser, forgetGuild, markRemoved, unmarkRemoved, sweepRemoved, startSweeper,
    forgetMenu, forgetCommand, forgetComponent
};
