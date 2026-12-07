'use strict';

const { isDeepStrictEqual } = require('node:util');

function resolvePollArchive(env, guildIds) {
  const guildId = env.DISCORD_POLL_ARCHIVE_GUILD_ID?.trim();
  const channelId = env.DISCORD_POLL_ARCHIVE_CHANNEL_ID?.trim();
  if (Boolean(channelId) !== Boolean(guildId)) {
    throw new Error('DISCORD_POLL_ARCHIVE_GUILD_ID 和 DISCORD_POLL_ARCHIVE_CHANNEL_ID 须配对填写。');
  }
  if (channelId) return { guildId, channelId };
  const legacyGuild = '1554018151094689853';
  if (env.DISCORD_RESTRICT_GUILDS === '1' && !guildIds.includes(legacyGuild)) {
    return { guildId: null, channelId: null };
  }
  return { guildId: legacyGuild, channelId: '1555055810818605107' };
}

// The Discord response includes IDs, versions and default values absent from builder JSON.
function comparableOptions(options = []) {
  return options.map(option => {
    const normalized = { type: option.type, name: option.name, description: option.description };
    for (const key of ['min_value','max_value','min_length','max_length','name_localizations','description_localizations']) {
      if (option[key] != null) normalized[key] = option[key];
    }
    if (option.required) normalized.required = true;
    if (option.autocomplete) normalized.autocomplete = true;
    if (option.options?.length) normalized.options = comparableOptions(option.options);
    if (option.channel_types?.length) normalized.channel_types = [...option.channel_types].sort((a,b)=>a-b);
    if (option.choices?.length) normalized.choices = option.choices.map(({name, value, name_localizations}) =>
      name_localizations ? {name,value,name_localizations} : {name,value});
    return normalized;
  });
}
function comparableCommand(command) {
  return {
    type: command.type ?? 1, name: command.name, description: command.description ?? '',
    name_localizations: command.name_localizations ?? null,
    description_localizations: command.description_localizations ?? null,
    default_member_permissions: command.default_member_permissions ?? null,
    nsfw: command.nsfw ?? false, options: comparableOptions(command.options),
  };
}
async function syncGuildCommands(rest, route, desired) {
  const key = command => (command.type ?? 1) + ':' + command.name;
  const existing = await rest.get(route, {query:new URLSearchParams({with_localizations:'true'})});
  const index = new Map(existing.map(command => [key(command),command]));
  let writes = 0;
  for (const command of desired) {
    const previous = index.get(key(command));
    if (previous && isDeepStrictEqual(comparableCommand(previous),comparableCommand(command))) continue;
    // POST upserts the owned name/type; unrelated commands retain their IDs and permissions.
    await rest.post(route,{body:command});
    writes++;
  }
  return writes;
}
module.exports = {resolvePollArchive,syncGuildCommands};
