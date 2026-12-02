#!/usr/bin/env node
'use strict';
// One-off clean-up: deletes last rolls (diceResult) and unfinished /character edits (trackDraft)
// saved before 3.7.0 and not used in the last 30 days. Entries written since 3.7.0 carry expireAt,
// so Firestore's TTL policy deletes them; these older ones have no date and would stay forever.
// The undated ones used in the last 30 days are kept but given expireAt = last save + 30 days
// (the same date the bot would have set), so TTL deletes them too unless the user rolls again.
// Characters, pools, initiative and channel/server settings are never touched.
//
//   node tools/cleanup-old-entries.js            (dry run: only counts, changes nothing)
//   node tools/cleanup-old-entries.js --delete   (deletes the old entries and dates the recent ones;
//                                                 the deletes can't be undone)
//
// On the server, inside the running bot container (it has the Firebase settings):
//   docker compose exec dice-roller node tools/cleanup-old-entries.js [--delete]
// Prints counts only, never server, channel or user ids.

const KEEP_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
// a user's last roll or unfinished edit, in a server channel or a direct message
const USER_ENTRY = /^Bots\/[^/]+\/(Guild\/[^/]+\/)?Channel\/[^/]+\/User\/[^/]+\/Data\/(diceResult|trackDraft)$/;

const toMs = (t) => (t && t.toMillis ? t.toMillis() : new Date(t).getTime());

// Returns { checked, userEntries, dated, recent, old, deleted, dateAdded, failed }.
const cleanup = async (db, { apply = false, now = Date.now() } = {}) => {
    const cutoff = now - KEEP_DAYS * DAY_MS;
    const counts = { checked: 0, userEntries: 0, dated: 0, recent: 0, old: 0, deleted: 0, dateAdded: 0, failed: 0 };
    const toDelete = [];
    const toDate = [];
    // select() keeps the download small; documents without expireAt still come back (empty)
    for await (const doc of db.collectionGroup('Data').select('expireAt').stream()) {
        counts.checked++;
        if (!USER_ENTRY.test(doc.ref.path)) continue;
        counts.userEntries++;
        if (doc.get('expireAt') !== undefined) { counts.dated++; continue; }
        const item = { ref: doc.ref, updateTime: doc.updateTime };
        if (toMs(doc.updateTime) > cutoff) { counts.recent++; toDate.push(item); continue; }
        counts.old++;
        toDelete.push(item);
    }
    if (!apply || (!toDelete.length && !toDate.length)) return counts;

    // BulkWriter sends the last partial batch only on close(), so close first, then collect results.
    // lastUpdateTime: an entry rewritten since the count (the user rolled again, so the bot gave it a
    // date) is neither deleted nor re-dated; it counts as failed and a re-run finds it dated.
    const writer = db.bulkWriter();
    const results = [
        ...toDelete.map(({ ref, updateTime }) => writer.delete(ref, { lastUpdateTime: updateTime })
            .then(() => { counts.deleted++; })
            .catch(() => { counts.failed++; })),
        // only the date is added; the saved roll or edit itself is left as it is
        ...toDate.map(({ ref, updateTime }) => writer.update(ref, { expireAt: new Date(toMs(updateTime) + KEEP_DAYS * DAY_MS) }, { lastUpdateTime: updateTime })
            .then(() => { counts.dateAdded++; })
            .catch(() => { counts.failed++; }))
    ];
    await writer.close();
    await Promise.all(results);
    return counts;
};

const report = (c, apply) => [
    `Checked ${c.checked} saved entries; ${c.userEntries} are last rolls or unfinished edits.`,
    `  ${c.dated} have a delete-after date (deleted by themselves, left alone)`,
    `  ${c.recent} have no date but were used in the last ${KEEP_DAYS} days` + (apply ? '' : ` (would be kept and given a date ${KEEP_DAYS} days after their last save with --delete)`),
    `  ${c.old} have no date and were not used in the last ${KEEP_DAYS} days` + (apply ? '' : ' (would be deleted with --delete)'),
    ...(apply ? [`Deleted ${c.deleted}, dated ${c.dateAdded}, not changed ${c.failed} (failed, or used again since the count).` + (c.failed ? ' Run again with --delete to retry.' : '')] : ['Dry run: nothing was changed.'])
].join('\n');

if (require.main === module) {
    const args = process.argv.slice(2);
    const unknown = args.filter((a) => a !== '--delete');
    if (unknown.length) {
        console.error(`Unknown option: ${unknown.join(' ')}\nUse no option for a dry run, or --delete.`);
        process.exit(2);
    }
    const apply = args.includes('--delete');
    const { db } = require('../firestore');
    cleanup(db, { apply })
        .then((c) => { console.log(report(c, apply)); process.exit(c.failed ? 1 : 0); })
        .catch((error) => { console.error('clean-up failed, nothing more was deleted:', error.message); process.exit(1); });
}

module.exports = { cleanup, report, USER_ENTRY, KEEP_DAYS };
