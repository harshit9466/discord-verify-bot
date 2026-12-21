const inviteTracker = require('../utils/inviteTracker');

module.exports = {
  name: 'inviteDelete',

  async execute(invite) {
    inviteTracker.onInviteDelete(invite);
  },
};
