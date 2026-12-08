require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client,
  Events,
  GatewayIntentBits,
  PermissionsBitField,
  EmbedBuilder,
  SlashCommandBuilder,
  MessageFlags
} = require('discord.js');

// Optional .env settings:
//   DISCORD_TOKEN   = your bot token
//   GUILD_ID        = your server ID (slash commands appear instantly; if empty they are registered globally)
//   HATO_ROLE_ID    = ID of the role pinged 1 hour before a scrim (otherwise a role named "hato" is used)
//   SCRIM_ROLE_IDS  = comma-separated role IDs allowed to use setscrim / cancelscrim (admins always can)

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

// ---------- Ranking storage (saved to ranks.json) ----------
const RANKS_FILE = path.join(__dirname, 'ranks.json');

function loadRanks() {
  try {
    return JSON.parse(fs.readFileSync(RANKS_FILE, 'utf8'));
  } catch {
    return {}; // file missing or invalid -> start empty
  }
}

function saveRanks() {
  fs.writeFileSync(RANKS_FILE, JSON.stringify(ranks, null, 2));
}

// Structure: { [guildId]: { [userId]: kills } }
const ranks = loadRanks();

function getGuildRanks(guildId) {
  if (!ranks[guildId]) ranks[guildId] = {};
  return ranks[guildId];
}

function addKills(guildId, userId, amount) {
  const guildRanks = getGuildRanks(guildId);
  guildRanks[userId] = (guildRanks[userId] || 0) + amount;
  saveRanks();
  return guildRanks[userId];
}

function removeKills(guildId, userId, amount) {
  const guildRanks = getGuildRanks(guildId);
  const current = guildRanks[userId] || 0;
  const updated = Math.max(0, current - amount);

  if (updated === 0) {
    delete guildRanks[userId]; // remove from the board at 0
  } else {
    guildRanks[userId] = updated;
  }
  saveRanks();
  return { removed: current - updated, total: updated };
}

// Returns an embed, or null if nobody is ranked yet
function buildRanksEmbed(guildId) {
  const sorted = Object.entries(getGuildRanks(guildId))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  if (sorted.length === 0) return null;

  const medals = ['🥇', '🥈', '🥉'];
  const lines = sorted.map(([userId, kills], i) => {
    const place = medals[i] || `**${i + 1}.**`;
    return `${place} <@${userId}> — **${kills}** kills`;
  });

  return new EmbedBuilder()
    .setTitle('🏆 Ranking Standing')
    .setDescription(lines.join('\n'))
    .setColor(0xf1c40f)
    .setFooter({ text: 'Top 10 by kills' });
}

// ---------- Scrim storage (saved to scrims.json) ----------
const SCRIMS_FILE = path.join(__dirname, 'scrims.json');

function loadScrims() {
  try {
    return JSON.parse(fs.readFileSync(SCRIMS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveScrims() {
  fs.writeFileSync(SCRIMS_FILE, JSON.stringify(scrimData, null, 2));
}

// Structure: { [guildId]: { nextId, scrims: { [id]: { title, channelId, messageId, startTime, reminderSent, reminderMessageId } } } }
const scrimData = loadScrims();

function getGuildScrims(guildId) {
  if (!scrimData[guildId]) scrimData[guildId] = { nextId: 1, scrims: {} };
  return scrimData[guildId];
}

// ---------- Permissions ----------
function isAdmin(member) {
  return member?.permissions?.has?.(PermissionsBitField.Flags.Administrator) ?? false;
}

const SCRIM_ROLE_IDS = (process.env.SCRIM_ROLE_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function canManageScrims(member) {
  if (isAdmin(member)) return true;
  return member?.roles?.cache?.some((r) => SCRIM_ROLE_IDS.includes(r.id)) ?? false;
}

// ---------- Parsing helpers ----------
// Parses: !akill @user 5  (also works if the amount comes first)
function parseKillArgs(message) {
  const target = message.mentions.users.first();
  const amountStr = message.content
    .split(/\s+/)
    .slice(1)
    .find((arg) => /^\d+$/.test(arg));
  const amount = amountStr ? parseInt(amountStr, 10) : NaN;
  return { target, amount };
}

// Pulls out every top-level [ ... ] group. Nested brackets like [Clip for proof] are kept.
function parseBracketArgs(text) {
  const args = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '[') {
      if (depth > 0) current += ch;
      depth++;
    } else if (ch === ']') {
      if (depth === 0) continue;
      depth--;
      if (depth > 0) {
        current += ch;
      } else {
        args.push(current.trim());
        current = '';
      }
    } else if (depth > 0) {
      current += ch;
    }
  }
  return args;
}

// Splits by a separator, ignoring separators inside nested [ ] brackets.
function splitTopLevel(str, sep) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of str) {
    if (ch === '[') depth++;
    else if (ch === ']' && depth > 0) depth--;

    if (ch === sep && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts.filter(Boolean);
}

function parseList(value) {
  if (!value || value.trim().toLowerCase() === 'none') return [];
  return splitTopLevel(value, ',');
}

// "10 VS 10 | Gladiator, First to Three; 5 VS 5 | Gladiator, Best of Three"
// -> [['10 VS 10 | Gladiator', 'First to Three'], ['5 VS 5 | Gladiator', 'Best of Three']]
function parseFormats(value) {
  return splitTopLevel(value, ';')
    .map((f) => splitTopLevel(f, ','))
    .filter((f) => f.length > 0);
}

// Accepts GMT+8 times: "2026-12-09 9:00 PM", "2026-12-09 21:00", "12/09/2026 9:00 PM" (MM/DD/YYYY)
// Returns a unix timestamp in seconds, or null if invalid.
function parseScrimTime(input) {
  const s = input.trim();
  let y, mo, d, rest;

  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(.+)$/);
  if (m) {
    y = +m[1];
    mo = +m[2];
    d = +m[3];
    rest = m[4];
  } else {
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(.+)$/);
    if (!m) return null;
    mo = +m[1];
    d = +m[2];
    y = +m[3];
    rest = m[4];
  }

  const t = rest.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!t) return null;

  let h = +t[1];
  const min = +t[2];
  const meridiem = t[3]?.toUpperCase();

  if (meridiem) {
    if (h < 1 || h > 12) return null;
    if (meridiem === 'PM' && h !== 12) h += 12;
    if (meridiem === 'AM' && h === 12) h = 0;
  } else if (h > 23) {
    return null;
  }
  if (min > 59 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;

  // The typed time is GMT+8, so subtract 8 hours to get UTC
  const utcMs = Date.UTC(y, mo - 1, d, h - 8, min);

  // Reject impossible dates like Feb 31
  const check = new Date(utcMs + 8 * 3600 * 1000);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;

  return Math.floor(utcMs / 1000);
}

// "Wednesday, December 9, 2026 9:00 PM" in GMT+8
function formatGmt8(ts) {
  const shifted = new Date((ts + 8 * 3600) * 1000);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).formatToParts(shifted);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get('weekday')}, ${get('month')} ${get('day')}, ${get('year')} ${get('hour')}:${get('minute')} ${get('dayPeriod')}`;
}

// ---------- Scrim announcement ----------
const BULLET = '\u05C2╰┈➤ ';
const DIVIDER = '﹌'.repeat(12);

function buildAnnouncement({ id, clanA, clanB, formats, banned, rules, server, ts }) {
  const formatBlocks = formats.map((f) => f.map((line) => BULLET + line).join('\n')).join('\n\n');

  const sections = [
    `⋮ ⌗ ┆ ${clanA.toUpperCase()} VS ${clanB.toUpperCase()}\nFriendly Scrimmage\n— Format ⋮\n${formatBlocks}`,
    DIVIDER
  ];

  if (banned.length) {
    sections.push(`— Banned Fighting Styles ⋮\n${banned.map((b) => `➜ ${b}`).join('\n')}`, DIVIDER);
  }
  if (rules.length) {
    sections.push(`— Rules ⋮\n${rules.map((r) => `➜ ${r}`).join('\n')}`);
  }

  const serverText = /private server/i.test(server) ? server : `${server} Private Server`;
  sections.push(`— ${serverText}`);
  sections.push(`— Time: ${formatGmt8(ts)} (GMT+8)\n— Countdown: <t:${ts}:R>`);
  sections.push(DIVIDER);
  sections.push(`@everyone\n-# Scrim ID: ${id}`);

  return sections.join('\n\n');
}

const SETSCRIM_USAGE = [
  '**Usage:**',
  '`!setscrim [clan] [clan] [formats] [banned styles] [rules] [private server] [time]`',
  '(or just use `/setscrim` and fill in the boxes)',
  '',
  '**Example:**',
  '```',
  '!setscrim [SYR] [KUROKAZEN] [10 VS 10 | Gladiator, First to Three; 5 VS 5 | Gladiator, Best of Three] [All Mythics, Aikido, Muay Thai - Limited to 2] [No S-key [Clip for proof], Avoid Trash Talk] [KUROKAZEN] [2026-12-09 9:00 PM]',
  '```',
  '• Separate multiple formats with `;` — anything after a `,` becomes a description line.',
  '• Separate banned styles and rules with `,` (use `[none]` to skip one).',
  '• Time is **GMT+8**: `YYYY-MM-DD h:mm AM/PM` or 24-hour like `2026-12-09 21:00`.'
].join('\n');

// Shared by !setscrim and /setscrim. Returns { error } or { id, reminderTooLate }
async function createScrim(channel, { clanA, clanB, formatRaw, bannedRaw, rulesRaw, server, timeRaw }) {
  if (!channel) return { error: '❌ I cannot access this channel.' };

  const formats = parseFormats(formatRaw || '');
  if (!clanA || !clanB || !server) {
    return { error: '❌ Both clans and the private server are required.' };
  }
  if (formats.length === 0) {
    return { error: '❌ Add at least one format, e.g. `10 VS 10 | Gladiator, First to Three`.' };
  }

  const ts = parseScrimTime(timeRaw || '');
  if (ts === null) {
    return { error: '❌ Invalid time. Use GMT+8 like `2026-12-09 9:00 PM` or `2026-12-09 21:00`.' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (ts <= now) return { error: '❌ That time has already passed.' };

  const guildScrims = getGuildScrims(channel.guildId);
  const id = guildScrims.nextId;

  const content = buildAnnouncement({
    id,
    clanA,
    clanB,
    formats,
    banned: parseList(bannedRaw),
    rules: parseList(rulesRaw),
    server,
    ts
  });

  if (content.length > 2000) {
    return {
      error: `❌ The announcement is ${content.length} characters, but Discord's limit is 2000. Shorten the rules or banned styles.`
    };
  }

  let sent;
  try {
    sent = await channel.send({ content, allowedMentions: { parse: ['everyone'] } });
  } catch (err) {
    console.error('❌ Failed to post scrim announcement:', err);
    return { error: '❌ I could not post the announcement. Check my permissions in this channel.' };
  }

  guildScrims.nextId++;
  const reminderTooLate = ts - 3600 <= now; // less than 1 hour away -> no reminder
  guildScrims.scrims[id] = {
    title: `${clanA.toUpperCase()} VS ${clanB.toUpperCase()}`,
    channelId: channel.id,
    messageId: sent.id,
    startTime: ts,
    reminderSent: reminderTooLate,
    reminderMessageId: null
  };
  saveScrims();

  return { id, reminderTooLate };
}

// Shared by !cancelscrim and /cancelscrim. Returns the removed scrim, or null if not found
async function removeScrim(guildId, id) {
  const guildScrims = getGuildScrims(guildId);
  const scrim = id ? guildScrims.scrims[id] : null;
  if (!scrim) return null;

  // Delete the announcement (and the reminder, if it was already sent)
  for (const msgId of [scrim.messageId, scrim.reminderMessageId].filter(Boolean)) {
    try {
      const channel = await client.channels.fetch(scrim.channelId);
      const msg = await channel.messages.fetch(msgId);
      await msg.delete();
    } catch {
      // already deleted or no longer accessible
    }
  }

  delete guildScrims.scrims[id];
  saveScrims();
  return scrim;
}

// ---------- Reminder (pings the "hato" role 1 hour before) ----------
async function getHatoRole(guild) {
  const roles = await guild.roles.fetch();
  if (process.env.HATO_ROLE_ID) return roles.get(process.env.HATO_ROLE_ID) ?? null;
  return roles.find((r) => r.name.toLowerCase().includes('hato')) ?? null;
}

async function checkScrimReminders() {
  const now = Math.floor(Date.now() / 1000);
  let changed = false;

  for (const [guildId, data] of Object.entries(scrimData)) {
    for (const [id, scrim] of Object.entries(data.scrims)) {
      // Clean up scrims that ended more than a day ago
      if (now > scrim.startTime + 86400) {
        delete data.scrims[id];
        changed = true;
        continue;
      }

      if (scrim.reminderSent) continue;
      if (now < scrim.startTime - 3600) continue; // not 1 hour before yet

      scrim.reminderSent = true; // mark first so it can never send twice
      changed = true;
      if (now >= scrim.startTime) continue; // scrim already started (bot was offline)

      try {
        const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId));
        const channel = await client.channels.fetch(scrim.channelId);
        const role = await getHatoRole(guild);
        if (!role) {
          console.warn(`⚠️ Hato role not found in guild ${guildId}; reminder for scrim #${id} skipped.`);
          continue;
        }

        const link = `https://discord.com/channels/${guildId}/${scrim.channelId}/${scrim.messageId}`;
        const sent = await channel.send({
          content: `${role} ⏰ **${scrim.title}** starts <t:${scrim.startTime}:R>!\n${link}`,
          allowedMentions: { roles: [role.id] }
        });
        scrim.reminderMessageId = sent.id;
      } catch (err) {
        console.error(`❌ Failed to send reminder for scrim #${id}:`, err);
      }
    }
  }

  if (changed) saveScrims();
}

// ---------- Help ----------
function buildHelpEmbed() {
  return new EmbedBuilder()
    .setTitle('📖 Syr Commands')
    .setDescription('Every command works as a slash command (`/`) or with the `!` prefix.')
    .setColor(0x3498db)
    .addFields(
      {
        name: 'General',
        value: [
          '`/ping` — Check if the bot is online.',
          '`/hello` — The bot greets you.',
          '`/info` — Shows info about the bot.',
          '`/help` — Shows this list of commands.'
        ].join('\n')
      },
      {
        name: 'Ranking',
        value: '`/ranks` — Shows the top 10 members by kills, highest first.'
      },
      {
        name: 'Admin only',
        value: [
          '`/akill user amount` — Adds kills to a member.',
          '`/rkill user amount` — Removes kills from a member.',
          '`/setscrim` — Posts a scrim announcement (GMT+8, live countdown, scrim ID) and pings the hato role 1 hour before. Prefix version: `!setscrim [clan] [clan] [formats] [banned styles] [rules] [private server] [time]`',
          '`/cancelscrim` — Removes a scrim announcement by its scrim ID.'
        ].join('\n')
      }
    );
}

// ---------- Slash command definitions ----------
const slashCommands = [
  new SlashCommandBuilder().setName('ping').setDescription('Check if the bot is online'),
  new SlashCommandBuilder().setName('hello').setDescription('The bot greets you'),
  new SlashCommandBuilder().setName('info').setDescription('Shows info about the bot'),
  new SlashCommandBuilder().setName('help').setDescription('Shows all commands and how they work'),
  new SlashCommandBuilder().setName('ranks').setDescription('Shows the top 10 members by kills'),
  new SlashCommandBuilder()
    .setName('akill')
    .setDescription('Add kills to a member on the ranking (admin only)')
    .addUserOption((o) => o.setName('user').setDescription('Member to add kills to').setRequired(true))
    .addIntegerOption((o) =>
      o.setName('amount').setDescription('How many kills to add').setMinValue(1).setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
  new SlashCommandBuilder()
    .setName('rkill')
    .setDescription('Remove kills from a member on the ranking (admin only)')
    .addUserOption((o) => o.setName('user').setDescription('Member to remove kills from').setRequired(true))
    .addIntegerOption((o) =>
      o.setName('amount').setDescription('How many kills to remove').setMinValue(1).setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
  new SlashCommandBuilder()
    .setName('setscrim')
    .setDescription('Post a scrim announcement')
    .addStringOption((o) => o.setName('clan1').setDescription('First clan name').setRequired(true))
    .addStringOption((o) => o.setName('clan2').setDescription('Second clan name').setRequired(true))
    .addStringOption((o) =>
      o
        .setName('format')
        .setDescription('Formats split by ; — description after a comma, e.g. 10 VS 10 | Gladiator, First to Three')
        .setRequired(true)
    )
    .addStringOption((o) =>
      o.setName('private_server').setDescription('Whose private server, e.g. KUROKAZEN').setRequired(true)
    )
    .addStringOption((o) =>
      o.setName('time').setDescription('GMT+8, e.g. 2026-12-09 9:00 PM or 2026-12-09 21:00').setRequired(true)
    )
    .addStringOption((o) =>
      o.setName('banned_styles').setDescription('Banned fighting styles separated by commas')
    )
    .addStringOption((o) => o.setName('rules').setDescription('Rules separated by commas')),
  new SlashCommandBuilder()
    .setName('cancelscrim')
    .setDescription('Remove a scrim announcement')
    .addIntegerOption((o) =>
      o
        .setName('scrimid')
        .setDescription('The scrim ID (pick from the list)')
        .setMinValue(1)
        .setRequired(true)
        .setAutocomplete(true)
    )
].map((c) => c.toJSON());

async function registerSlashCommands() {
  try {
    if (process.env.GUILD_ID) {
      await client.application.commands.set(slashCommands, process.env.GUILD_ID);
      console.log('✅ Slash commands registered for your server.');
    } else {
      await client.application.commands.set(slashCommands);
      console.log('✅ Slash commands registered globally (can take a while to appear).');
    }
  } catch (err) {
    console.error('❌ Failed to register slash commands:', err);
  }
}

const hidden = (content) => ({ content, flags: MessageFlags.Ephemeral });

client.once(Events.ClientReady, (readyClient) => {
  console.log(`✅ Bot is online! Logged in as ${readyClient.user.tag}`);
  registerSlashCommands();
  checkScrimReminders();
  setInterval(checkScrimReminders, 30 * 1000);
});

// ---------- Slash commands ----------
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    // Autocomplete: list active scrims for /cancelscrim
    if (interaction.isAutocomplete()) {
      if (interaction.commandName !== 'cancelscrim' || !interaction.guildId) {
        return interaction.respond([]);
      }
      const focused = String(interaction.options.getFocused()).toLowerCase();
      const choices = Object.entries(getGuildScrims(interaction.guildId).scrims)
        .map(([id, s]) => ({
          name: `#${id} — ${s.title} (${formatGmt8(s.startTime)})`.slice(0, 100),
          value: Number(id)
        }))
        .filter((c) => c.name.toLowerCase().includes(focused))
        .slice(0, 25);
      return interaction.respond(choices);
    }

    if (!interaction.isChatInputCommand()) return;

    if (!interaction.inGuild()) {
      return interaction.reply(hidden('❌ Please use this command in a server.'));
    }

    switch (interaction.commandName) {
      case 'ping':
        return interaction.reply('Pong! 🏓');

      case 'hello':
        return interaction.reply(`Hello ${interaction.user.username}! 👋`);

      case 'info':
        return interaction.reply('I am Syr, a Discord bot made by Adrian!');

      case 'help':
        return interaction.reply({ embeds: [buildHelpEmbed()] });

      case 'ranks': {
        const embed = buildRanksEmbed(interaction.guildId);
        if (!embed) return interaction.reply('No one is on the ranking yet.');
        return interaction.reply({ embeds: [embed] });
      }

      case 'akill':
      case 'rkill': {
        if (!isAdmin(interaction.member)) {
          return interaction.reply(hidden('❌ Only admins can use this command.'));
        }
        const target = interaction.options.getUser('user', true);
        const amount = interaction.options.getInteger('amount', true);
        if (target.bot) return interaction.reply(hidden('❌ Bots cannot be on the ranking.'));

        if (interaction.commandName === 'akill') {
          const total = addKills(interaction.guildId, target.id, amount);
          return interaction.reply(`✅ Added **${amount}** kills to ${target}. Total: **${total}**`);
        }
        const { removed, total } = removeKills(interaction.guildId, target.id, amount);
        return interaction.reply(`✅ Removed **${removed}** kills from ${target}. Total: **${total}**`);
      }

      case 'setscrim': {
        if (!canManageScrims(interaction.member)) {
          return interaction.reply(hidden('❌ You are not allowed to use this command.'));
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const opt = interaction.options;
        const result = await createScrim(interaction.channel, {
          clanA: opt.getString('clan1', true).trim(),
          clanB: opt.getString('clan2', true).trim(),
          formatRaw: opt.getString('format', true),
          bannedRaw: opt.getString('banned_styles') ?? '',
          rulesRaw: opt.getString('rules') ?? '',
          server: opt.getString('private_server', true).trim(),
          timeRaw: opt.getString('time', true)
        });

        if (result.error) return interaction.editReply(result.error);
        return interaction.editReply(
          `✅ Scrim posted. **Scrim ID: ${result.id}** — use \`/cancelscrim\` to remove it.` +
            (result.reminderTooLate
              ? '\n⚠️ The scrim is less than 1 hour away, so no reminder will be sent.'
              : '')
        );
      }

      case 'cancelscrim': {
        if (!canManageScrims(interaction.member)) {
          return interaction.reply(hidden('❌ You are not allowed to use this command.'));
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const id = interaction.options.getInteger('scrimid', true);
        const scrim = await removeScrim(interaction.guildId, String(id));
        if (!scrim) return interaction.editReply('❌ Scrim not found.');
        return interaction.editReply(`✅ Scrim **#${id}** (${scrim.title}) cancelled and its announcement removed.`);
      }
    }
  } catch (err) {
    console.error('❌ Interaction error:', err);
    const msg = hidden('❌ Something went wrong running that command.');
    if (interaction.isRepliable()) {
      if (interaction.deferred || interaction.replied) {
        interaction.editReply(msg.content).catch(() => {});
      } else {
        interaction.reply(msg).catch(() => {});
      }
    }
  }
});

// ---------- Prefix (!) commands ----------
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return; // commands only work in servers

  const command = message.content.trim().split(/\s+/)[0].toLowerCase();

  // !ping command
  if (message.content === '!ping') {
    message.reply('Pong! 🏓');
  }

  // !hello command
  if (message.content === '!hello') {
    message.reply(`Hello ${message.author.username}! 👋`);
  }

  // !info command
  if (message.content === '!info') {
    message.reply('I am Syr, a Discord bot made by Adrian!');
  }

  // !help command
  if (command === '!help') {
    return message.reply({ embeds: [buildHelpEmbed()] });
  }

  // !ranks command (everyone)
  if (command === '!ranks') {
    const embed = buildRanksEmbed(message.guild.id);
    if (!embed) return message.reply('No one is on the ranking yet.');
    return message.reply({ embeds: [embed] });
  }

  // !akill @user [amount] (admin only)
  if (command === '!akill') {
    if (!isAdmin(message.member)) {
      return message.reply('❌ Only admins can use this command.');
    }

    const { target, amount } = parseKillArgs(message);
    if (!target || target.bot || isNaN(amount) || amount <= 0) {
      return message.reply('Usage: `!akill @user [amount]`');
    }

    const total = addKills(message.guild.id, target.id, amount);
    return message.reply(`✅ Added **${amount}** kills to ${target}. Total: **${total}**`);
  }

  // !rkill @user [amount] (admin only)
  if (command === '!rkill') {
    if (!isAdmin(message.member)) {
      return message.reply('❌ Only admins can use this command.');
    }

    const { target, amount } = parseKillArgs(message);
    if (!target || target.bot || isNaN(amount) || amount <= 0) {
      return message.reply('Usage: `!rkill @user [amount]`');
    }

    const { removed, total } = removeKills(message.guild.id, target.id, amount);
    return message.reply(`✅ Removed **${removed}** kills from ${target}. Total: **${total}**`);
  }

  // !setscrim [clan] [clan] [formats] [banned] [rules] [private server] [time]
  if (command === '!setscrim') {
    if (!canManageScrims(message.member)) {
      return message.reply('❌ You are not allowed to use this command.');
    }

    const args = parseBracketArgs(message.content);
    if (args.length < 7) {
      return message.reply(SETSCRIM_USAGE);
    }

    const [clanA, clanB, formatRaw, bannedRaw, rulesRaw, server, timeRaw] = args;
    const result = await createScrim(message.channel, {
      clanA,
      clanB,
      formatRaw,
      bannedRaw,
      rulesRaw,
      server,
      timeRaw
    });

    if (result.error) return message.reply(result.error);

    // Keep the channel clean: remove the raw command (needs Manage Messages)
    message.delete().catch(() => {});

    return message.channel.send(
      `✅ Scrim posted. **Scrim ID: ${result.id}** — use \`!cancelscrim ${result.id}\` to remove it.` +
        (result.reminderTooLate ? '\n⚠️ The scrim is less than 1 hour away, so no reminder will be sent.' : '')
    );
  }

  // !cancelscrim [scrimid]
  if (command === '!cancelscrim') {
    if (!canManageScrims(message.member)) {
      return message.reply('❌ You are not allowed to use this command.');
    }

    const arg = message.content.trim().split(/\s+/)[1] ?? '';
    const id = arg.replace(/\D/g, ''); // accepts "3", "#3" or "[3]"
    const scrim = await removeScrim(message.guild.id, id);

    if (!scrim) {
      return message.reply('❌ Scrim not found. Usage: `!cancelscrim [scrimid]`');
    }
    return message.reply(`✅ Scrim **#${id}** (${scrim.title}) cancelled and its announcement removed.`);
  }
});

client.login(process.env.DISCORD_TOKEN);
