// The "Your data" line at the end of /help: what the bot keeps, where, for how long, how to remove it, and the
// policy link. Keep it in step with modules/forget.js (KEEP_DAYS, AUTO_NOTE) and the policies page's data section.
const POLICY = 'https://somethingveryclever.com/policies.html#data';

const DATA_NOTE = {
    name: 'Your data',
    value: 'D1-C3 keeps each channel\'s characters, pools, initiative and dice settings, plus your last roll, in Google\'s database. '
        + 'Last rolls and unfinished character edits are deleted 30 days after last use, and a server\'s data 30 days after the bot is removed. '
        + 'The rest stays until deleted: use /forget for your own data; server admins can delete all of a server\'s data there. '
        + `[Data policy](${POLICY})`,
};

module.exports = { POLICY, DATA_NOTE };
