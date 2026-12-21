const inviteTracker = require('../utils/inviteTracker');

module.exports = {
  name: 'inviteCreate',

  async execute(invite) {
    inviteTracker.onInviteCreate(invite);
  },
};
