// Every seasonal theme pack the bot knows, by key. Kept free of discord.js and the
// database so embeds.js can read pack colors without pulling in the theme service.
module.exports = {
  christmas: require('./christmasPack'),
};
