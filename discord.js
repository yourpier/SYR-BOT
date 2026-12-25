require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  Client,
  Events,
  GatewayIntentBits,
  PermissionsBitField,
  EmbedBuilder,
  SlashCommandBuilder,
  MessageFlags,
  AttachmentBuilder,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  AuditLogEvent,
  Partials,
  ThreadAutoArchiveDuration,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  StringSelectMenuBuilder,
  ChannelSelectMenuBuilder
} = require('discord.js');
const { createCanvas, loadImage } = require('@napi-rs/canvas'); // npm install @napi-rs/canvas

// Optional .env settings:
//   DISCORD_TOKEN   = your bot token
//   GUILD_ID        = your server ID (slash commands appear instantly; if empty they are registered globally)
//   HATO_ROLE_ID    = ID of the role pinged 1 hour before a scrim (otherwise a role named "hato" is used)
//   SCRIM_ROLE_IDS  = comma-separated role IDs allowed to use setscrim / cancelscrim (admins always can)
//
// The !ranks @user card uses the image named rank-background.png (or .jpg / .gif) placed next to this file.
// Without it, a built-in gradient background is used.
//
// The honeypot (!sethp) needs these bot permissions: View Channels, Read Message History,
// Manage Messages and Kick Members. The bot's role must also be ABOVE the members it should kick.
//
// /set confess log and /set mod log create a PRIVATE thread, so the bot needs these permissions in that
// channel: View Channel, Create Private Threads, Send Messages in Threads and Manage Threads.
// Custom voice channels (/setvc) need the bot permissions Manage Channels and Move Members.
// The mod log also records bans, kicks, timeouts and deleted messages done in Discord. For that the bot
// needs the View Audit Log permission. Restart the bot after updating so the new intent is used.

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates, // lets custom voice channels see who joins and leaves a voice channel
    GatewayIntentBits.GuildModeration, // lets the mod log see bans, kicks and timeouts (not a privileged intent)
    // Anti-nuke needs to SEE members joining (raid protection). This is a privileged intent: turn on "Server Members Intent" in
    // the Discord Developer Portal -> Bot. If the bot refuses to start ("disallowed intents"), add DISABLE_MEMBERS_INTENT=true to your .env.
    ...(process.env.DISABLE_MEMBERS_INTENT === 'true' ? [] : [GatewayIntentBits.GuildMembers])
  ],
  // Lets message delete/edit events fire even for messages sent before the bot started
  partials: [Partials.Message, Partials.Channel]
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

// Members with the same kills share the same place, and the next place follows directly
// (two members tied at #1 -> the next member is #2).
// Takes a list of [userId, kills] sorted highest first and returns [userId, kills, place] for each.
function withPlaces(sorted) {
  let place = 0;
  return sorted.map(([userId, kills], i) => {
    if (i === 0 || kills !== sorted[i - 1][1]) place += 1;
    return [userId, kills, place];
  });
}

// ---------- Ranking categories (by role) ----------
// The ranking is split into two boards. A member is on the Hato board if they have the Hato role and on the
// Ogarasu board if they have the Ogarasu role (a member with both roles is on both). Members with neither role,
// or who left the server, are not shown. Each board has its own places (1, 1, 2 ...).
const RANK_CATEGORIES = [
  { key: 'hato', label: 'Hato', emoji: '🕊️', roleId: '1575457950972117074' },
  { key: 'ogarasu', label: 'Ogarasu', emoji: '🐦‍⬛', roleId: '1575458366682038302' }
];

// The bot does not have the Server Members intent, so roles are fetched one member at a time.
// Results are kept for a minute so the ranking does not call Discord for every member each time.
const ROLE_CACHE_MS = 60 * 1000;
const roleCache = new Map(); // "guildId:userId" -> { roleIds: Set | null, at }

async function getRoleIds(guild, userId) {
  const key = `${guild.id}:${userId}`;
  const hit = roleCache.get(key);
  if (hit && Date.now() - hit.at < ROLE_CACHE_MS) return hit.roleIds;

  const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
  const roleIds = member ? new Set(member.roles.cache.keys()) : null; // null = no longer in the server
  roleCache.set(key, { roleIds, at: Date.now() });
  return roleIds;
}

// Returns { hato: [[userId, kills, place], ...], ogarasu: [...] }, each sorted highest first
async function getCategorizedRanks(guild) {
  const entries = Object.entries(getGuildRanks(guild.id));
  const boards = Object.fromEntries(RANK_CATEGORIES.map((c) => [c.key, []]));

  for (let i = 0; i < entries.length; i += 10) {
    await Promise.all(
      entries.slice(i, i + 10).map(async ([userId, kills]) => {
        const roleIds = await getRoleIds(guild, userId);
        if (!roleIds) return;
        for (const c of RANK_CATEGORIES) if (roleIds.has(c.roleId)) boards[c.key].push([userId, kills]);
      })
    );
  }

  for (const c of RANK_CATEGORIES) {
    boards[c.key] = withPlaces(boards[c.key].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  }
  return boards;
}

// Returns the embed for one board ('hato' or 'ogarasu'), or null if nobody is ranked on either board
async function buildRanksEmbed(guild, key = 'hato') {
  const boards = await getCategorizedRanks(guild);
  if (RANK_CATEGORIES.every((c) => boards[c.key].length === 0)) return null;

  const c = RANK_CATEGORIES.find((x) => x.key === key) ?? RANK_CATEGORIES[0];
  const board = boards[c.key];

  // Top 10 members, plus anyone tied with the 10th so nobody tied is cut off
  const cutoff = board.length ? board[Math.min(9, board.length - 1)][1] : 0;
  const shown = board.filter(([, kills], i) => i < 10 || kills === cutoff).slice(0, 25);

  const medals = { 1: '🥇', 2: '🥈', 3: '🥉' };
  const lines = shown.map(([userId, kills, place]) => `${medals[place] || `**${place}.**`} <@${userId}> — **${kills}** kills`);

  return new EmbedBuilder()
    .setTitle(`🏆 Ranking Standing — ${c.emoji} ${c.label}`)
    .setDescription(lines.join('\n') || '*No one ranked in this role yet*')
    .setColor(0xf1c40f)
    .setFooter({ text: `Top 10 by kills · ${c.label} members only` });
}

// Hato / Ogarasu buttons under the ranking. The selected one is highlighted.
function buildRankButtons(activeKey = 'hato') {
  return new ActionRowBuilder().addComponents(
    RANK_CATEGORIES.map((c) =>
      new ButtonBuilder()
        .setCustomId(`rk:${c.key}`)
        .setLabel(c.label)
        .setEmoji(c.emoji)
        .setStyle(c.key === activeKey ? ButtonStyle.Primary : ButtonStyle.Secondary)
    )
  );
}

// ---------- Rank card (image for !ranks @user) ----------
// Put your background image next to this file with one of these names.
// (A .gif is used as a still image — only its first frame is drawn.)
const RANK_BG_FILES = [
  'rank-background.png',
  'rank-background.jpg',
  'rank-background.jpeg',
  'rank-background.gif'
].map((f) => path.join(__dirname, f));

// Which part of the background stays visible when it has to be cropped to fit the card.
// 0 = top of the image, 1 = bottom. 0.4 keeps the sword and the flowers in view.
const RANK_BG_FOCUS_Y = 0.4;

// Returns { rank, kills, total }. rank is null when the user has no kills yet.
async function getUserRank(guild, userId) {
  const boards = await getCategorizedRanks(guild);
  for (const c of RANK_CATEGORIES) {
    const entry = boards[c.key].find(([id]) => id === userId);
    if (entry) return { rank: entry[2], kills: entry[1], total: boards[c.key].length, category: c }; // tied members share the rank
  }
  return { rank: null, kills: getGuildRanks(guild.id)[userId] || 0, total: 0, category: null };
}

async function loadAvatar(user) {
  try {
    const url = user.displayAvatarURL({ extension: 'png', size: 256, forceStatic: true });
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await loadImage(Buffer.from(await res.arrayBuffer()));
  } catch (err) {
    console.error('❌ Could not load avatar:', err);
    return null;
  }
}

// Returns true if the custom background image was used, false if the default gradient was drawn
async function drawRankBackground(ctx, W, H) {
  const file = RANK_BG_FILES.find((f) => fs.existsSync(f));
  if (file) {
    try {
      const img = await loadImage(file);
      const scale = Math.max(W / img.width, H / img.height); // "cover" the whole card
      const w = img.width * scale;
      const h = img.height * scale;
      const x = (W - w) / 2;
      const y = (H - h) * RANK_BG_FOCUS_Y; // crop around the focus point instead of the exact centre
      ctx.drawImage(img, x, y, w, h);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.10)'; // very light, the image is already dark
      ctx.fillRect(0, 0, W, H);
      return true;
    } catch (err) {
      console.error('❌ Could not load custom rank background, using the default one:', err);
    }
  }

  // Default background: gradient + soft glows
  const grad = ctx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, '#141e30');
  grad.addColorStop(0.55, '#243b55');
  grad.addColorStop(1, '#3a1c71');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  const glows = [
    [120, 40, 170, 'rgba(241, 196, 15, 0.18)'],
    [690, 260, 210, 'rgba(155, 89, 182, 0.25)'],
    [430, 150, 120, 'rgba(52, 152, 219, 0.12)']
  ];
  for (const [x, y, r, color] of glows) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
  return false;
}

function fitText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
  return `${t}…`;
}

// Builds the card image: background + profile picture + name + rank number + kills
async function buildRankCard(guild, user, displayName) {
  const { rank, kills, total, category } = await getUserRank(guild, user.id);

  const W = 800;
  const H = 280;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const customBg = await drawRankBackground(ctx, W, H);

  // Dark panel so the text is readable on any background
  // (lighter when the custom image is used, so the artwork stays visible)
  ctx.fillStyle = customBg ? 'rgba(0, 0, 0, 0.30)' : 'rgba(0, 0, 0, 0.50)';
  ctx.beginPath();
  ctx.roundRect(24, 24, W - 48, H - 48, 24);
  ctx.fill();

  const accent = rank === 1 ? '#f1c40f' : rank === 2 ? '#c0c8d0' : rank === 3 ? '#cd7f32' : '#ffffff';

  // Profile picture (circle with a coloured ring)
  const size = 170;
  const ax = 60;
  const ay = (H - size) / 2;
  const cx = ax + size / 2;
  const cy = ay + size / 2;

  const avatar = await loadAvatar(user);
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, size / 2, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  if (avatar) {
    ctx.drawImage(avatar, ax, ay, size, size);
  } else {
    ctx.fillStyle = '#5865f2';
    ctx.fillRect(ax, ay, size, size);
  }
  ctx.restore();

  ctx.beginPath();
  ctx.arc(cx, cy, size / 2 + 3, 0, Math.PI * 2);
  ctx.lineWidth = 6;
  ctx.strokeStyle = accent;
  ctx.stroke();

  // Name
  const textX = 275;
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 38px sans-serif';
  ctx.fillText(fitText(ctx, displayName, W - textX - 50), textX, 98);

  // Divider
  ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.fillRect(textX, 116, W - textX - 50, 2);

  // Rank + kills
  const colRank = textX;
  const colKills = textX + 215;

  ctx.fillStyle = '#b0b8c4';
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText('RANK', colRank, 152);
  ctx.fillText('KILLS', colKills, 152);

  ctx.font = 'bold 62px sans-serif';
  ctx.fillStyle = accent;
  ctx.fillText(rank ? `#${rank}` : 'N/A', colRank, 218);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(String(kills), colKills, 218);

  ctx.fillStyle = '#8f98a5';
  ctx.font = '18px sans-serif';
  ctx.fillText(
    rank ? `out of ${total} ranked ${category.label} members` : kills > 0 ? 'No Hato or Ogarasu role' : 'Not ranked yet',
    colRank,
    244
  );

  return new AttachmentBuilder(canvas.toBuffer('image/png'), { name: 'rank.png' });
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
// Bot-wide admins: treated as admins in every server, whatever their Discord permissions are.
const GLOBAL_ADMIN_IDS = ['1012994189887275098'];

function isAdmin(member) {
  const userId = member?.user?.id ?? member?.id;
  if (userId && GLOBAL_ADMIN_IDS.includes(userId)) return true;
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

// ---------- Honeypot (saved to honeypot.json) ----------
// Anyone who sends a message in the honeypot channel is DMed, kicked, and has their last 10 minutes
// of messages deleted from the whole server. Admins are never affected.
const HONEYPOT_FILE = path.join(__dirname, 'honeypot.json');
const HONEYPOT_WINDOW_MS = 10 * 60 * 1000; // delete messages sent in the last 10 minutes
const HONEYPOT_DM = 'You got kicked by a honey pot, appeal on staff if you recover your account.';
const HONEYPOT_WARNING =
  '🍯 **Honeypot channel — do NOT type here.**\n' +
  'Anyone who sends a message in this channel is kicked automatically and their recent messages are deleted.';

function loadHoneypots() {
  try {
    return JSON.parse(fs.readFileSync(HONEYPOT_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveHoneypots() {
  fs.writeFileSync(HONEYPOT_FILE, JSON.stringify(honeypots, null, 2));
}

// Structure: { [guildId]: channelId }
const honeypots = loadHoneypots();

// Shared by !sethp and /sethp. Returns the reply text.
async function setupHoneypot(guild, channel) {
  if (!channel || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) {
    return '❌ The honeypot must be a normal text channel.';
  }

  const me = guild.members.me ?? (await guild.members.fetchMe());
  const missing = [];
  if (!me.permissions.has(PermissionsBitField.Flags.KickMembers)) missing.push('Kick Members');
  if (!me.permissions.has(PermissionsBitField.Flags.ManageMessages)) missing.push('Manage Messages');
  if (missing.length) {
    return `❌ I am missing these permissions: **${missing.join(', ')}**. Give them to my role and try again.`;
  }

  honeypots[guild.id] = channel.id;
  saveHoneypots();

  // Post a warning so real members do not fall in by accident
  channel.send(HONEYPOT_WARNING).catch(() => {});

  return `✅ Honeypot set to ${channel}. Anyone who chats there will be kicked, DMed, and have their last 10 minutes of messages deleted.`;
}

function disableHoneypot(guildId) {
  if (!honeypots[guildId]) return '❌ There is no honeypot set up in this server.';
  delete honeypots[guildId];
  saveHoneypots();
  return '✅ Honeypot disabled.';
}

// Deletes everything `userId` sent in the last `windowMs` across every channel/thread the bot can manage
async function deleteRecentMessages(guild, userId, windowMs) {
  const cutoff = Date.now() - windowMs;
  const me = guild.members.me ?? (await guild.members.fetchMe());

  const channels = [...(await guild.channels.fetch()).values()];
  try {
    const active = await guild.channels.fetchActiveThreads();
    channels.push(...active.threads.values());
  } catch {
    // threads are optional
  }

  const needed = [
    PermissionsBitField.Flags.ViewChannel,
    PermissionsBitField.Flags.ReadMessageHistory,
    PermissionsBitField.Flags.ManageMessages
  ];

  let deleted = 0;
  for (const channel of channels) {
    if (!channel?.isTextBased?.()) continue;
    if (!channel.permissionsFor(me)?.has(needed)) continue;

    try {
      const mine = [];
      let before;
      for (let page = 0; page < 5; page++) {
        // newest first
        const batch = await channel.messages.fetch({ limit: 100, ...(before && { before }) });
        if (batch.size === 0) break;
        for (const m of batch.values()) {
          if (m.author.id === userId && m.createdTimestamp >= cutoff) mine.push(m);
        }
        const oldest = batch.last();
        if (batch.size < 100 || oldest.createdTimestamp < cutoff) break; // reached the start or the 10-minute limit
        before = oldest.id;
      }

      if (mine.length === 1) {
        await mine[0].delete();
        deleted += 1;
      } else if (mine.length > 1) {
        const result = await channel.bulkDelete(mine, true);
        deleted += result.size;
      }
    } catch (err) {
      console.error(`❌ Honeypot cleanup failed in #${channel.name}:`, err.message);
    }
  }
  return deleted;
}

// Returns true if the message was in the honeypot channel (so other commands should be skipped)
async function handleHoneypot(message) {
  const guild = message.guild;
  if (!honeypots[guild.id] || message.channelId !== honeypots[guild.id]) return false;

  try {
    const member = message.member ?? (await guild.members.fetch(message.author.id).catch(() => null));

    // Never touch admins (so they can manage the bot from the channel)
    if (member && isAdmin(member)) return false;

    await message.delete().catch(() => {});

    if (!member) return true; // already left the server

    if (!member.kickable) {
      console.warn(`⚠️ Honeypot: cannot kick ${message.author.tag}. Move my role above theirs.`);
      return true;
    }

    // DM first: after the kick the bot may no longer share a server with them
    await message.author.send(HONEYPOT_DM).catch(() => {});
    await member.kick('Honeypot: sent a message in the honeypot channel');

    const deleted = await deleteRecentMessages(guild, message.author.id, HONEYPOT_WINDOW_MS);
    console.log(`🍯 Honeypot kicked ${message.author.tag} in ${guild.name} and deleted ${deleted} recent message(s).`);
    logMod(
      guild,
      'Honeypot (automatic)',
      'Honeypot kick',
      `Kicked ${userLabel(message.author)} for chatting in <#${message.channelId}>.\nDeleted ${deleted} recent message(s).`
    );
  } catch (err) {
    console.error('❌ Honeypot error:', err);
  }
  return true;
}

// ---------- Log threads: confess log + mod log (saved to logs.json) ----------
// /set confess log -> a PRIVATE thread that records who sent each confession.
// /set mod log     -> a PRIVATE thread that records moderator actions.
// A private thread can only be seen by the people added to it and by members with Manage Threads
// (admins have that). It is created with invitable:false, so people inside it cannot add others.
// Log messages never @mention a user: a mention inside a private thread could add that person to it.
const LOGS_FILE = path.join(__dirname, 'logs.json');

function loadLogConfig() {
  try {
    return JSON.parse(fs.readFileSync(LOGS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveLogConfig() {
  fs.writeFileSync(LOGS_FILE, JSON.stringify(logConfig, null, 2));
}

// Structure: { [guildId]: { confess: { channelId, threadId }, mod: { channelId, threadId } } }
const logConfig = loadLogConfig();

// ---------- Confession on/off switch + allowed channel (saved to settings.json) ----------
// Confessions only work in ONE channel chosen by an admin: /set confess toggle enabled:True channel:#channel
// (or `set confess on #channel). Until an admin does that, confessions are off. Other channels do not work.
const SETTINGS_FILE = path.join(__dirname, 'settings.json');

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

// Structure: { [guildId]: { confessEnabled: boolean, confessChannelId: string } }
const settings = loadSettings();

function saveSettings() {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

// Returns null if confessions are allowed in this channel, otherwise the text to reply with
function confessBlockReason(guildId, channelId) {
  const s = settings[guildId];
  if (!s?.confessEnabled || !s.confessChannelId) return '❌ Confessions are turned off in this server.';
  if (channelId !== s.confessChannelId) return `❌ Confessions only work in <#${s.confessChannelId}>.`;
  return null;
}

// Turns confessions on (in one channel) or off. Returns the reply text.
async function setConfessEnabled(guild, enabled, channelLike, actor) {
  const current = settings[guild.id];

  if (!enabled) {
    if (!current?.confessEnabled) return 'ℹ️ Confessions are already **off**.';
    settings[guild.id] = { ...current, confessEnabled: false };
    delete settings[guild.id].confessChannelId;
    saveSettings();
    logMod(guild, actor, 'Confessions disabled', 'The confess command was turned off.');
    return '✅ Confessions are now **off**. `/confess` and `` `confess `` will not work anywhere until an admin turns them on again.';
  }

  if (!channelLike) {
    return '❌ Choose the channel confessions should work in: `/set confess toggle enabled:True channel:#channel` or `` `set confess on #channel ``.';
  }
  const channel = await guild.channels.fetch(channelLike.id).catch(() => null);
  if (!channel || channel.type !== ChannelType.GuildText) {
    return '❌ Pick a normal text channel for confessions.';
  }

  const same = current?.confessEnabled && current.confessChannelId === channel.id;
  settings[guild.id] = { ...(current ?? {}), confessEnabled: true, confessChannelId: channel.id };
  saveSettings();
  if (!same) logMod(guild, actor, 'Confessions enabled', `Confessions now only work in <#${channel.id}>.`);

  let text = same
    ? `ℹ️ Confessions are already on in ${channel}.`
    : `✅ Confessions are now **on**, only in ${channel}. Other channels will not work.`;
  const me = guild.members.me;
  const perms = me ? channel.permissionsFor(me) : null;
  const missing = [
    ['Send Messages', PermissionsBitField.Flags.SendMessages],
    ['Embed Links', PermissionsBitField.Flags.EmbedLinks],
    ['Manage Messages', PermissionsBitField.Flags.ManageMessages]
  ]
    .filter(([, flag]) => perms && !perms.has(flag))
    .map(([name]) => name);
  if (missing.length) text += `\n⚠️ I am missing these permissions in ${channel}: **${missing.join(', ')}**.`;
  if (!logConfig[guild.id]?.confess) {
    text += '\n⚠️ Confessions are sent to the confess log thread for approval, and it is not set up yet. Run `/set confess log` or members cannot submit confessions.';
  }
  return text;
}

const LOG_KINDS = {
  confess: {
    label: 'Confess log',
    threadName: 'confess-log',
    summary: 'confessions waiting for approval and who sent them',
    intro:
      '🤫 **Confess log**\n' +
      'Every confession is sent here first, with the person who wrote it, and an admin presses **Approve** or **Decline**. Approved ones are posted anonymously.\n' +
      'Only people added to this thread and members with **Manage Threads** (like admins) can see it.'
  },
  mod: {
    label: 'Mod log',
    threadName: 'mod-log',
    summary: 'moderator actions',
    intro:
      '🛡️ **Mod log**\n' +
      'Moderator actions are logged here: the bot\'s admin commands, honeypot kicks, and bans, kicks, ' +
      'timeouts and deleted messages done in Discord (needs the **View Audit Log** permission).\n' +
      'Also logged: messages members delete themselves, edited messages, and messages deleted by moderators.\n' +
      'Only people added to this thread and members with **Manage Threads** (like admins) can see it.'
  }
};

// Plain text on purpose (no @mention): a mention inside a private thread could add that person to it.
function userLabel(user) {
  const u = user?.user ?? user;
  if (!u) return 'unknown';
  return `${u.username ?? 'unknown'} (ID: ${u.id})`;
}

// Opens the log thread of this server (un-archives it if needed). Returns null if the log is off.
async function getLogThread(guild, kind) {
  const cfg = logConfig[guild.id]?.[kind];
  if (!cfg) return null;
  try {
    const thread = await client.channels.fetch(cfg.threadId);
    if (!thread?.isThread?.()) return null;
    if (thread.archived) await thread.setArchived(false).catch(() => {});
    return thread;
  } catch (err) {
    if (err.code === 10003) {
      // The thread was deleted: forget it so we stop trying
      delete logConfig[guild.id][kind];
      saveLogConfig();
      console.warn(`⚠️ The ${kind} log thread in guild ${guild.id} was deleted, so that log was turned off.`);
    } else {
      console.error(`❌ Could not open the ${kind} log thread:`, err.message);
    }
    return null;
  }
}

// Records who sent a confession in the confess log thread (does nothing if the log is off)
async function logConfession(guild, author, channel, sent, text) {
  try {
    const thread = await getLogThread(guild, 'confess');
    if (!thread) return;

    const embed = new EmbedBuilder()
      .setTitle('🤫 Confession log')
      .setColor(0x9b59b6)
      .setDescription(text.slice(0, 4000))
      .addFields(
        { name: 'Sent by', value: userLabel(author).slice(0, 1024) },
        { name: 'Channel', value: `<#${channel.id}>`, inline: true }
      )
      .setTimestamp();
    if (sent?.url) embed.addFields({ name: 'Posted confession', value: `[Jump to message](${sent.url})`, inline: true });

    await thread.send({ embeds: [embed], allowedMentions: { parse: [] } });
  } catch (err) {
    console.error('❌ Confess log failed:', err);
  }
}

// Records a moderator action in the mod log thread (does nothing if the log is off).
// moderator is a user/member, or plain text such as 'Honeypot (automatic)'.
async function logMod(guild, moderator, action, details, color = 0xe67e22) {
  try {
    const thread = await getLogThread(guild, 'mod');
    if (!thread) return;

    let who = typeof moderator === 'string' ? moderator : userLabel(moderator);
    const modId = typeof moderator === 'string' ? null : (moderator?.user ?? moderator)?.id;
    if (modId && GLOBAL_ADMIN_IDS.includes(modId)) who += ' • bot global admin';

    const embed = new EmbedBuilder()
      .setTitle(`🛡️ ${action}`)
      .setColor(color)
      .setDescription(String(details || '—').slice(0, 4000))
      .addFields({ name: 'Moderator', value: who.slice(0, 1024) })
      .setTimestamp();

    await thread.send({ embeds: [embed], allowedMentions: { parse: [] } });
  } catch (err) {
    console.error('❌ Mod log failed:', err);
  }
}

// Shared by /set ... log and `set ... log. Returns { ok, text }.
async function setupLogThread(guild, channelLike, kind, actor) {
  const info = LOG_KINDS[kind];
  if (!info) return { ok: false, text: '❌ Unknown log type.' };

  const channel = channelLike ? await guild.channels.fetch(channelLike.id).catch(() => null) : null;
  if (!channel || channel.type !== ChannelType.GuildText) {
    return {
      ok: false,
      text: '❌ Use this in a normal text channel (private threads cannot be created inside threads, voice or announcement channels).'
    };
  }

  const me = guild.members.me ?? (await guild.members.fetchMe());
  const perms = channel.permissionsFor(me);
  const missing = [
    ['View Channel', PermissionsBitField.Flags.ViewChannel],
    ['Create Private Threads', PermissionsBitField.Flags.CreatePrivateThreads],
    ['Send Messages in Threads', PermissionsBitField.Flags.SendMessagesInThreads],
    ['Manage Threads', PermissionsBitField.Flags.ManageThreads]
  ]
    .filter(([, flag]) => !perms?.has(flag))
    .map(([name]) => name);
  if (missing.length) {
    return { ok: false, text: `❌ I am missing these permissions in ${channel}: **${missing.join(', ')}**.` };
  }

  // Already set up in this channel: reuse the thread instead of making a second one
  const existing = logConfig[guild.id]?.[kind];
  if (existing && existing.channelId === channel.id) {
    const thread = await client.channels.fetch(existing.threadId).catch(() => null);
    if (thread?.isThread?.()) {
      if (thread.archived) await thread.setArchived(false).catch(() => {});
      await thread.members.add(actor.id).catch(() => {});
      return { ok: true, text: `✅ The ${info.label.toLowerCase()} is already set up: ${thread}. I added you to it.` };
    }
  }

  const create = (autoArchiveDuration) =>
    channel.threads.create({
      name: info.threadName,
      type: ChannelType.PrivateThread,
      autoArchiveDuration,
      invitable: false,
      reason: `${info.label} set up by ${actor.username}`
    });

  let thread;
  try {
    thread = await create(ThreadAutoArchiveDuration.OneWeek);
  } catch {
    try {
      thread = await create(ThreadAutoArchiveDuration.OneDay); // the 7-day option can need a higher boost level
    } catch (err) {
      console.error(`❌ Could not create the ${kind} log thread:`, err);
      return { ok: false, text: `❌ I could not create the thread: ${err.message}` };
    }
  }

  await thread.members.add(actor.id).catch((err) => console.error('❌ Could not add you to the log thread:', err.message));
  await thread.send({ content: info.intro, allowedMentions: { parse: [] } }).catch(() => {});

  logConfig[guild.id] = { ...(logConfig[guild.id] ?? {}), [kind]: { channelId: channel.id, threadId: thread.id } };
  saveLogConfig();

  logMod(guild, actor, `${info.label} enabled`, `Created ${thread} in ${channel}.`);

  let text =
    `✅ ${info.label} set up: ${thread}\n` +
    `It records ${info.summary}. Only people added to the thread and members with **Manage Threads** (like admins) can see it. ` +
    'I added you to it.';
  if (kind === 'mod' && !me.permissions.has(PermissionsBitField.Flags.ViewAuditLog)) {
    text +=
      '\n⚠️ I do not have **View Audit Log**, so I can only log actions done with my own commands, ' +
      'not bans, kicks, timeouts or deleted messages done in Discord.';
  }
  return { ok: true, text };
}

// Returns the reply text
async function disableLog(guild, kind, actor) {
  const info = LOG_KINDS[kind];
  if (!info || !logConfig[guild.id]?.[kind]) {
    return `❌ The ${info ? info.label.toLowerCase() : 'log'} is not set up in this server.`;
  }

  // The mod log writes its own shutdown first, because it cannot afterwards
  if (kind === 'mod') await logMod(guild, actor, 'Mod log disabled', 'The mod log was turned off.');

  delete logConfig[guild.id][kind];
  saveLogConfig();

  if (kind === 'confess') logMod(guild, actor, 'Confess log disabled', 'The confess log was turned off.');
  return `✅ ${info.label} turned off. The old thread is still there, delete it if you do not need it.`;
}

// Turns a Discord audit log entry into a mod log line (null = not something we log)
function describeAuditEntry(entry) {
  const t = entry.target;
  const who = t?.username ? `${t.username} (ID: ${t.id})` : `ID: ${entry.targetId}`;
  const reason = entry.reason ? `\nReason: ${entry.reason}` : '';

  switch (entry.action) {
    case AuditLogEvent.MemberBanAdd:
      return { action: 'Member banned', details: `${who}${reason}`, color: 0xe74c3c };
    case AuditLogEvent.MemberBanRemove:
      return { action: 'Member unbanned', details: `${who}${reason}`, color: 0x2ecc71 };
    case AuditLogEvent.MemberKick:
      return { action: 'Member kicked', details: `${who}${reason}`, color: 0xe67e22 };
    case AuditLogEvent.MemberUpdate: {
      const change = entry.changes?.find((c) => c.key === 'communication_disabled_until');
      if (!change) return null; // nickname, roles etc. are not logged
      if (change.new) {
        const until = Math.floor(new Date(change.new).getTime() / 1000);
        return { action: 'Member timed out', details: `${who}\nUntil: <t:${until}:f>${reason}`, color: 0xf1c40f };
      }
      return { action: 'Timeout removed', details: `${who}${reason}`, color: 0x2ecc71 };
    }
    case AuditLogEvent.MessageBulkDelete:
      return {
        action: 'Bulk delete',
        details: `${entry.extra?.count ?? '?'} messages deleted in <#${entry.targetId}>`,
        color: 0x95a5a6
      };
    default:
      return null;
  }
}

// Bans, kicks, timeouts and deleted messages done in Discord (needs View Audit Log).
// Actions done by the bot itself are skipped here: the bot logs those itself (for example honeypot kicks),
// and the bot deleting a confession message must not show up in the mod log.
client.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
  try {
    if (!logConfig[guild.id]?.mod) return;
    if (entry.executorId === client.user?.id) return;

    const info = describeAuditEntry(entry);
    if (!info) return;

    const moderator = entry.executor ?? `ID: ${entry.executorId}`;
    await logMod(guild, moderator, info.action, info.details, info.color);
  } catch (err) {
    console.error('❌ Audit log entry failed:', err);
  }
});

// ---------- Message delete / edit logging ----------
// Discord does not create an audit log entry when someone deletes their OWN message, so:
//   no matching audit entry  -> the author deleted it themselves
//   matching audit entry     -> a moderator deleted it (the entry says who)
// Audit entries for deleted messages are merged by Discord (same mod, same channel, same author -> one entry whose
// count goes up), so we remember the last count we saw per entry to know when a NEW deletion happened.
const seenDeleteCounts = new Map(); // auditEntryId -> last count seen

function isLogThread(guild, channelId) {
  const cfg = logConfig[guild.id];
  return !!cfg && Object.values(cfg).some((c) => c?.threadId === channelId);
}

function clip(text, max = 1000) {
  const t = String(text ?? '');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

async function logMessageEvent(guild, { title, color, description, fields }) {
  try {
    const thread = await getLogThread(guild, 'mod');
    if (!thread) return;
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setColor(color)
      .setDescription(description?.slice(0, 4000) || '—')
      .addFields(fields.map((f) => ({ ...f, value: String(f.value || '—').slice(0, 1024) })))
      .setTimestamp();
    await thread.send({ embeds: [embed], allowedMentions: { parse: [] } });
  } catch (err) {
    console.error('❌ Message log failed:', err);
  }
}

// Looks for a NEW audit log deletion of one of this author's messages in this channel.
// Returns the audit entry, or null if nobody else deleted it (= the author did).
async function findMessageDeleter(guild, authorId, channelId) {
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me?.permissions.has(PermissionsBitField.Flags.ViewAuditLog)) return null;

  const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MessageDelete, limit: 8 }).catch(() => null);
  if (!logs) return null;

  for (const entry of logs.entries.values()) {
    if (entry.extra?.channel?.id !== channelId) continue;
    if (authorId && entry.target?.id !== authorId) continue;

    const count = entry.extra?.count ?? 1;
    const prev = seenDeleteCounts.get(entry.id);
    const isNew = prev === undefined ? Date.now() - entry.createdTimestamp < 15000 : count > prev;
    if (!isNew) continue;

    seenDeleteCounts.set(entry.id, count);
    if (seenDeleteCounts.size > 200) seenDeleteCounts.delete(seenDeleteCounts.keys().next().value);
    return entry;
  }
  return null;
}

client.on(Events.MessageDelete, async (message) => {
  try {
    const guild = message.guild;
    if (!guild || !logConfig[guild.id]?.mod) return;
    if (isLogThread(guild, message.channelId)) return;
    if (message.author?.bot) return; // bots (including this one) are not logged

    // Give Discord a moment to write the audit log entry
    await new Promise((r) => setTimeout(r, 1500));

    const entry = await findMessageDeleter(guild, message.author?.id, message.channelId);
    if (entry?.executorId === client.user?.id) return; // the bot deleted it itself (commands, honeypot, confessions)

    const author = message.author ?? entry?.target ?? null;
    const byMod = entry && entry.executorId !== author?.id;
    const files = [...(message.attachments?.values?.() ?? [])].map((a) => a.name).join(', ');
    const content = message.content ? clip(message.content, 1500) : message.partial ? '*(unknown: the message was not cached)*' : '*(no text)*';

    const fields = [
      { name: 'Author', value: author ? userLabel(author) : 'unknown (message was not cached)' },
      { name: 'Channel', value: `<#${message.channelId}>`, inline: true }
    ];
    if (byMod) fields.push({ name: 'Deleted by', value: userLabel(entry.executor ?? { id: entry.executorId }) });
    if (files) fields.push({ name: 'Attachments', value: clip(files, 1000) });

    await logMessageEvent(guild, {
      title: byMod ? '🗑️ Message deleted by a moderator' : '🗑️ Message deleted by its author',
      color: byMod ? 0xe74c3c : 0x95a5a6,
      description: content,
      fields
    });
  } catch (err) {
    console.error('❌ Message delete log failed:', err);
  }
});

client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
  try {
    const guild = newMessage.guild;
    if (!guild || !logConfig[guild.id]?.mod) return;
    if (isLogThread(guild, newMessage.channelId)) return;

    if (newMessage.partial) newMessage = await newMessage.fetch().catch(() => newMessage);
    if (newMessage.author?.bot) return;

    const before = oldMessage.content; // null when the old message was not cached
    const after = newMessage.content;
    if (after == null || before === after) return; // embed/link previews also trigger this event

    await logMessageEvent(guild, {
      title: '✏️ Message edited',
      color: 0x3498db,
      description: `**Before:**\n${before == null ? '*(unknown: the message was not cached)*' : clip(before || '*(no text)*', 1800)}\n\n**After:**\n${clip(after || '*(no text)*', 1800)}`,
      fields: [
        { name: 'Author', value: newMessage.author ? userLabel(newMessage.author) : 'unknown' },
        { name: 'Channel', value: `<#${newMessage.channelId}>`, inline: true },
        { name: 'Message', value: `[Jump to message](${newMessage.url})`, inline: true }
      ]
    });
  } catch (err) {
    console.error('❌ Message edit log failed:', err);
  }
});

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
  '`` `setscrim [clan] [clan] [formats] [banned styles] [rules] [private server] [time]` ``',
  '(or just use `/setscrim` and fill in the boxes)',
  '',
  '**Example:**',
  '```',
  '`setscrim [SYR] [KUROKAZEN] [10 VS 10 | Gladiator, First to Three; 5 VS 5 | Gladiator, Best of Three] [All Mythics, Aikido, Muay Thai - Limited to 2] [No S-key [Clip for proof], Avoid Trash Talk] [KUROKAZEN] [2026-12-09 9:00 PM]',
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

// ---------- Ghost Cash economy (saved to cash.json) ----------
// Structure: { [guildId]: { [userId]: { cash, lastDaily } } }
// lastDaily = the GMT+8 day number of the last !gc daily claim, so it resets every 00:00 GMT+8.
const CASH_FILE = path.join(__dirname, 'cash.json');
const CASH_ICON = '👻';
const CASH_COLOR = 0x9b59b6;
const DAILY_AMOUNT = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const GMT8_MS = 8 * 60 * 60 * 1000;

function loadCash() {
  try {
    return JSON.parse(fs.readFileSync(CASH_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveCash() {
  fs.writeFileSync(CASH_FILE, JSON.stringify(cashData, null, 2));
}

const cashData = loadCash();

const fmtCash = (n) => `**${n.toLocaleString('en-US')}** Ghost cash`;
const validAmount = (n) => Number.isSafeInteger(n) && n > 0;

// Read-only: does not create an account
function getCash(guildId, userId) {
  return cashData[guildId]?.[userId]?.cash ?? 0;
}

function getAccount(guildId, userId) {
  if (!cashData[guildId]) cashData[guildId] = {};
  if (!cashData[guildId][userId]) cashData[guildId][userId] = { cash: 0, lastDaily: null };
  return cashData[guildId][userId];
}

// Day number in GMT+8 (changes at 00:00 GMT+8)
const gmt8Day = (ms = Date.now()) => Math.floor((ms + GMT8_MS) / DAY_MS);
// Unix timestamp (seconds) of the next 00:00 GMT+8
const nextDailyResetTs = () => Math.floor(((gmt8Day() + 1) * DAY_MS - GMT8_MS) / 1000);

// All cash functions return { error } or a message payload ({ content } / { embeds }),
// so they work for both the ! commands and the slash commands.
function cashBalance(guildId, user) {
  if (user.bot) return { error: '❌ Bots do not have a Ghost cash account.' };
  return {
    embeds: [
      new EmbedBuilder()
        .setTitle(`${CASH_ICON} Ghost Cash`)
        .setColor(CASH_COLOR)
        .setDescription(`${user} has ${fmtCash(getCash(guildId, user.id))}.`)
        .setThumbnail(user.displayAvatarURL({ size: 128 }))
    ]
  };
}

function cashDaily(guildId, user) {
  const acc = getAccount(guildId, user.id);
  const today = gmt8Day();
  if (acc.lastDaily === today) {
    return {
      error: `⏳ You already claimed your daily. It resets <t:${nextDailyResetTs()}:R> (00:00 GMT+8).`
    };
  }
  acc.lastDaily = today;
  acc.cash += DAILY_AMOUNT;
  saveCash();
  return {
    content: `✅ ${user} claimed their daily ${fmtCash(DAILY_AMOUNT)}!\nBalance: ${fmtCash(acc.cash)}`
  };
}

function cashSend(guildId, from, to, amount) {
  if (to.bot) return { error: '❌ You cannot send Ghost cash to a bot.' };
  if (to.id === from.id) return { error: '❌ You cannot send Ghost cash to yourself.' };
  if (!validAmount(amount)) return { error: '❌ The amount must be a whole number above 0.' };

  const balance = getCash(guildId, from.id);
  if (balance < amount) return { error: `❌ You only have ${fmtCash(balance)}.` };

  const sender = getAccount(guildId, from.id);
  const receiver = getAccount(guildId, to.id);
  sender.cash -= amount;
  receiver.cash += amount;
  saveCash();
  return { content: `✅ ${from} sent ${fmtCash(amount)} to ${to}.\nYour balance: ${fmtCash(sender.cash)}` };
}

// ---------- Coinflip (!gc cf / /gcash coinflip) ----------
// Fair 50/50: crypto.randomInt(2) picks heads or tails. Pick a side (default heads).
// Win = you get 2x your bet back. Lose = the bet is gone.
const cfActive = new Set(); // "guildId:userId" of players with a flip in progress
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cfFlip = () => (crypto.randomInt(2) === 0 ? 'heads' : 'tails');
const cfLabel = (side) => (side === 'heads' ? 'Heads' : 'Tails');

// Takes the bet. Returns { error } or { game }.
function cashCoinflipStart(guildId, user, amount, side) {
  if (!validAmount(amount)) return { error: '❌ The bet must be a whole number above 0.' };
  const key = bjKey(guildId, user.id);
  if (cfActive.has(key)) return { error: '❌ Your coinflip is still landing. Wait a moment.' };

  const balance = getCash(guildId, user.id);
  if (balance < amount) return { error: `❌ You only have ${fmtCash(balance)}.` };

  const acc = getAccount(guildId, user.id);
  acc.cash -= amount;
  saveCash();
  cfActive.add(key);
  return { game: { guildId, user, bet: amount, side } };
}

function cfEmbed(game, shown, landed = null) {
  const bet = fmtCash(game.bet);
  const embed = new EmbedBuilder().setTitle(`${CASH_ICON} Coinflip`).setColor(CASH_COLOR).setFooter({ text: '50/50' });

  if (!landed) {
    return embed.setDescription(
      `🪙 Flipping... **${shown.toUpperCase()}**\nYou bet ${bet} on **${cfLabel(game.side)}**.`
    );
  }

  const won = landed === game.side;
  const balance = fmtCash(getCash(game.guildId, game.user.id));
  return embed.setColor(won ? 0x2ecc71 : 0xe74c3c).setDescription(
    `🪙 It landed on **${cfLabel(landed).toUpperCase()}**!\n` +
      (won
        ? `🎉 **You won!** You bet ${bet} on ${cfLabel(game.side)} and got ${fmtCash(game.bet * 2)} back.`
        : `😢 **You lost.** You bet ${bet} on ${cfLabel(game.side)} and lost it.`) +
      `\nBalance: ${balance}`
  );
}

// send(payload) must post the message and resolve to it (works for ! and / commands).
async function playCoinflip(send, game) {
  const key = bjKey(game.guildId, game.user.id);
  const landed = cfFlip();

  let msg;
  try {
    msg = await send({ embeds: [cfEmbed(game, 'heads')] });
  } catch (err) {
    console.error('❌ Coinflip message failed:', err);
    getAccount(game.guildId, game.user.id).cash += game.bet; // give the bet back
    saveCash();
    cfActive.delete(key);
    return;
  }

  // Pay out now (the result is already decided), then animate
  if (landed === game.side) {
    getAccount(game.guildId, game.user.id).cash += game.bet * 2;
    saveCash();
  }

  const frames = ['heads', 'tails', 'heads', 'tails', 'heads', 'tails', 'heads'];
  for (const frame of frames) {
    await sleep(400);
    await msg.edit({ embeds: [cfEmbed(game, frame)] }).catch(() => {});
  }
  await sleep(500);
  await msg.edit({ embeds: [cfEmbed(game, null, landed)] }).catch((err) => console.error('❌ Coinflip result failed:', err));
  cfActive.delete(key);
}

// ---------- Slots (!gc slots / /gcash slots) ----------
// Win = 3 matching symbols = you get 3x your bet back. Lose = the bet is gone.
// The result is decided first (SLOT_WIN_CHANCE), then an animated GIF of the spinning reels is drawn to match it.
// To change the odds or the payout, edit the two numbers below.
const SLOT_MULTIPLIER = 3;
const SLOT_WIN_CHANCE = 0.3; // 30% of the spins win, so on average you get 90% of your bets back

const SLOT_NAMES = ['cherry', 'lemon', 'bell', 'diamond', 'seven', 'star'];
const SLOT_EMOJI = ['🍒', '🍋', '🔔', '💎', '7️⃣', '⭐'];
const SLOT = {
  W: 640,
  H: 400,
  cell: 104, // height of one symbol on the reel
  reelW: 128,
  reelH: 196,
  reelY: 114,
  reelX0: 114,
  reelStep: 142,
  centerY: 212, // the payline
  delayCs: 4, // GIF frame time in 1/100 s (4 = 25 fps)
  spinStart: 0.3, // seconds before the reels start (the lever is pulled first)
  settle: 0.2, // how long the little "clunk" when a reel stops lasts
  overshoot: 0.1 // how far (in symbols) a reel goes past its spot before settling back
};
const slotActive = new Set(); // "guildId:userId" of players with a spin in progress
const slotReelX = (i) => SLOT.reelX0 + i * SLOT.reelStep;
const slotMod = (a, n) => ((a % n) + n) % n;
const slotClamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const slotGrad = (g, stops) => {
  for (const [o, c] of stops) g.addColorStop(o, c);
  return g;
};

// Rounded rectangle path (works on every canvas version)
function slotRR(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ----- Symbols (drawn as shapes, so no emoji font is needed). Each one is drawn around (0, 0). -----
const SLOT_DRAW = {
  cherry(c) {
    c.strokeStyle = '#2e7d1d';
    c.lineWidth = 5;
    c.beginPath();
    c.moveTo(-18, 8);
    c.bezierCurveTo(-16, -16, -4, -30, 10, -36);
    c.stroke();
    c.beginPath();
    c.moveTo(20, 14);
    c.bezierCurveTo(20, -12, 16, -28, 10, -36);
    c.stroke();
    c.save();
    c.translate(10, -36);
    c.rotate(-0.45);
    c.fillStyle = slotGrad(c.createLinearGradient(0, -8, 30, 8), [[0, '#8be054'], [1, '#2e8b1a']]);
    c.beginPath();
    c.ellipse(17, 0, 20, 9, 0, 0, Math.PI * 2);
    c.fill();
    c.restore();
    const berries = [[-19, 24], [21, 30]];
    for (const [x, y] of berries) {
      c.fillStyle = slotGrad(c.createRadialGradient(x - 7, y - 8, 2, x, y, 24), [[0, '#ff9c9c'], [0.45, '#e0182d'], [1, '#78001a']]);
      c.beginPath();
      c.arc(x, y, 22, 0, Math.PI * 2);
      c.fill();
    }
    c.shadowColor = 'transparent';
    c.fillStyle = 'rgba(255,255,255,0.65)';
    for (const [x, y] of berries) {
      c.beginPath();
      c.ellipse(x - 8, y - 9, 6.5, 3.5, -0.7, 0, Math.PI * 2);
      c.fill();
    }
  },
  lemon(c) {
    c.save();
    c.rotate(-0.4);
    c.fillStyle = slotGrad(c.createLinearGradient(0, -30, 0, 30), [[0, '#fffa9a'], [0.55, '#f9d70b'], [1, '#c99700']]);
    c.strokeStyle = '#a87800';
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(-47, 0);
    c.bezierCurveTo(-38, -10, -30, -31, 0, -31);
    c.bezierCurveTo(30, -31, 38, -10, 47, 0);
    c.bezierCurveTo(38, 10, 30, 31, 0, 31);
    c.bezierCurveTo(-30, 31, -38, 10, -47, 0);
    c.closePath();
    c.fill();
    c.stroke();
    c.shadowColor = 'transparent';
    c.fillStyle = 'rgba(255,255,255,0.6)';
    c.beginPath();
    c.ellipse(-8, -16, 19, 5, -0.1, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = 'rgba(170,120,0,0.35)';
    for (const [x, y] of [[10, 8], [24, 0], [-6, 14], [-24, 6]]) {
      c.beginPath();
      c.arc(x, y, 1.8, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
    c.fillStyle = slotGrad(c.createLinearGradient(14, -44, 42, -26), [[0, '#8be054'], [1, '#2e8b1a']]);
    c.beginPath();
    c.ellipse(30, -32, 17, 7.5, -0.55, 0, Math.PI * 2);
    c.fill();
  },
  bell(c) {
    c.fillStyle = slotGrad(c.createLinearGradient(-42, 0, 42, 0), [[0, '#9a6500'], [0.3, '#ffe680'], [0.55, '#f2b600'], [1, '#8a5600']]);
    c.strokeStyle = '#7a4d00';
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(0, -34);
    c.bezierCurveTo(16, -34, 24, -22, 25, -4);
    c.bezierCurveTo(26, 12, 31, 20, 42, 28);
    c.lineTo(-42, 28);
    c.bezierCurveTo(-31, 20, -26, 12, -25, -4);
    c.bezierCurveTo(-24, -22, -16, -34, 0, -34);
    c.closePath();
    c.fill();
    c.stroke();
    c.fillStyle = '#c98a00';
    c.beginPath();
    c.ellipse(0, 28, 42, 7, 0, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.fillStyle = slotGrad(c.createRadialGradient(-2, 36, 1, 0, 39, 10), [[0, '#fff0a0'], [1, '#d99a00']]);
    c.beginPath();
    c.arc(0, 39, 9, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.fillStyle = '#f2b600';
    c.beginPath();
    c.arc(0, -38, 7, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.shadowColor = 'transparent';
    c.strokeStyle = 'rgba(255,255,255,0.65)';
    c.lineWidth = 5;
    c.beginPath();
    c.moveTo(-14, -24);
    c.bezierCurveTo(-20, -10, -19, 6, -25, 18);
    c.stroke();
  },
  diamond(c) {
    const A = [-24, -28], B = [24, -28], C = [46, -6], D = [0, 44], E = [-46, -6];
    const m1 = [-16, -6], m2 = [16, -6];
    const poly = (pts, fill) => {
      c.beginPath();
      pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
      c.closePath();
      c.fillStyle = fill;
      c.fill();
    };
    poly([A, B, C, D, E], '#2aa8ec');
    c.shadowColor = 'transparent';
    poly([A, B, m2, m1], '#e6fbff'); // table
    poly([A, m1, E], '#93e5ff');
    poly([B, C, m2], '#5cc9f6');
    poly([E, m1, D], '#35b0ee');
    poly([m1, m2, D], '#b8f0ff');
    poly([m2, C, D], '#1a86d0');
    c.strokeStyle = 'rgba(255,255,255,0.9)';
    c.lineWidth = 2.5;
    c.beginPath();
    [A, B, C, D, E].forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
    c.closePath();
    c.stroke();
    c.lineWidth = 1.5;
    c.strokeStyle = 'rgba(255,255,255,0.55)';
    c.beginPath();
    c.moveTo(E[0], E[1]);
    c.lineTo(C[0], C[1]);
    c.moveTo(A[0], A[1]);
    c.lineTo(m1[0], m1[1]);
    c.moveTo(B[0], B[1]);
    c.lineTo(m2[0], m2[1]);
    c.moveTo(m1[0], m1[1]);
    c.lineTo(D[0], D[1]);
    c.moveTo(m2[0], m2[1]);
    c.lineTo(D[0], D[1]);
    c.stroke();
    c.fillStyle = '#ffffff';
    c.beginPath();
    c.moveTo(-14, -26);
    c.lineTo(-10, -20);
    c.lineTo(-4, -18);
    c.lineTo(-10, -16);
    c.lineTo(-14, -10);
    c.lineTo(-18, -16);
    c.lineTo(-24, -18);
    c.lineTo(-18, -20);
    c.closePath();
    c.fill();
  },
  seven(c) {
    const path = () => {
      c.beginPath();
      c.moveTo(-26, -28);
      c.lineTo(26, -28);
      c.lineTo(-10, 38);
    };
    c.strokeStyle = '#5a0a1a';
    c.lineWidth = 38;
    path();
    c.stroke();
    c.shadowColor = 'transparent';
    c.strokeStyle = '#ffd24a';
    c.lineWidth = 30;
    path();
    c.stroke();
    c.strokeStyle = slotGrad(c.createLinearGradient(0, -36, 0, 42), [[0, '#ff7676'], [0.5, '#e10a22'], [1, '#8f0016']]);
    c.lineWidth = 17;
    path();
    c.stroke();
    c.strokeStyle = 'rgba(255,255,255,0.55)';
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(-20, -32);
    c.lineTo(20, -32);
    c.stroke();
  },
  star(c) {
    const shape = (ro, ri, dy) => {
      c.beginPath();
      for (let i = 0; i < 10; i++) {
        const r = i % 2 ? ri : ro;
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r + dy;
        if (i) c.lineTo(x, y);
        else c.moveTo(x, y);
      }
      c.closePath();
    };
    shape(47, 21, 3);
    c.fillStyle = slotGrad(c.createLinearGradient(0, -44, 0, 44), [[0, '#fff3a0'], [0.5, '#ffc400'], [1, '#e08a00']]);
    c.fill();
    c.strokeStyle = '#b86b00';
    c.lineWidth = 4;
    c.stroke();
    c.shadowColor = 'transparent';
    shape(31, 14, 3);
    c.fillStyle = 'rgba(255,255,255,0.3)';
    c.fill();
  }
};

function slotSprite(name) {
  const S = 124;
  const cv = createCanvas(S, S);
  const c = cv.getContext('2d');
  c.translate(S / 2, S / 2);
  c.lineJoin = 'round';
  c.lineCap = 'round';
  c.shadowColor = 'rgba(50,0,10,0.4)';
  c.shadowBlur = 7;
  c.shadowOffsetY = 4;
  SLOT_DRAW[name](c);
  return cv;
}

// ----- Static layers (drawn once, then reused for every spin) -----
function slotBulbPositions() {
  const b = [];
  for (let x = 74; x <= 566; x += 24.6) b.push([x, 24]);
  for (let y = 52; y <= 348; y += 24.6) b.push([592, y]);
  for (let x = 566; x >= 74; x -= 24.6) b.push([x, 376]);
  for (let y = 348; y >= 52; y -= 24.6) b.push([48, y]);
  return b;
}

function slotBase() {
  const { W, H } = SLOT;
  const cv = createCanvas(W, H);
  const c = cv.getContext('2d');

  // background: deep purple with a warm glow, light beams and a soft diamond pattern
  c.fillStyle = slotGrad(c.createLinearGradient(0, 0, 0, H), [[0, '#10041c'], [0.55, '#28093f'], [1, '#431068']]);
  c.fillRect(0, 0, W, H);
  c.fillStyle = slotGrad(c.createRadialGradient(W / 2, H / 2, 30, W / 2, H / 2, 400), [[0, 'rgba(214,92,255,0.50)'], [0.6, 'rgba(140,50,220,0.16)'], [1, 'rgba(0,0,0,0)']]);
  c.fillRect(0, 0, W, H);
  c.strokeStyle = 'rgba(255,255,255,0.035)';
  c.lineWidth = 1.5;
  for (let x = -H; x < W + H; x += 44) {
    c.beginPath();
    c.moveTo(x, 0);
    c.lineTo(x + H, H);
    c.moveTo(x + H, 0);
    c.lineTo(x, H);
    c.stroke();
  }
  for (const [x0, x1, x2, x3] of [[70, 150, 40, -60], [570, 490, 600, 700]]) {
    c.fillStyle = slotGrad(c.createLinearGradient(0, 0, 0, H), [[0, 'rgba(255,230,255,0.16)'], [1, 'rgba(255,230,255,0)']]);
    c.beginPath();
    c.moveTo(x0, 0);
    c.lineTo(x1, 0);
    c.lineTo(x2 + (x1 - x0) * 1.2, H);
    c.lineTo(x3, H);
    c.closePath();
    c.fill();
  }
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 70; i++) {
    const x = rnd() * W, y = rnd() * H, r = 0.8 + rnd() * 1.8;
    c.fillStyle = `rgba(255,${200 + Math.floor(rnd() * 55)},255,${0.25 + rnd() * 0.5})`;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  }

  // machine body: gold frame, burgundy panel
  c.save();
  c.shadowColor = 'rgba(0,0,0,0.65)';
  c.shadowBlur = 32;
  c.shadowOffsetY = 10;
  slotRR(c, 40, 16, 560, 368, 32);
  c.fillStyle = slotGrad(c.createLinearGradient(0, 16, 0, 384), [[0, '#fff2a8'], [0.2, '#e8b923'], [0.5, '#a77300'], [0.8, '#e8b923'], [1, '#fff2a8']]);
  c.fill();
  c.restore();
  slotRR(c, 56, 32, 528, 336, 22);
  c.fillStyle = slotGrad(c.createLinearGradient(0, 32, 0, 368), [[0, '#9a1440'], [0.5, '#5a0a26'], [1, '#32041a']]);
  c.fill();
  c.strokeStyle = 'rgba(0,0,0,0.5)';
  c.lineWidth = 3;
  c.stroke();
  slotRR(c, 59, 35, 522, 330, 19);
  c.strokeStyle = 'rgba(255,200,220,0.18)';
  c.lineWidth = 1.5;
  c.stroke();

  // marquee with the title
  slotRR(c, 150, 42, 340, 52, 16);
  c.fillStyle = '#1b0510';
  c.fill();
  c.strokeStyle = slotGrad(c.createLinearGradient(0, 42, 0, 94), [[0, '#fff2a8'], [1, '#b07a00']]);
  c.lineWidth = 3;
  c.stroke();
  slotTitle(c, 'GHOST SLOTS', 1);

  // reel window
  slotRR(c, 94, 98, 452, 232, 20);
  c.fillStyle = slotGrad(c.createLinearGradient(0, 98, 0, 330), [[0, '#fff2a8'], [0.3, '#d9a514'], [0.7, '#9a6a00'], [1, '#f2d36b']]);
  c.fill();
  slotRR(c, 105, 109, 430, 210, 13);
  c.fillStyle = '#0a0309';
  c.fill();
  for (let i = 0; i < 3; i++) {
    const x = slotReelX(i);
    slotRR(c, x, SLOT.reelY, SLOT.reelW, SLOT.reelH, 10);
    c.fillStyle = slotGrad(c.createLinearGradient(x, 0, x + SLOT.reelW, 0), [[0, '#e6d8b8'], [0.16, '#fff8ea'], [0.5, '#ffffff'], [0.84, '#fff8ea'], [1, '#e6d8b8']]);
    c.fill();
  }

  // payline arrows (the line itself is drawn over the reels)
  for (const [x, dir] of [[96, 1], [544, -1]]) {
    c.beginPath();
    c.moveTo(x - dir * 24, SLOT.centerY - 13);
    c.lineTo(x - dir * 3, SLOT.centerY);
    c.lineTo(x - dir * 24, SLOT.centerY + 13);
    c.closePath();
    c.fillStyle = slotGrad(c.createLinearGradient(0, SLOT.centerY - 13, 0, SLOT.centerY + 13), [[0, '#ff8a9a'], [1, '#d4112f']]);
    c.fill();
    c.strokeStyle = '#ffd24a';
    c.lineWidth = 2.5;
    c.stroke();
  }

  // bottom displays
  for (const [x, label] of [[106, 'BET'], [334, 'WIN']]) {
    slotRR(c, x, 337, 200, 30, 9);
    c.fillStyle = '#07060d';
    c.fill();
    c.strokeStyle = '#d9a514';
    c.lineWidth = 2.5;
    c.stroke();
    c.fillStyle = '#c99a2e';
    c.font = 'bold 14px sans-serif';
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    c.fillText(label, x + 12, 352);
  }

  // lever mount
  slotRR(c, 598, 182, 20, 52, 7);
  c.fillStyle = slotGrad(c.createLinearGradient(598, 0, 618, 0), [[0, '#fff2a8'], [0.5, '#d9a514'], [1, '#8a5a00']]);
  c.fill();
  c.strokeStyle = '#6b4300';
  c.lineWidth = 2;
  c.stroke();
  return cv;
}

// the gold "GHOST SLOTS" title (also used for "YOU WIN!" and "TRY AGAIN")
function slotTitle(c, text, scale, color) {
  c.save();
  c.translate(320, 69);
  c.scale(scale, scale);
  c.font = 'bold 36px sans-serif';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.lineJoin = 'round';
  c.shadowColor = color ? 'rgba(80,255,140,0.8)' : 'rgba(255,190,40,0.75)';
  c.shadowBlur = 14;
  c.lineWidth = 6;
  c.strokeStyle = '#4a2200';
  c.strokeText(text, 0, 2);
  c.shadowColor = 'transparent';
  c.fillStyle = color ?? slotGrad(c.createLinearGradient(0, -18, 0, 20), [[0, '#fffbd0'], [0.5, '#ffd54a'], [1, '#e08a00']]);
  c.fillText(text, 0, 2);
  c.restore();
}

// shading on top of the reels: makes them look round like a drum, plus the payline
function slotOverlay() {
  const { W, H } = SLOT;
  const cv = createCanvas(W, H);
  const c = cv.getContext('2d');
  for (let i = 0; i < 3; i++) {
    const x = slotReelX(i), y = SLOT.reelY;
    slotRR(c, x, y, SLOT.reelW, SLOT.reelH, 10);
    c.fillStyle = slotGrad(c.createLinearGradient(0, y, 0, y + SLOT.reelH), [
      [0, 'rgba(22,6,34,0.88)'], [0.28, 'rgba(22,6,34,0.45)'], [0.4, 'rgba(22,6,34,0)'],
      [0.6, 'rgba(22,6,34,0)'], [0.72, 'rgba(22,6,34,0.45)'], [1, 'rgba(22,6,34,0.88)']
    ]);
    c.fill();
    slotRR(c, x, y, SLOT.reelW, SLOT.reelH, 10);
    c.fillStyle = slotGrad(c.createLinearGradient(x, 0, x + SLOT.reelW, 0), [[0, 'rgba(0,0,0,0.32)'], [0.12, 'rgba(0,0,0,0)'], [0.88, 'rgba(0,0,0,0)'], [1, 'rgba(0,0,0,0.32)']]);
    c.fill();
    c.fillStyle = 'rgba(255,255,255,0.10)';
    c.fillRect(x + 12, y + 4, 9, SLOT.reelH - 8);
  }
  c.save();
  c.shadowColor = 'rgba(255,40,70,0.9)';
  c.shadowBlur = 10;
  c.strokeStyle = 'rgba(255,70,95,0.85)';
  c.lineWidth = 3;
  c.beginPath();
  c.moveTo(108, SLOT.centerY);
  c.lineTo(532, SLOT.centerY);
  c.stroke();
  c.restore();
  return cv;
}

// Motion blur: every symbol is also stored smeared downwards by a few lengths, and the right one is picked by speed
const SLOT_STREAKS = [0, 16, 32, 56, 88, 128, 176, 240];
function slotStreakSprites(sprite) {
  return SLOT_STREAKS.map((len) => {
    if (len === 0) return sprite;
    const cv = createCanvas(124, 124 + len), c = cv.getContext('2d');
    const n = Math.max(8, Math.ceil(len / 2.5));
    c.globalCompositeOperation = 'lighter';
    c.globalAlpha = 1 / n;
    for (let i = 0; i < n; i++) c.drawImage(sprite, 0, (i / (n - 1)) * len);
    return cv;
  });
}

function slotBulbSprite(on) {
  const cv = createCanvas(30, 30);
  const c = cv.getContext('2d');
  if (on) {
    c.fillStyle = slotGrad(c.createRadialGradient(15, 15, 1, 15, 15, 15), [[0, 'rgba(255,250,200,1)'], [0.3, 'rgba(255,214,80,0.95)'], [0.55, 'rgba(255,170,30,0.35)'], [1, 'rgba(255,150,0,0)']]);
    c.beginPath();
    c.arc(15, 15, 15, 0, Math.PI * 2);
    c.fill();
  } else {
    c.fillStyle = '#6b4310';
    c.beginPath();
    c.arc(15, 15, 5, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = 'rgba(255,255,255,0.15)';
    c.beginPath();
    c.arc(13.5, 13.5, 1.8, 0, Math.PI * 2);
    c.fill();
  }
  return cv;
}

let slotAssetsCache = null;
function getSlotAssets() {
  if (!slotAssetsCache) {
    slotAssetsCache = {
      base: slotBase(),
      overlay: slotOverlay(),
      sprites: SLOT_NAMES.map(slotSprite),
      streaks: null,
      bulbOn: slotBulbSprite(true),
      bulbOff: slotBulbSprite(false),
      bulbs: slotBulbPositions(),
      palette: null
    };
    slotAssetsCache.streaks = slotAssetsCache.sprites.map(slotStreakSprites);
  }
  return slotAssetsCache;
}

// ----- The spin: where every reel starts, how far it travels and when it stops -----
// Reel speed: quick start, then it slows down smoothly (a table, so the position is a smooth curve)
const SLOT_EASE = (() => {
  const N = 240, t = new Float64Array(N + 1);
  let acc = 0;
  for (let i = 1; i <= N; i++) {
    const x = i / N, ramp = Math.min(1, x / 0.08);
    acc += ramp * ramp * (3 - 2 * ramp) * Math.pow(1 - x, 1.5);
    t[i] = acc;
  }
  for (let i = 0; i <= N; i++) t[i] /= acc;
  return t;
})();
function slotEase(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const f = x * 240, i = Math.floor(f);
  return SLOT_EASE[i] + (SLOT_EASE[i + 1] - SLOT_EASE[i]) * (f - i);
}

// Decides the result: 3 matching symbols with SLOT_WIN_CHANCE, otherwise anything that is not 3 matching
function slotSpin() {
  const n = SLOT_NAMES.length;
  if (crypto.randomInt(1000) < SLOT_WIN_CHANCE * 1000) {
    const s = crypto.randomInt(n);
    return { win: true, reels: [s, s, s] };
  }
  let reels;
  do {
    reels = [crypto.randomInt(n), crypto.randomInt(n), crypto.randomInt(n)];
  } while (reels[0] === reels[1] && reels[1] === reels[2]);
  return { win: false, reels };
}

const SLOT_STRIP = 12; // symbols on one reel (each of the 6 twice)
function slotPlan(result, bet) {
  // when the first two reels match, the last one takes its time (tension!)
  const tension = result.reels[0] === result.reels[1];
  const stops = [1.3, 1.9, tension ? 3.4 : 2.5];
  const minDist = [10, 14, tension ? 26 : 18];

  const reels = result.reels.map((target, i) => {
    let strip;
    for (let tries = 0; tries < 80; tries++) {
      strip = [...SLOT_NAMES.keys(), ...SLOT_NAMES.keys()];
      for (let k = strip.length - 1; k > 0; k--) {
        const j = Math.floor(Math.random() * (k + 1));
        [strip[k], strip[j]] = [strip[j], strip[k]];
      }
      if (strip.every((s, k) => s !== strip[(k + 1) % SLOT_STRIP])) break;
    }
    const spots = strip.map((s, k) => (s === target ? k : -1)).filter((k) => k >= 0);
    const land = spots[Math.floor(Math.random() * spots.length)];
    const start = Math.floor(Math.random() * SLOT_STRIP);
    const dist = minDist[i] + slotMod(land - start - minDist[i], SLOT_STRIP);
    return { strip, start, dist };
  });

  const spinEnd = SLOT.spinStart + stops[2];
  const duration = spinEnd + (result.win ? 1.8 : 0.7); // a win keeps going until the confetti is gone
  const frames = Math.ceil((duration * 100) / SLOT.delayCs) + 1;

  const confetti = [];
  if (result.win) {
    const colors = ['#ffd54a', '#ff5c8a', '#4de1ff', '#ffffff', '#a98bff', '#7dff9b'];
    for (let i = 0; i < 70; i++) {
      confetti.push({
        x: Math.random() * SLOT.W, delay: Math.random() * 0.4, vy: 210 + Math.random() * 170, vx: (Math.random() - 0.5) * 110,
        rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 14, w: 6 + Math.random() * 6, h: 10 + Math.random() * 8,
        color: colors[i % colors.length]
      });
    }
  }
  return { result, bet, reels, stops, spinEnd, duration, frames, confetti };
}

function slotReelPos(plan, i, t) {
  const r = plan.reels[i], tt = t - SLOT.spinStart;
  if (tt <= 0) return r.start;
  const total = plan.stops[i], main = total - SLOT.settle;
  if (tt < main) return r.start + (r.dist + SLOT.overshoot) * slotEase(tt / main);
  if (tt < total) {
    const u = (tt - main) / SLOT.settle;
    return r.start + r.dist + SLOT.overshoot * (1 + Math.cos(Math.PI * u)) / 2; // eases back from the overshoot
  }
  return r.start + r.dist;
}

// ----- Drawing one frame of the animation -----
function slotText(ctx, text, x, y, maxW, size, color, align) {
  ctx.font = `bold ${size}px sans-serif`;
  while (ctx.measureText(text).width > maxW && size > 11) ctx.font = `bold ${--size}px sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

function slotLeverAngle(t) {
  const ease = (x) => (1 - Math.cos(Math.PI * slotClamp(x, 0, 1))) / 2;
  const rest = 20, pulled = 160;
  if (t < 0.05) return rest;
  if (t < 0.3) return rest + (pulled - rest) * ease((t - 0.05) / 0.25);
  if (t < 0.36) return pulled;
  return pulled - (pulled - rest) * ease((t - 0.36) / 0.4);
}

function renderSlotFrame(ctx, plan, t) {
  const A = getSlotAssets();
  const { win } = plan.result;
  const done = t - plan.spinEnd; // seconds since the last reel stopped

  ctx.globalAlpha = 1;
  ctx.drawImage(A.base, 0, 0);

  // chasing lights around the frame
  const phase = Math.floor(t * 12);
  A.bulbs.forEach(([x, y], j) => {
    let on;
    if (done > 0 && win) on = (j + phase) % 2 === 0;
    else if (done > 0) on = j % 4 === 0;
    else on = slotMod(j - phase, 3) !== 0;
    ctx.drawImage(on ? A.bulbOn : A.bulbOff, x - 15, y - 15);
  });

  // lever
  const ang = (slotLeverAngle(t) * Math.PI) / 180, px = 608, py = 207, len = 46;
  const bx = px + Math.sin(ang) * len, by = py - Math.cos(ang) * len;
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#3a2410';
  ctx.lineWidth = 11;
  ctx.beginPath();
  ctx.moveTo(px, py);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.strokeStyle = slotGrad(ctx.createLinearGradient(px, py - len, px, py + len), [[0, '#f4f4fa'], [1, '#8c8c9e']]);
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(px, py);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.fillStyle = slotGrad(ctx.createRadialGradient(bx - 4, by - 4, 1, bx, by, 13), [[0, '#ff9aa8'], [0.5, '#e0102c'], [1, '#7a0016']]);
  ctx.beginPath();
  ctx.arc(bx, by, 11.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#d9a514';
  ctx.beginPath();
  ctx.arc(px, py, 6, 0, Math.PI * 2);
  ctx.fill();

  // reels
  for (let i = 0; i < 3; i++) {
    const pos = slotReelPos(plan, i, t);
    const speed = Math.abs(pos - slotReelPos(plan, i, t - SLOT.delayCs / 100)) * SLOT.cell; // pixels moved since the last frame
    const rx = slotReelX(i), cy = SLOT.reelY + SLOT.reelH / 2, strip = plan.reels[i].strip;
    let li = 0; // pick the two blur levels around the current speed and fade between them
    while (li < SLOT_STREAKS.length - 2 && speed >= SLOT_STREAKS[li + 1]) li++;
    const mix = slotClamp((speed - SLOT_STREAKS[li]) / (SLOT_STREAKS[li + 1] - SLOT_STREAKS[li]), 0, 1);
    ctx.save();
    slotRR(ctx, rx, SLOT.reelY, SLOT.reelW, SLOT.reelH, 10);
    ctx.clip();
    const kMin = Math.floor(pos - (SLOT.reelH / 2 + 80) / SLOT.cell), kMax = Math.ceil(pos + (SLOT.reelH / 2 + 80 + speed) / SLOT.cell);
    for (let k = kMin; k <= kMax; k++) {
      const streaks = A.streaks[strip[slotMod(k, SLOT_STRIP)]];
      const y = cy + (pos - k) * SLOT.cell;
      for (const [idx, alpha] of [[li, 1 - mix], [li + 1, mix]]) {
        if (alpha < 0.02) continue;
        const img = streaks[idx], mid = idx === 0 ? y : y - speed / 2;
        ctx.globalAlpha = alpha;
        ctx.drawImage(img, rx + SLOT.reelW / 2 - 62, mid - img.height / 2);
      }
    }
    ctx.restore();
  }
  ctx.globalAlpha = 1;

  // win: glowing frames around the three winning symbols
  if (done > 0 && win) {
    const pulse = 0.55 + 0.45 * Math.sin(done * 14);
    ctx.save();
    ctx.shadowColor = 'rgba(255,215,70,1)';
    ctx.shadowBlur = 22;
    ctx.strokeStyle = `rgba(255,226,110,${0.55 + 0.45 * pulse})`;
    ctx.lineWidth = 5;
    for (let i = 0; i < 3; i++) {
      slotRR(ctx, slotReelX(i) + 2, SLOT.centerY - SLOT.cell / 2 + 2, SLOT.reelW - 4, SLOT.cell - 4, 12);
      ctx.stroke();
    }
    ctx.restore();
  }

  ctx.drawImage(A.overlay, 0, 0);

  // bet / win displays
  slotText(ctx, plan.bet.toLocaleString('en-US'), 294, 353, 150, 20, '#ffe27a', 'right');
  if (done > 0.1) {
    if (win) slotText(ctx, `+${(plan.bet * SLOT_MULTIPLIER).toLocaleString('en-US')}`, 522, 353, 150, 20, '#7dff9b', 'right');
    else slotText(ctx, '0', 522, 353, 150, 20, '#8c8296', 'right');
  } else {
    slotText(ctx, `x${SLOT_MULTIPLIER}`, 522, 353, 150, 20, '#c99a2e', 'right');
  }

  // confetti
  if (done > 0 && win) {
    for (const p of plan.confetti) {
      const dt = done - p.delay;
      if (dt <= 0) continue;
      const y = -20 + p.vy * dt + 110 * dt * dt;
      if (y > SLOT.H + 20) continue;
      ctx.save();
      ctx.translate(p.x + p.vx * dt, y);
      ctx.rotate(p.rot + p.vr * dt);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
  }

  // marquee message
  if (done > 0.15) {
    slotRR(ctx, 150, 42, 340, 52, 16);
    ctx.fillStyle = '#1b0510';
    ctx.fill();
    ctx.strokeStyle = '#d9a514';
    ctx.lineWidth = 3;
    ctx.stroke();
    if (win) slotTitle(ctx, 'YOU WIN!', 1 + 0.07 * Math.sin(done * 12), null);
    else slotTitle(ctx, 'TRY AGAIN', 0.9, '#c9b9d8');
  }
}

// ----- Tiny GIF encoder (no packages needed) -----
// One shared 255-color palette is built from a sample spin, every frame is mapped onto it (with a little dithering),
// and each frame only stores the part of the picture that changed.
function slotMakePalette(hist) {
  const cols = [];
  for (let i = 0; i < 32768; i++) if (hist[i]) cols.push(i);
  const ch = (c, k) => (k === 0 ? (c >> 10) & 31 : k === 1 ? (c >> 5) & 31 : c & 31);
  const range = (box) => {
    const lo = [31, 31, 31], hi = [0, 0, 0];
    for (const c of box) for (let k = 0; k < 3; k++) { const v = ch(c, k); if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
    let best = 0;
    for (let k = 1; k < 3; k++) if (hi[k] - lo[k] > hi[best] - lo[best]) best = k;
    return { k: best, size: hi[best] - lo[best] };
  };
  const boxes = [cols];
  while (boxes.length < 255) {
    let pick = -1, score = 0, pickAxis = 0;
    boxes.forEach((b, i) => {
      if (b.length < 2) return;
      const r = range(b);
      const s = r.size * Math.sqrt(b.reduce((n, c) => n + hist[c], 0));
      if (r.size > 0 && s > score) { score = s; pick = i; pickAxis = r.k; }
    });
    if (pick < 0) break;
    const b = boxes[pick].sort((a, z) => ch(a, pickAxis) - ch(z, pickAxis));
    const half = b.reduce((n, c) => n + hist[c], 0) / 2;
    let acc = 0, cut = 1;
    for (let i = 0; i < b.length - 1; i++) { acc += hist[b[i]]; cut = i + 1; if (acc >= half) break; }
    boxes.splice(pick, 1, b.slice(0, cut), b.slice(cut));
  }
  const palette = new Uint8Array(768); // entry 255 stays free: it is the "transparent" color
  boxes.forEach((b, i) => {
    let n = 0, r = 0, g = 0, bl = 0;
    for (const c of b) { const w = hist[c]; n += w; r += ch(c, 0) * w; g += ch(c, 1) * w; bl += ch(c, 2) * w; }
    const e = (v) => { const x = Math.round(v / n); return (x << 3) | (x >> 2); };
    palette[i * 3] = e(r); palette[i * 3 + 1] = e(g); palette[i * 3 + 2] = e(bl);
  });
  const count = boxes.length;
  const lut = new Uint8Array(32768); // 15-bit color -> nearest palette entry
  for (let c = 0; c < 32768; c++) {
    const r = (((c >> 10) & 31) << 3) | 4, g = (((c >> 5) & 31) << 3) | 4, b = ((c & 31) << 3) | 4;
    let best = 0, bd = Infinity;
    for (let i = 0; i < count; i++) {
      const dr = r - palette[i * 3], dg = g - palette[i * 3 + 1], db = b - palette[i * 3 + 2];
      const d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
      if (d < bd) { bd = d; best = i; }
    }
    lut[c] = best;
  }
  return { palette, lut };
}

function getSlotPalette() {
  const A = getSlotAssets();
  if (A.palette) return A.palette;
  // sample a few moments of a winning spin (that one has the most colors)
  const plan = slotPlan({ win: true, reels: [0, 0, 0] }, 12345);
  const cv = createCanvas(SLOT.W, SLOT.H), ctx = cv.getContext('2d');
  const hist = new Uint32Array(32768);
  const times = [0.1, 0.45, 0.9, 1.5, 2.2, plan.spinEnd - 0.05, plan.spinEnd + 0.2, plan.spinEnd + 0.45, plan.spinEnd + 0.8, plan.spinEnd + 1.2];
  for (const t of times) {
    renderSlotFrame(ctx, plan, t);
    const d = ctx.getImageData(0, 0, SLOT.W, SLOT.H).data;
    for (let y = 0; y < SLOT.H; y += 2) {
      for (let x = 0; x < SLOT.W; x += 2) {
        const i = (y * SLOT.W + x) * 4;
        hist[((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3)]++;
      }
    }
  }
  A.palette = slotMakePalette(hist);
  return A.palette;
}

const SLOT_BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
function slotIndexFrame(rgba, lut, out) {
  const { W, H } = SLOT;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x, j = i * 4, d = SLOT_BAYER[((y & 3) << 2) | (x & 3)] - 7.5;
      let r = rgba[j] + d, g = rgba[j + 1] + d, b = rgba[j + 2] + d;
      r = r < 0 ? 0 : r > 255 ? 255 : r;
      g = g < 0 ? 0 : g > 255 ? 255 : g;
      b = b < 0 ? 0 : b > 255 ? 255 : b;
      out[i] = lut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
    }
  }
}

function slotLzw(px) {
  const MIN = 8, CLEAR = 256, EOI = 257;
  let out = new Uint8Array(Math.max(1024, px.length >> 1));
  let op = 0, cur = 0, shift = 0, size = MIN + 1, next = EOI + 1;
  let table = new Map();
  const put = (code) => {
    cur |= code << shift;
    shift += size;
    while (shift >= 8) {
      if (op >= out.length) { const n = new Uint8Array(out.length * 2); n.set(out); out = n; }
      out[op++] = cur & 255;
      cur >>>= 8;
      shift -= 8;
    }
  };
  put(CLEAR);
  let ib = px[0];
  for (let i = 1; i < px.length; i++) {
    const k = px[i], key = (ib << 8) | k, hit = table.get(key);
    if (hit !== undefined) { ib = hit; continue; }
    put(ib);
    if (next === 4096) {
      put(CLEAR);
      table = new Map();
      size = MIN + 1;
      next = EOI + 1;
    } else {
      if (next >= 1 << size) size++;
      table.set(key, next++);
    }
    ib = k;
  }
  put(ib);
  put(EOI);
  if (shift > 0) {
    if (op >= out.length) { const n = new Uint8Array(out.length + 1); n.set(out); out = n; }
    out[op++] = cur & 255;
  }
  return out.subarray(0, op);
}

function slotGifFrame(cur, prev, delayCs) {
  const { W, H } = SLOT;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  if (prev) {
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        if (cur[row + x] !== prev[row + x]) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          y1 = y;
        }
      }
    }
  } else { x0 = 0; y0 = 0; x1 = W - 1; y1 = H - 1; }
  const unchanged = x1 < 0;
  if (unchanged) { x0 = 0; y0 = 0; x1 = 0; y1 = 0; }
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y0 + y) * W + x0 + x;
      px[y * w + x] = unchanged || (prev && cur[i] === prev[i]) ? 255 : cur[i]; // 255 = see-through: keeps the old pixel
    }
  }
  const lzw = slotLzw(px);
  const blocks = [];
  for (let i = 0; i < lzw.length; i += 255) {
    const n = Math.min(255, lzw.length - i);
    blocks.push(Buffer.from([n]), Buffer.from(lzw.subarray(i, i + n)));
  }
  return Buffer.concat([
    Buffer.from([0x21, 0xf9, 0x04, 0x05, delayCs & 255, delayCs >> 8, 255, 0]),
    Buffer.from([0x2c, x0 & 255, x0 >> 8, y0 & 255, y0 >> 8, w & 255, w >> 8, h & 255, h >> 8, 0, 8]),
    ...blocks,
    Buffer.from([0])
  ]);
}

// Draws the whole animation and returns it as a GIF buffer. It lets the bot breathe between frames.
async function makeSlotGif(plan) {
  const { W, H } = SLOT;
  const pal = getSlotPalette();
  const cv = createCanvas(W, H), ctx = cv.getContext('2d');
  const head = Buffer.alloc(13);
  head.write('GIF89a');
  head.writeUInt16LE(W, 6);
  head.writeUInt16LE(H, 8);
  head[10] = 0xf7; // global color table, 256 colors
  const parts = [head, Buffer.from(pal.palette)];

  let prev = null, cur = new Uint8Array(W * H);
  for (let f = 0; f < plan.frames; f++) {
    renderSlotFrame(ctx, plan, (f * SLOT.delayCs) / 100);
    slotIndexFrame(ctx.getImageData(0, 0, W, H).data, pal.lut, cur);
    parts.push(slotGifFrame(cur, prev, f === plan.frames - 1 ? 400 : SLOT.delayCs));
    [prev, cur] = [cur, prev ?? new Uint8Array(W * H)];
    if (f % 5 === 4) await new Promise((r) => setImmediate(r));
  }
  parts.push(Buffer.from([0x3b]));
  return { buffer: Buffer.concat(parts), durationMs: Math.round(plan.duration * 1000) };
}

// Only one animation is drawn at a time, so a busy server cannot freeze the bot
let slotQueue = Promise.resolve();
function slotRenderQueued(fn) {
  const run = slotQueue.then(fn);
  slotQueue = run.catch(() => {});
  return run;
}

// ----- The game -----
// Takes the bet. Returns { error } or { game }.
function cashSlotsStart(guildId, user, amount) {
  if (!validAmount(amount) || !Number.isSafeInteger(amount * SLOT_MULTIPLIER)) {
    return { error: '❌ The bet must be a whole number above 0.' };
  }
  const key = bjKey(guildId, user.id);
  if (slotActive.has(key)) return { error: '❌ Your slot machine is still spinning. Wait a moment.' };

  const balance = getCash(guildId, user.id);
  if (balance < amount) return { error: `❌ You only have ${fmtCash(balance)}.` };

  const acc = getAccount(guildId, user.id);
  acc.cash -= amount;
  saveCash();
  slotActive.add(key);
  return { game: { guildId, user, bet: amount } };
}

function slotsEmbed(game, state, result, hasGif) {
  const bet = fmtCash(game.bet);
  const embed = new EmbedBuilder()
    .setTitle(`🎰 ${CASH_ICON} Ghost Slots`)
    .setColor(CASH_COLOR)
    .setFooter({ text: `3 matching symbols pays ${SLOT_MULTIPLIER}x your bet` });

  if (state === 'warmup') return embed.setDescription(`🎰 Warming up the machine...\nYou bet ${bet}.`);
  if (state === 'spin') return embed.setDescription(`🎰 Spinning...\nYou bet ${bet}.`).setImage('attachment://slots.gif');

  const line = result.reels.map((i) => SLOT_EMOJI[i]).join('  |  ');
  const balance = fmtCash(getCash(game.guildId, game.user.id));
  embed
    .setColor(result.win ? 0x2ecc71 : 0xe74c3c)
    .setDescription(
      `${line}\n\n` +
        (result.win
          ? `🎉 **JACKPOT! Three in a row!** You bet ${bet} and got ${fmtCash(game.bet * SLOT_MULTIPLIER)} back (${SLOT_MULTIPLIER}x).`
          : `😢 **No match.** You bet ${bet} and lost it.`) +
        `\nBalance: ${balance}`
    );
  if (hasGif) embed.setImage('attachment://slots.gif');
  return embed;
}

// send(payload) must post the message and resolve to it (works for ! and / commands).
async function playSlots(send, game) {
  const key = bjKey(game.guildId, game.user.id);
  try {
    const result = slotSpin();

    let msg;
    try {
      msg = await send({ embeds: [slotsEmbed(game, 'warmup')] });
    } catch (err) {
      console.error('❌ Slots message failed:', err);
      getAccount(game.guildId, game.user.id).cash += game.bet; // give the bet back
      saveCash();
      return;
    }

    // Pay out now (the result is already decided), then show the animation
    if (result.win) {
      getAccount(game.guildId, game.user.id).cash += game.bet * SLOT_MULTIPLIER;
      saveCash();
    }

    let hasGif = false;
    try {
      const gif = await slotRenderQueued(() => makeSlotGif(slotPlan(result, game.bet)));
      if (gif.buffer.length > 7.5 * 1024 * 1024) throw new Error('animation is too big to upload');
      await msg.edit({
        embeds: [slotsEmbed(game, 'spin')],
        files: [new AttachmentBuilder(gif.buffer, { name: 'slots.gif' })]
      });
      hasGif = true;
      await sleep(gif.durationMs + 700); // let the animation finish before showing the result
    } catch (err) {
      console.error('❌ Slots animation failed:', err);
    }
    await msg.edit({ embeds: [slotsEmbed(game, 'done', result, hasGif)] }).catch((err) => console.error('❌ Slots result failed:', err));
  } finally {
    slotActive.delete(key);
  }
}

function cashLeaderboard(guildId) {
  const sorted = Object.entries(cashData[guildId] ?? {})
    .filter(([, acc]) => acc.cash > 0)
    .sort((a, b) => b[1].cash - a[1].cash)
    .slice(0, 10);

  if (sorted.length === 0) {
    return { content: 'No one has any Ghost cash yet. Use `` `gc daily` `` to claim some!' };
  }

  const medals = ['🥇', '🥈', '🥉'];
  const lines = sorted.map(([userId, acc], i) => {
    const place = medals[i] || `**${i + 1}.**`;
    return `${place} <@${userId}> — ${fmtCash(acc.cash)}`;
  });

  return {
    embeds: [
      new EmbedBuilder()
        .setTitle(`${CASH_ICON} Ghost Cash Leaderboard`)
        .setDescription(lines.join('\n'))
        .setColor(CASH_COLOR)
        .setFooter({ text: 'Top 10 by Ghost cash' })
    ]
  };
}


// ---------- Blackjack (!gc blackjack / !gc bj / /gcash blackjack) ----------
// The bet is taken when the game starts. Win = you get 2.5x your bet back,
// lose = the bet is gone, push (same total) = the bet is returned.
// Dealer draws until 17 or more. Games live in memory (a bot restart cancels a running game).
const BJ_MULTIPLIER = 2.5;
const BJ_SUITS = ['♠', '♥', '♦', '♣'];
const BJ_RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const bjActive = new Set(); // "guildId:userId" of players with a running game
const bjKey = (guildId, userId) => `${guildId}:${userId}`;

function bjNewDeck() {
  const deck = [];
  for (const suit of BJ_SUITS) for (const rank of BJ_RANKS) deck.push({ rank, suit });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function bjValue(hand) {
  let total = 0;
  let aces = 0;
  for (const { rank } of hand) {
    if (rank === 'A') {
      aces++;
      total += 11;
    } else if (['J', 'Q', 'K'].includes(rank)) {
      total += 10;
    } else {
      total += Number(rank);
    }
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return total;
}

const bjCard = (c) => `\`${c.rank}${c.suit}\``;
const bjHand = (hand) => hand.map(bjCard).join(' ');

// Takes the bet and deals the cards. Returns { error } or { game }.
function cashBlackjackStart(guildId, user, amount) {
  if (!validAmount(amount)) return { error: '❌ The bet must be a whole number above 0.' };
  if (bjActive.has(bjKey(guildId, user.id))) {
    return { error: '❌ You already have a blackjack game running. Finish it first.' };
  }

  const balance = getCash(guildId, user.id);
  if (balance < amount) return { error: `❌ You only have ${fmtCash(balance)}.` };

  const acc = getAccount(guildId, user.id);
  acc.cash -= amount; // bet is taken now, payout is added when the game ends
  saveCash();
  bjActive.add(bjKey(guildId, user.id));

  const deck = bjNewDeck();
  return {
    game: {
      guildId,
      user,
      bet: amount,
      deck,
      player: [deck.pop(), deck.pop()],
      dealer: [deck.pop(), deck.pop()]
    }
  };
}

// Dealer plays, the winner is decided and the payout is added. Returns { type, payout }.
function bjFinish(game) {
  const playerTotal = bjValue(game.player);
  if (playerTotal <= 21) {
    while (bjValue(game.dealer) < 17) game.dealer.push(game.deck.pop());
  }
  const dealerTotal = bjValue(game.dealer);

  let type;
  if (playerTotal > 21) type = 'bust';
  else if (dealerTotal > 21 || playerTotal > dealerTotal) type = 'win';
  else if (playerTotal === dealerTotal) type = 'push';
  else type = 'lose';

  let payout = 0;
  if (type === 'win') payout = Math.floor(game.bet * BJ_MULTIPLIER);
  if (type === 'push') payout = game.bet;

  if (payout > 0) {
    getAccount(game.guildId, game.user.id).cash += payout;
    saveCash();
  }
  return { type, payout };
}

function bjEmbed(game, outcome = null) {
  const dealerCards = outcome ? bjHand(game.dealer) : `${bjCard(game.dealer[0])} \`??\``;
  const dealerTotal = outcome ? bjValue(game.dealer) : bjValue([game.dealer[0]]);
  const playerTotal = bjValue(game.player);

  const embed = new EmbedBuilder()
    .setTitle('🃏 Blackjack')
    .setColor(CASH_COLOR)
    .addFields(
      { name: `Dealer (${dealerTotal})`, value: dealerCards },
      { name: `${game.user.displayName ?? game.user.username} (${playerTotal})`, value: bjHand(game.player) }
    );

  if (!outcome) {
    return embed.setFooter({
      text: `Bet: ${game.bet.toLocaleString('en-US')} • Win pays ${BJ_MULTIPLIER}x • Dealer stands on 17`
    });
  }

  const balance = fmtCash(getCash(game.guildId, game.user.id));
  const bet = fmtCash(game.bet);
  if (outcome.type === 'win') {
    embed
      .setColor(0x2ecc71)
      .setDescription(`🎉 **You won!** You bet ${bet} and got ${fmtCash(outcome.payout)} back.\nBalance: ${balance}`);
  } else if (outcome.type === 'push') {
    embed
      .setColor(0x95a5a6)
      .setDescription(`🤝 **Push.** Same total as the dealer, your ${bet} bet was returned.\nBalance: ${balance}`);
  } else {
    embed
      .setColor(0xe74c3c)
      .setDescription(
        `${outcome.type === 'bust' ? '💥 **Bust!**' : '😢 **You lost.**'} You lost your ${bet} bet.\nBalance: ${balance}`
      );
  }
  return embed;
}

const bjRow = (disabled = false) =>
  new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('bj_hit').setLabel('Hit').setStyle(ButtonStyle.Primary).setDisabled(disabled),
    new ButtonBuilder().setCustomId('bj_stand').setLabel('Stand').setStyle(ButtonStyle.Secondary).setDisabled(disabled)
  );

// send(payload) must post the message and resolve to it (works for ! commands and slash commands).
async function playBlackjack(send, game) {
  const key = bjKey(game.guildId, game.user.id);
  let finished = false;

  const finish = async (update) => {
    if (finished) return;
    finished = true;
    bjActive.delete(key);
    const outcome = bjFinish(game);
    await update({ embeds: [bjEmbed(game, outcome)], components: [] });
  };

  // 21 on the first two cards: settled straight away
  if (bjValue(game.player) === 21) {
    finished = true;
    bjActive.delete(key);
    const outcome = bjFinish(game);
    try {
      return await send({ embeds: [bjEmbed(game, outcome)] });
    } catch (err) {
      console.error('❌ Blackjack message failed:', err);
      return;
    }
  }

  let msg;
  try {
    msg = await send({ embeds: [bjEmbed(game)], components: [bjRow()] });
  } catch (err) {
    // The game could not be shown: give the bet back
    console.error('❌ Blackjack message failed:', err);
    finished = true;
    bjActive.delete(key);
    getAccount(game.guildId, game.user.id).cash += game.bet;
    saveCash();
    return;
  }

  const collector = msg.createMessageComponentCollector({ componentType: ComponentType.Button, idle: 60 * 1000 });

  collector.on('collect', async (i) => {
    try {
      if (i.user.id !== game.user.id) {
        return await i.reply(hidden('❌ This is not your game. Start your own with `` `gc bj [amount]` ``.'));
      }

      if (i.customId === 'bj_hit') {
        game.player.push(game.deck.pop());
        if (bjValue(game.player) >= 21) {
          const done = finish((p) => i.update(p));
          collector.stop('done');
          return await done;
        }
        return await i.update({ embeds: [bjEmbed(game)], components: [bjRow()] });
      }

      if (i.customId === 'bj_stand') {
        const done = finish((p) => i.update(p));
        collector.stop('done');
        return await done;
      }
    } catch (err) {
      console.error('❌ Blackjack button failed:', err);
    }
  });

  // No answer for 60 seconds: the game stands automatically
  collector.on('end', (_, reason) => {
    if (reason === 'done' || finished) return;
    finish((p) => msg.edit(p)).catch((err) => console.error('❌ Blackjack timeout failed:', err));
  });
}

const GCASH_USAGE = [
  '**Ghost Cash commands:**',
  '`` `gcash` `` — your balance (`` `gcash @user` `` for someone else)',
  '`` `gc daily` `` — claim 500 Ghost cash (resets 00:00 GMT+8)',
  '`` `gc send @user [amount]` `` — give cash to another member',
  '`` `gc lb` `` — leaderboard',
  '`` `gc cf [amount] [heads/tails]` `` — 50/50 coinflip, win and get 2x your bet',
  '`` `gc blackjack [amount]` `` (or `` `gc bj` ``) — win and get 2.5x your bet',
  '`` `gc slots [amount]` `` — spin the slot machine, 3 matching symbols pay 3x your bet'
].join('\n');

// ---------- Links (!link / /link) ----------
// Edit the fields below to change what the command shows.
function buildLinkEmbed() {
  return new EmbedBuilder()
    .setTitle('Shiroi Yūrei Information Table')
    .setColor(0xffffff)
    .addFields(
      { name: 'Tiktok account', value: '· https://www.tiktok.com/@shiroi.yurei_?_r=1&_t=ZT-9ByQkFZ3kVj' },
      {
        name: 'Gakuran private server',
        value: '· https://www.roblox.com/share?code=93695753b27dec4ab55025b1a2a7a0eb&type=Server'
      },
      { name: 'Kizuna ps', value: '· YKT FDU' },
      { name: 'Gakuran ps code', value: '· FS96D2' },
      { name: 'Shiroi Yūrei Website', value: '· https://leviathan.rorunao.workers.dev/' }
    );
}

// ---------- Help (one page per category, switch with the buttons) ----------
// Each command: cmd (a string or a list of strings), desc, and optionally prefix (the `-prefix version) and extra notes.
const HELP_PAGES = [
  {
    label: 'General',
    emoji: '📘',
    color: 0x3498db,
    subtitle: 'The basics, confessions and custom voice channels.',
    commands: [
      { cmd: '`/ping`', desc: 'Check if the bot is online.' },
      { cmd: '`/hello`', desc: 'The bot greets you.' },
      { cmd: '`/info`', desc: 'Shows info about the bot.' },
      {
        cmd: '`/snipe`',
        desc: 'Shows the messages that were **deleted in this channel in the last minute** (up to 5, newest first) with who wrote them, the text and any attachments.',
        prefix: 'snipe',
        note: 'Confession messages are never shown.'
      },
      {
        cmd: '`/av [user]`',
        desc: "Shows a member's avatar in full size with download links (PNG, JPG, WEBP, GIF). If they have a different **server avatar**, you can switch between the two.",
        prefix: 'av [@user]'
      },
      {
        cmd: '`/afk [reason]`',
        desc: 'Sets you as **AFK**. When someone mentions you, I tell them you are away and why, and **DM you** who pinged you, what they said and a link to the message (turn that off with `dm:False`). Send any message to come back and I will welcome you back.',
        prefix: 'afk [reason]'
      },
      { cmd: '`/link`', desc: 'Shows all the links and private servers.', prefix: 'link' },
      { cmd: '`/help`', desc: 'Shows this list of commands.', prefix: 'help' },
      {
        cmd: '`/confess message`',
        desc: 'Sends your message to the admins. If an admin approves it, it is posted **anonymously**. Admins can see who wrote it while reviewing.',
        prefix: 'confess [message]',
        note: 'The prefix version also deletes your original message (needs Manage Messages).'
      },
      {
        cmd: '`/dmconfess user message [server]`',
        desc: 'Sends an **anonymous message to a member\'s DM**. An admin must **approve** it first (it is logged in the confess log with the author), and then I DM it to them without saying who wrote it. I DM you the result.',
        note: 'Works in a DM with me too, so nobody sees you typing it. If we share more than one server, pick it with `server`.'
      },
      {
        cmd: '`/vc ...`',
        desc: 'Manage your **custom voice channel**. Join the **➕ Create VC** channel to get your own, and a button panel is posted in it. It deletes itself when everyone leaves.',
        note: 'Options: `panel` `name` `limit` `lock` `unlock` `hide` `unhide` `permit` `reject` `kick` `transfer` `claim` `info`'
      }
    ]
  },
  {
    label: 'Ranking',
    emoji: '🏆',
    color: 0xf1c40f,
    subtitle: 'Kill rankings for Hato and Ogarasu.',
    commands: [
      {
        cmd: '`/ranks list`',
        desc: 'Shows the top 10 members by kills, with buttons to switch between **Hato** and **Ogarasu**. Members with the same kills share the same place.',
        prefix: 'ranks'
      },
      {
        cmd: '`/ranks user member`',
        desc: "Shows a rank card with that member's profile picture, kills and rank number within their role.",
        prefix: 'ranks @user'
      },
      {
        cmd: '`/ranks war`',
        desc: 'Shows the **war log**: one war per page with the standing of every match (10 v 10, 7 v 7, 5 v 5...), overall score, win or lose, MVP and date. The newest war is page 1 and the oldest is the last page.',
        prefix: ['ranks war', 'ranks war overall'],
        note: 'Press the **📊 Overall** button (or use `/ranks war overall:True`) for a short summary: your **W-L record**, **win rate**, **W/L ratio**, most MVPs, and just the win/lose and MVP of every war.'
      }
    ]
  },
  {
    label: 'Ghost Cash',
    emoji: '👻',
    color: CASH_COLOR,
    subtitle: 'Earn Ghost cash, send it to friends and gamble it away.',
    commands: [
      { cmd: '`` `gcash [@user]` ``', desc: 'Shows your Ghost cash balance, or the balance of someone else.' },
      { cmd: '`` `gc daily` ``', desc: 'Claim **500** Ghost cash. Resets every 00:00 GMT+8.' },
      { cmd: '`` `gc send @user amount` ``', desc: 'Give Ghost cash to another member.' },
      { cmd: '`` `gc lb` ``', desc: 'Shows the Ghost cash leaderboard. Also works as `` `gcash leaderboard` ``.' },
      {
        cmd: '`` `gc cf amount [heads/tails]` ``',
        desc: '50/50 coinflip with an animation. Pick a side (default heads). Win and you get **2x** your bet, lose and it is gone.',
        note: 'Also works as `` `gc coinflip` ``.'
      },
      {
        cmd: '`` `gc bj amount` ``',
        desc: 'Beat the dealer with the **Hit / Stand** buttons. Win and you get **2.5x** your bet, lose and it is gone. A tie returns your bet.',
        note: 'Also works as `` `gc blackjack` ``.'
      },
      {
        cmd: '`` `gc slots amount` ``',
        desc: 'Spin the slot machine with an animated GIF. Get **3 matching symbols** and you win **3x** your bet, otherwise the bet is gone.',
        note: 'Also works as `` `gc slot` ``.'
      }
    ],
    footer: 'All of these also work as slash commands: `/gcash balance`, `daily`, `send`, `leaderboard`, `coinflip`, `blackjack` and `slots`.'
  },
  {
    label: 'Fun',
    emoji: '💘',
    color: 0xff69b4,
    subtitle: 'Ships, marriages and family trees.',
    commands: [
      {
        cmd: '`/ship user [other]`',
        desc: 'Ships two members and shows their **partner rate**. Leave out the second member to ship with yourself. Use the **Partner / Friendship** buttons to switch. The same pair always gets the same result.',
        prefix: 'ship @user [@user2]'
      },
      {
        cmd: '`/randomship [user]`',
        desc: 'Ships two random members, or one member you pick with a random one.',
        prefix: 'randomship [@user]'
      },
      {
        cmd: '`/marry user`',
        desc: 'Proposes to someone. They have 2 minutes to press **Yes!** or **No...**. You can only be married to one person, and married couples automatically share one family.',
        prefix: 'marry @user'
      },
      {
        cmd: '`/divorce`',
        desc: 'Asks your partner for a divorce. The marriage only ends if **they agree**. Step-children go back to their own parents; children you added through a family request stay.',
        prefix: 'divorce'
      },
      { cmd: '`/marriage [user]`', desc: 'Shows who someone is married to and since when.', prefix: 'marriage [@user]' },
      {
        cmd: '`/family tree [user]`',
        desc: "Shows the **whole family tree** as a clean picture with everyone's profile picture and name. No limits: up to 150 people, and big families are shrunk to fit.",
        prefix: 'family [@user]'
      },
      {
        cmd: '`/family manage`',
        desc: 'Your family at a glance (spouse, parents, children, siblings, family size) with a **tree button** and menus to **disown a child** or **run away from a parent**.',
        prefix: 'family manage'
      },
      {
        cmd: ['`/family adopt user`', '`/family addparent user`', '`/family addsibling user`'],
        desc: "Adds a child, parent or sibling. They must **accept**. A child has at most 2 parents, and a parent's spouse becomes a parent too. Siblings share a parent: whoever has no parents joins the other one's parents.",
        prefix: ['family adopt @user', 'family addparent @user', 'family addsibling @user'],
        note: '`/family addchild` still works and does the same as `/family adopt`.'
      },
      {
        cmd: ['`/family disown user`', '`/family runaway [parent]`'],
        desc: 'Removes a child (**disown**) or a parent (**run away**) **right away**, no permission needed, and shows the updated tree. If you have two parents, pick one with `parent`.',
        prefix: ['family disown @child', 'family runaway [@parent]']
      },
      {
        cmd: ['`/family remove user`', '`/family removesibling user`'],
        desc: 'Removes a parent or child (`remove`) or a brother or sister (`removesibling`) **right away**. A sibling leaves the parents you share, so you are not siblings anymore.',
        prefix: ['family remove @user', 'family removesibling @user']
      },
      {
        cmd: ['`/family children [user]`', '`/family parent [user]`', '`/family siblings [user]`'],
        desc: 'Lists the children, parents or siblings of you or another member, marking **step** and **half** relatives.',
        prefix: ['family children [@user]', 'family parent [@user]', 'family siblings [@user]']
      },
      {
        cmd: '`/family relationship user [other]`',
        desc: 'Shows **how two members are related** (parent, grandparent, sibling, aunt/uncle, cousin, in-law...) and the **path** between them through the family.',
        prefix: 'family relationship @user [@other]'
      }
    ]
  },
  {
    label: 'Admin only',
    emoji: '🛡️',
    color: 0xe74c3c,
    subtitle: 'Only admins can use these.',
    commands: [
      {
        cmd: '`/ranks addwar`',
        desc: 'Adds a war to the war log: the enemy clan, the **versus and standing of each match**, the MVP and their takedowns, an optional date (default: today) and an optional **caption** shown at the top of the war page. The war ID counts up by itself, and the overall score and win/lose are worked out for you.',
        note: 'Write each match like `10v10 2-0`. Use `match1` to `match5` for wars with more than one match (for example `10v10 2-0` and `5v5 2-1`), or just `7v7 1-0` for a single match.'
      },
      {
        cmd: '`/ranks deletewar war_id`',
        desc: 'Deletes a war from the war log using its **war ID** (shown at the bottom of each war page). IDs are never reused.'
      },
      { cmd: '`/akill user amount`', desc: 'Adds kills to a member.', prefix: 'akill @user [amount]' },
      { cmd: '`/rkill user amount`', desc: 'Removes kills from a member.', prefix: 'rkill @user [amount]' },
      {
        cmd: '`/setscrim`',
        desc: 'Posts a scrim announcement (GMT+8, live countdown, scrim ID) and pings the hato role 1 hour before.',
        prefix: 'setscrim [clan] [clan] [formats] [banned styles] [rules] [private server] [time]'
      },
      { cmd: '`/cancelscrim`', desc: 'Removes a scrim announcement by its scrim ID.', prefix: 'cancelscrim [scrimid]' },
      {
        cmd: '`/247 join [channel]`',
        desc: 'Makes the bot join a voice channel and **stay there 24/7**, for example to grind hours. It works in normal voice channels **and custom voice channels** (a custom channel will not delete itself while I am in it). It rejoins by itself if it is kicked, moved or the bot restarts. Leave the channel empty to use the one you are in.',
        note: 'Also: `/247 leave` turns it off and `/247 status` shows where it is staying. Needs the `@discordjs/voice` and `tweetnacl` packages.'
      },
      {
        cmd: '`/setvc`',
        desc: 'Sets up custom voice channels: pick the voice channel people join to get their own VC, or leave it empty and I create one. Use `disable` to turn it off.',
        note: 'I need **Manage Channels** and **Move Members**.'
      },
      {
        cmd: '`/sethp`',
        desc: 'Sets up a honeypot channel: anyone who chats there is DMed, kicked, and has their last 10 minutes of messages deleted.',
        prefix: ['sethp', 'sethp #channel', 'sethp off']
      },
      {
        cmd: '`/set confess toggle`',
        desc: 'Turns confessions on or off. When turning on you pick **one** channel, and `/confess` only works there (off by default).',
        prefix: ['set confess on #channel', 'set confess off']
      },
      {
        cmd: '`/set confess log`',
        desc: 'Creates the **private thread** where confessions are sent for approval (Approve / Decline buttons, with the author shown). Needed for confessions to work. Only admins (anyone with Manage Threads) and people added to it can see it.',
        prefix: 'set confess log [#channel|off]'
      },
      {
        cmd: '`/set mod log`',
        desc: "Creates a **private thread** that logs moderator actions: the bot's admin commands, honeypot kicks, and bans, kicks, timeouts and deleted messages done in Discord.",
        prefix: 'set mod log [#channel|off]'
      }
    ],
    footer: 'Bot **global admins** can use every admin command in every server.'
  },
  {
    label: 'Security',
    emoji: '🚨',
    color: 0xe74c3c,
    slashOnly: true,
    subtitle: 'Anti-nuke: raid, spam and nuke protection. Admins only.',
    commands: [
      {
        cmd: '`/antinuke panel`',
        desc: 'Opens the **control panel**: turn protection and the guards on or off, pick the sensitivity, the punishment and the alert channel, take a backup, or start panic mode and all clear, all with buttons and menus. Only you can see it.'
      },
      {
        cmd: ['`/antinuke on`', '`/antinuke off`'],
        desc: 'Turns protection on or off. It stops **raids** (lots of new accounts: invites paused, server locked down, raiders kicked), **spam raids** (the same message or tokens from many accounts: channel locked, spam deleted) and **nukes** (mass deleting, banning, kicking or creating by an account or a bot).'
      },
      { cmd: '`/antinuke status`', desc: 'Shows the sensitivity, punishment, guards, backup, locked channels, flagged accounts, quarantined bots and the trusted list.' },
      {
        cmd: '`/antinuke threshold level`',
        desc: 'Sensitivity: **low**, **medium**, **high** or **ultra**. Limits are checked over 15 seconds **and** over an hour, and the person gets a **warning** before they hit the limit.'
      },
      { cmd: '`/antinuke punishment type`', desc: 'What happens to a nuker: **strip** roles, **timeout**, **kick** or **ban**. Bots are always quarantined first.' },
      {
        cmd: ['`/antinuke trust user [action]`', '`/antinuke untrust user [action]`'],
        desc: 'Lets a member or **bot** do big changes. `action` limits it to channels, roles, bans, kicks, webhooks or adding bots (default: everything).'
      },
      {
        cmd: '`/antinuke guard feature enabled`',
        desc: '**bots:** kick bots added by someone who is not trusted. **webhooks:** delete webhooks made by someone who is not trusted.'
      },
      { cmd: '`/antinuke logs [channel]`', desc: "Sends every alert to a channel (also to the mod log and the owner's DM). Leave it empty to remove it." },
      {
        cmd: ['`/antinuke backup create`', '`/antinuke backup restore`', '`/antinuke backup info`', '`/antinuke backup delete`'],
        desc: 'Saves roles, channels and permissions (also automatically every 30 minutes). `restore` only brings back what is **missing**. After a nuke, deleted roles and channels come back from it by themselves.'
      },
      {
        cmd: ['`/antinuke panic`', '`/antinuke open [channel]`', '`/antinuke clear`'],
        desc: '`panic` locks the whole server by hand. `open` opens a channel that was locked for spam. `clear` means **everything is handled**: invites resume, the lockdown ends, locked channels open and the alarms reset.'
      }
    ]
  }
];

const HELP_SPACER = '\n\u200b\n'; // blank line with a little extra room between commands

function buildHelpPage(index) {
  const page = HELP_PAGES[index];
  const blocks = page.commands.map((c) => {
    const titles = (Array.isArray(c.cmd) ? c.cmd : [c.cmd]).map((t) => `**${t}**`).join('\n');
    const prefixes = c.prefix ? (Array.isArray(c.prefix) ? c.prefix : [c.prefix]) : [];
    let text = `${titles}\n${c.desc}`;
    if (prefixes.length) text += `\n*Prefix:* ${prefixes.map((p) => `\`\` \`${p}\` \`\``).join('  •  ')}`;
    if (c.note) text += `\n*${c.note}*`;
    return text;
  });
  const description =
    `${page.subtitle}\n${page.slashOnly ? 'These are slash commands (\`/\`).' : 'Every command works as a slash command (\`/\`) or with the \`\` \` \`\` prefix.'}` +
    `${HELP_SPACER}${blocks.join(HELP_SPACER)}` +
    (page.footer ? `${HELP_SPACER}${page.footer}` : '');
  return new EmbedBuilder()
    .setTitle(`📖 Syr Commands — ${page.label} ${page.emoji}`)
    .setDescription(description.slice(0, 4096))
    .setColor(page.color)
    .setFooter({ text: `Page ${index + 1}/${HELP_PAGES.length} • ${page.label}` });
}

function buildHelpRows(active, disabled = false) {
  const buttons = HELP_PAGES.map((page, i) =>
    new ButtonBuilder()
      .setCustomId(`help:${i}`)
      .setLabel(page.label)
      .setEmoji(page.emoji)
      .setStyle(i === active ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(disabled)
  );
  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5))); // max 5 buttons per row
  return rows;
}

// send(payload) must post the message and resolve to it (works for !help and /help).
async function sendHelp(send, userId) {
  let current = 0;
  const msg = await send({ embeds: [buildHelpPage(current)], components: buildHelpRows(current) });
  const collector = msg.createMessageComponentCollector({ componentType: ComponentType.Button, time: 2 * 60 * 1000 });

  collector.on('collect', async (i) => {
    try {
      if (i.user.id !== userId) {
        return await i.reply(hidden('❌ Only the person who opened this help can switch pages. Use `/help` for your own.'));
      }
      current = Number(i.customId.split(':')[1]);
      await i.update({ embeds: [buildHelpPage(current)], components: buildHelpRows(current) });
    } catch (err) {
      console.error('❌ Help button failed:', err);
    }
  });

  // Buttons stop working after 2 minutes, so grey them out
  collector.on('end', () => {
    msg.edit({ components: buildHelpRows(current, true) }).catch(() => {});
  });
}

// ---------- Slash command definitions ----------
// Shared by /set confess log and /set mod log
const logSubcommand = (s, description) =>
  s
    .setName('log')
    .setDescription(description)
    .addChannelOption((o) =>
      o
        .setName('channel')
        .setDescription('Channel to create the thread in (defaults to this channel)')
        .addChannelTypes(ChannelType.GuildText)
    )
    .addBooleanOption((o) => o.setName('disable').setDescription('Turn this log off'));

const slashCommands = [
  new SlashCommandBuilder().setName('ping').setDescription('Check if the bot is online'),
  new SlashCommandBuilder().setName('hello').setDescription('The bot greets you'),
  new SlashCommandBuilder().setName('info').setDescription('Shows info about the bot'),
  new SlashCommandBuilder().setName('help').setDescription('Shows all commands and how they work'),
  new SlashCommandBuilder().setName('link').setDescription('Show all the links and private servers'),
  new SlashCommandBuilder()
    .setName('ship')
    .setDescription('Ship two members and see their partner or friendship rate 💘')
    .addUserOption((o) => o.setName('user').setDescription('First member').setRequired(true))
    .addUserOption((o) => o.setName('other').setDescription('Second member (leave empty to ship with yourself)')),
  new SlashCommandBuilder()
    .setName('randomship')
    .setDescription('Ship two random members 🎲')
    .addUserOption((o) => o.setName('user').setDescription('Ship this member with a random one (leave empty for two random members)')),
  new SlashCommandBuilder()
    .setName('247')
    .setDescription('Keep the bot in a voice channel 24/7 (join and leave are admin only)')
    .addSubcommand((sub) =>
      sub
        .setName('join')
        .setDescription('Make the bot join a voice channel and stay there forever')
        .addChannelOption((o) => o.setName('channel').setDescription('Voice channel (default: the one you are in)').addChannelTypes(ChannelType.GuildVoice))
    )
    .addSubcommand((sub) => sub.setName('leave').setDescription('Make the bot leave and turn 24/7 mode off'))
    .addSubcommand((sub) => sub.setName('status').setDescription('Shows where the bot is staying 24/7')),
  new SlashCommandBuilder()
    .setName('av')
    .setDescription("Shows a member's avatar 🖼️")
    .addUserOption((o) => o.setName('user').setDescription('Member (default: you)')),
  new SlashCommandBuilder()
    .setName('afk')
    .setDescription('Set yourself as AFK 💤 (people who mention you are told, and you are welcomed back when you talk)')
    .addStringOption((o) => o.setName('reason').setDescription('Why you are away (optional)').setMaxLength(150))
    .addBooleanOption((o) => o.setName('dm').setDescription('DM me who mentions me and what they said (default: yes)')),
  new SlashCommandBuilder()
    .setName('family')
    .setDescription('Your family tree 🌳')
    .addSubcommand((sub) =>
      sub.setName('tree').setDescription('Show a family tree').addUserOption((o) => o.setName('user').setDescription('Member to show (default: you)'))
    )
    .addSubcommand((sub) =>
      sub
        .setName('addchild')
        .setDescription('Add someone as your child (they must accept)')
        .addUserOption((o) => o.setName('user').setDescription('Your new child').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName('addparent')
        .setDescription('Add someone as your parent (they must accept)')
        .addUserOption((o) => o.setName('user').setDescription('Your new parent').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName('addsibling')
        .setDescription('Add someone as your sibling (they must accept)')
        .addUserOption((o) => o.setName('user').setDescription('Your new brother or sister').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Remove a parent or child from your family')
        .addUserOption((o) => o.setName('user').setDescription('The parent or child to remove').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName('removesibling')
        .setDescription('Remove a sibling from your family')
        .addUserOption((o) => o.setName('user').setDescription('The brother or sister to remove').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub.setName('manage').setDescription('Your family at a glance, with menus to disown a child or run away from a parent')
    )
    .addSubcommand((sub) =>
      sub
        .setName('adopt')
        .setDescription('Adopt someone as your child (they must accept)')
        .addUserOption((o) => o.setName('user').setDescription('The member you want to adopt').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName('disown')
        .setDescription('Disown one of your children')
        .addUserOption((o) => o.setName('user').setDescription('The child you want to disown').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName('runaway')
        .setDescription('Run away from your parent')
        .addUserOption((o) => o.setName('parent').setDescription('The parent to run away from (optional if you have one parent)'))
    )
    .addSubcommand((sub) =>
      sub.setName('children').setDescription("View your children or another member's").addUserOption((o) => o.setName('user').setDescription('Member (default: you)'))
    )
    .addSubcommand((sub) =>
      sub.setName('parent').setDescription("View your parents or another member's").addUserOption((o) => o.setName('user').setDescription('Member (default: you)'))
    )
    .addSubcommand((sub) =>
      sub.setName('siblings').setDescription("View your siblings or another member's").addUserOption((o) => o.setName('user').setDescription('Member (default: you)'))
    )
    .addSubcommand((sub) =>
      sub
        .setName('relationship')
        .setDescription('See how two members are related (and the path between them)')
        .addUserOption((o) => o.setName('user').setDescription('The member to look up').setRequired(true))
        .addUserOption((o) => o.setName('other').setDescription('Compare with this member (default: you)'))
    ),
  new SlashCommandBuilder()
    .setName('marry')
    .setDescription('Propose to someone 💍')
    .addUserOption((o) => o.setName('user').setDescription('Who do you want to marry?').setRequired(true)),
  new SlashCommandBuilder().setName('divorce').setDescription('Ask for a divorce (your partner has to agree) 💔'),
  new SlashCommandBuilder()
    .setName('marriage')
    .setDescription('See who someone is married to')
    .addUserOption((o) => o.setName('user').setDescription('Member to check (default: you)')),
  new SlashCommandBuilder()
    .setName('antinuke')
    .setDescription('Protect the server from raids and nukes (admin only)')
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
    .addSubcommand((sub) => sub.setName('panel').setDescription('Open the control panel: change every anti-nuke setting with buttons and menus'))
    .addSubcommand((sub) => sub.setName('on').setDescription('Turn anti-nuke on'))
    .addSubcommand((sub) => sub.setName('off').setDescription('Turn anti-nuke off'))
    .addSubcommand((sub) => sub.setName('status').setDescription('Shows what anti-nuke is doing right now'))
    .addSubcommand((sub) =>
      sub
        .setName('open')
        .setDescription('Open a channel that anti-nuke locked because of spam')
        .addChannelOption((o) => o.setName('channel').setDescription('The locked channel (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum))
    )
    .addSubcommand((sub) => sub.setName('clear').setDescription('Everything is handled: open the server again (invites, lockdown, locked channels)'))
    .addSubcommand((sub) => sub.setName('panic').setDescription('Panic mode: lock the whole server right now (undo it with /antinuke clear)'))
    .addSubcommand((sub) =>
      sub
        .setName('threshold')
        .setDescription('How sensitive anti-nuke is (higher = reacts to smaller actions)')
        .addStringOption((o) =>
          o
            .setName('level')
            .setDescription('Sensitivity')
            .setRequired(true)
            .addChoices({ name: 'Low', value: 'low' }, { name: 'Medium (default)', value: 'medium' }, { name: 'High', value: 'high' }, { name: 'Ultra', value: 'ultra' })
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('punishment')
        .setDescription('What happens to an account that nukes (bots are always quarantined first)')
        .addStringOption((o) =>
          o
            .setName('type')
            .setDescription('Punishment')
            .setRequired(true)
            .addChoices({ name: 'Strip roles (default)', value: 'strip' }, { name: 'Strip roles + 28-day timeout', value: 'timeout' }, { name: 'Strip roles + kick', value: 'kick' }, { name: 'Strip roles + ban', value: 'ban' })
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('guard')
        .setDescription('Turn the bot guard or the webhook guard on or off')
        .addStringOption((o) =>
          o
            .setName('feature')
            .setDescription('Which guard')
            .setRequired(true)
            .addChoices({ name: 'Bots: kick bots added by someone who is not trusted', value: 'bots' }, { name: 'Webhooks: delete webhooks made by someone who is not trusted', value: 'webhooks' })
        )
        .addBooleanOption((o) => o.setName('enabled').setDescription('On or off').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName('logs')
        .setDescription('Channel where anti-nuke alerts are sent (leave empty to remove it)')
        .addChannelOption((o) => o.setName('channel').setDescription('Text channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    )
    .addSubcommand((sub) =>
      sub
        .setName('trust')
        .setDescription('Let a member or bot do big changes without anti-nuke acting')
        .addUserOption((o) => o.setName('user').setDescription('Member or bot').setRequired(true))
        .addStringOption((o) =>
          o
            .setName('action')
            .setDescription('Only trust them for this (default: everything)')
            .addChoices(
              { name: 'Everything', value: 'all' },
              { name: 'Channels', value: 'channels' },
              { name: 'Roles', value: 'roles' },
              { name: 'Bans', value: 'bans' },
              { name: 'Kicks', value: 'kicks' },
              { name: 'Webhooks', value: 'webhooks' },
              { name: 'Adding bots', value: 'bots' }
            )
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('untrust')
        .setDescription('Remove someone from the trusted list')
        .addUserOption((o) => o.setName('user').setDescription('Member or bot').setRequired(true))
        .addStringOption((o) =>
          o
            .setName('action')
            .setDescription('Only remove this (default: everything)')
            .addChoices(
              { name: 'Everything', value: 'all' },
              { name: 'Channels', value: 'channels' },
              { name: 'Roles', value: 'roles' },
              { name: 'Bans', value: 'bans' },
              { name: 'Kicks', value: 'kicks' },
              { name: 'Webhooks', value: 'webhooks' },
              { name: 'Adding bots', value: 'bots' }
            )
        )
    )
    .addSubcommandGroup((group) =>
      group
        .setName('backup')
        .setDescription('Save and restore roles, channels and permissions')
        .addSubcommand((sub) => sub.setName('create').setDescription('Save a backup of the roles and channels now'))
        .addSubcommand((sub) => sub.setName('restore').setDescription('Bring back every role and channel that is missing (nothing existing is touched)'))
        .addSubcommand((sub) => sub.setName('info').setDescription('Shows when the last backup was made'))
        .addSubcommand((sub) => sub.setName('delete').setDescription('Delete the saved backup'))
    ),
  new SlashCommandBuilder().setName('snipe').setDescription('Shows the messages deleted in this channel in the last minute'),
  new SlashCommandBuilder()
    .setName('dmconfess')
    .setDescription('Send an anonymous message to a member\'s DM (an admin approves it first)')
    .setDMPermission(true) // this is the one command that also works in DMs
    .addUserOption((o) => o.setName('user').setDescription('The member who will get the anonymous DM').setRequired(true))
    .addStringOption((o) => o.setName('message').setDescription('Your confession (sent anonymously if approved)').setRequired(true).setMaxLength(1000))
    .addStringOption((o) => o.setName('server').setDescription('Which server (only needed when you use this in a DM and we share more than one)').setAutocomplete(true)),
  new SlashCommandBuilder()
    .setName('confess')
    .setDescription('Confess a message anonymously')
    .addStringOption((o) =>
      o.setName('message').setDescription('Your confession (posted anonymously)').setRequired(true).setMaxLength(1000)
    ),
  new SlashCommandBuilder()
    .setName('set')
    .setDescription('Set up bot features (admin only)')
    .addSubcommandGroup((g) =>
      g
        .setName('confess')
        .setDescription('Confession settings')
        .addSubcommand((s) => logSubcommand(s, 'Create a private thread that logs who sent each confession'))
        .addSubcommand((s) =>
          s
            .setName('toggle')
            .setDescription('Turn confessions on (in one channel) or off')
            .addBooleanOption((o) => o.setName('enabled').setDescription('True = on, False = off').setRequired(true))
            .addChannelOption((o) =>
              o
                .setName('channel')
                .setDescription('The only channel confessions will work in (needed when turning on)')
                .addChannelTypes(ChannelType.GuildText)
            )
        )
    )
    .addSubcommandGroup((g) =>
      g
        .setName('mod')
        .setDescription('Moderation settings')
        .addSubcommand((s) => logSubcommand(s, 'Create a private thread that logs moderator actions'))
    )
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
  new SlashCommandBuilder()
    .setName('gcash')
    .setDescription('Ghost cash: balance, daily, send, leaderboard, coinflip, blackjack and slots')
    .addSubcommand((s) =>
      s
        .setName('balance')
        .setDescription('Show your Ghost cash balance')
        .addUserOption((o) => o.setName('user').setDescription('Check another member instead'))
    )
    .addSubcommand((s) => s.setName('daily').setDescription('Claim your daily 500 Ghost cash (resets 00:00 GMT+8)'))
    .addSubcommand((s) =>
      s
        .setName('send')
        .setDescription('Give Ghost cash to another member')
        .addUserOption((o) => o.setName('user').setDescription('Who gets the cash').setRequired(true))
        .addIntegerOption((o) =>
          o.setName('amount').setDescription('How much to send').setMinValue(1).setRequired(true)
        )
    )
    .addSubcommand((s) => s.setName('leaderboard').setDescription('Show the Ghost cash leaderboard'))
    .addSubcommand((s) =>
      s
        .setName('coinflip')
        .setDescription('Bet Ghost cash: win and you get 2x your bet')
        .addIntegerOption((o) =>
          o.setName('amount').setDescription('How much to bet').setMinValue(1).setRequired(true)
        )
        .addStringOption((o) =>
          o
            .setName('side')
            .setDescription('Heads or tails (default heads)')
            .addChoices({ name: 'Heads', value: 'heads' }, { name: 'Tails', value: 'tails' })
        )
    )
    .addSubcommand((s) =>
      s
        .setName('blackjack')
        .setDescription('Play blackjack: win and you get 2.5x your bet')
        .addIntegerOption((o) =>
          o.setName('amount').setDescription('How much to bet').setMinValue(1).setRequired(true)
        )
    )
    .addSubcommand((s) =>
      s
        .setName('slots')
        .setDescription('Spin the slot machine: 3 matching symbols pay 3x your bet')
        .addIntegerOption((o) =>
          o.setName('amount').setDescription('How much to bet').setMinValue(1).setRequired(true)
        )
    ),
  new SlashCommandBuilder()
    .setName('ranks')
    .setDescription('Rankings, rank cards and the war log')
    .addSubcommand((s) => s.setName('list').setDescription('Shows the top 10 Hato and Ogarasu members by kills'))
    .addSubcommand((s) =>
      s
        .setName('user')
        .setDescription("Shows a member's rank card")
        .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
    )
    .addSubcommand((s) =>
      s
        .setName('war')
        .setDescription('Shows the war log (newest war first, one war per page)')
        .addBooleanOption((o) => o.setName('overall').setDescription('Show the overall summary (W-L, win rate, MVPs) instead'))
    )
    .addSubcommand((s) =>
      s
        .setName('addwar')
        .setDescription('Adds a war to the war log (admin only)')
        .addStringOption((o) => o.setName('enemy').setDescription('Enemy clan name').setRequired(true).setMaxLength(50))
        .addStringOption((o) => o.setName('match1').setDescription('Versus and standing, like: 10v10 2-0  (or 7v7 1-0, 5v5 2-3)').setRequired(true).setMaxLength(30))
        .addUserOption((o) => o.setName('mvp').setDescription('MVP player').setRequired(true))
        .addIntegerOption((o) => o.setName('takedowns').setDescription("The MVP's takedowns").setRequired(true).setMinValue(0).setMaxValue(9999))
        .addStringOption((o) => o.setName('match2').setDescription('Second match if there was one, like: 5v5 2-1').setMaxLength(30))
        .addStringOption((o) => o.setName('match3').setDescription('Third match if there was one, like: 3v3 1-0').setMaxLength(30))
        .addStringOption((o) => o.setName('match4').setDescription('Fourth match if there was one').setMaxLength(30))
        .addStringOption((o) => o.setName('match5').setDescription('Fifth match if there was one').setMaxLength(30))
        .addStringOption((o) => o.setName('date').setDescription('Date of the war (default: today)').setMaxLength(40))
        .addStringOption((o) => o.setName('caption').setDescription('Optional note shown on the war page').setMaxLength(300))
    )
    .addSubcommand((s) =>
      s
        .setName('deletewar')
        .setDescription('Deletes a war from the war log by its war ID (admin only)')
        .addIntegerOption((o) => o.setName('war_id').setDescription('The war ID shown on the war page').setRequired(true).setMinValue(1))
    ),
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
    ),
  new SlashCommandBuilder()
    .setName('sethp')
    .setDescription('Set up a honeypot channel that kicks anyone who chats in it (admin only)')
    .addChannelOption((o) =>
      o
        .setName('channel')
        .setDescription('The honeypot channel (defaults to this channel)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    )
    .addBooleanOption((o) => o.setName('disable').setDescription('Turn the honeypot off'))
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
  new SlashCommandBuilder()
    .setName('setvc')
    .setDescription('Set up the "join to create" custom voice channel (admin only)')
    .addChannelOption((o) =>
      o
        .setName('channel')
        .setDescription('Voice channel people join to get their own VC (leave empty to create one for you)')
        .addChannelTypes(ChannelType.GuildVoice)
    )
    .addBooleanOption((o) => o.setName('disable').setDescription('Turn custom voice channels off'))
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
  new SlashCommandBuilder()
    .setName('vc')
    .setDescription('Manage your custom voice channel (you must be in it)')
    .addSubcommand((s) => s.setName('panel').setDescription('Post the control panel with buttons in your channel'))
    .addSubcommand((s) =>
      s
        .setName('name')
        .setDescription('Rename your channel')
        .addStringOption((o) => o.setName('name').setDescription('New name').setRequired(true).setMaxLength(100))
    )
    .addSubcommand((s) =>
      s
        .setName('limit')
        .setDescription('Set how many people can join (0 = no limit)')
        .addIntegerOption((o) => o.setName('amount').setDescription('0 to 99').setRequired(true).setMinValue(0).setMaxValue(99))
    )
    .addSubcommand((s) => s.setName('lock').setDescription('Stop new people from joining'))
    .addSubcommand((s) => s.setName('unlock').setDescription('Let everyone join again'))
    .addSubcommand((s) => s.setName('hide').setDescription('Hide your channel from everyone else'))
    .addSubcommand((s) => s.setName('unhide').setDescription('Make your channel visible again'))
    .addSubcommand((s) =>
      s.setName('permit').setDescription('Let a member join even when locked or hidden').addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName('reject').setDescription('Block a member from your channel').addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName('kick').setDescription('Remove a member from your channel').addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName('transfer').setDescription('Give your channel to another member in it').addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
    )
    .addSubcommand((s) => s.setName('claim').setDescription('Take over the channel if the owner left'))
    .addSubcommand((s) => s.setName('info').setDescription('Shows who owns the channel and its settings'))
].map((c) => c.toJSON());

async function registerSlashCommands() {
  try {
    if (process.env.GUILD_ID) {
      // Commands that must work in DMs (like /dmconfess) can only be global, the rest stay instant for your server
      const globalOnly = new Set(['dmconfess']);
      const done = await client.application.commands.set(
        slashCommands.filter((c) => !globalOnly.has(c.name)),
        process.env.GUILD_ID
      );
      await client.application.commands.set(slashCommands.filter((c) => globalOnly.has(c.name)));
      console.log('✅ Slash commands registered for your server (and /dmconfess globally so it works in DMs).');
      console.log(`   ${[...done.values()].map((c) => '/' + c.name).join(', ')}, /dmconfess`);
    } else {
      const done = await client.application.commands.set(slashCommands);
      console.log('✅ Slash commands registered globally (can take a while to appear).');
      console.log(`   ${[...done.values()].map((c) => '/' + c.name).join(', ')}`);
    }
  } catch (err) {
    console.error('❌ Failed to register slash commands:', err);
  }
}

const hidden = (content) => ({ content, flags: MessageFlags.Ephemeral });

client.once(Events.ClientReady, (readyClient) => {
  console.log(`✅ Bot is online! Logged in as ${readyClient.user.tag}`);
  registerSlashCommands();
  cleanupCustomVcs();
  startVc247(); // rejoin the 24/7 voice channels
  checkScrimReminders();
  setInterval(checkScrimReminders, 30 * 1000);
});

// ---------- Slash commands ----------
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    // Autocomplete: list active scrims for /cancelscrim
    if (interaction.isAutocomplete()) {
      // /dmconfess server: the servers we share where confessions are on
      if (interaction.commandName === 'dmconfess') {
        const typed = String(interaction.options.getFocused()).toLowerCase();
        const guilds = await dmConfessGuilds(interaction.user, interaction.options.get('user')?.value);
        return interaction.respond(
          guilds
            .filter((g) => g.name.toLowerCase().includes(typed))
            .slice(0, 25)
            .map((g) => ({ name: g.name.slice(0, 100), value: g.id }))
        );
      }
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

    // Partner / Friendship buttons under /ship (anyone can switch; works on old messages too)
    if (interaction.isButton() && interaction.customId.startsWith('sh:') && interaction.inGuild()) {
      try {
        await interaction.deferUpdate();
        const [, type, idA, idB] = interaction.customId.split(':');
        return await interaction.editReply(await buildShipPayload(interaction.guild, idA, idB, type));
      } catch (err) {
        console.error('❌ Ship button failed:', err);
        return;
      }
    }

    // Hato / Ogarasu buttons under the ranking (anyone can switch; works on old messages too)
    // /av: switch between the global and the server avatar
    if (interaction.isButton() && interaction.customId.startsWith('av:') && interaction.inGuild()) {
      try {
        const [, mode, userId] = interaction.customId.split(':');
        const user = await interaction.client.users.fetch(userId);
        const member = await interaction.guild.members.fetch(userId).catch(() => null);
        return await interaction.update(buildAvatarPayload(user, member, mode));
      } catch (err) {
        console.error('❌ Avatar button failed:', err);
        return;
      }
    }

    // /antinuke panel: buttons and menus
    if ((interaction.isButton() || interaction.isStringSelectMenu() || interaction.isChannelSelectMenu()) && interaction.customId.startsWith('anp:') && interaction.inGuild()) {
      return handleAntiNukePanel(interaction);
    }

    // /family manage panel: buttons and menus
    if ((interaction.isButton() || interaction.isStringSelectMenu()) && interaction.customId.startsWith('fm:') && interaction.inGuild()) {
      return handleFamilyManage(interaction);
    }

    if (interaction.isButton() && interaction.customId.startsWith('wov:') && interaction.inGuild()) {
      try {
        const [, kind, pageText] = interaction.customId.split(':');
        const page = kind === 'log' ? buildWarPage(interaction.guildId, 0) : buildWarOverview(interaction.guildId, Number(pageText) || 0);
        if (!page) return interaction.deferUpdate();
        return await interaction.update(page);
      } catch (err) {
        console.error('❌ War overview button failed:', err);
        return;
      }
    }

    if (interaction.isButton() && interaction.customId.startsWith('war:') && interaction.inGuild()) {
      try {
        const warId = Number(interaction.customId.split(':')[2]);
        const index = sortedWars(interaction.guildId).findIndex((w) => w.id === warId);
        const page = buildWarPage(interaction.guildId, index === -1 ? 0 : index);
        if (!page) return interaction.deferUpdate();
        return await interaction.update(page);
      } catch (err) {
        console.error('❌ War page button failed:', err);
        return;
      }
    }

    if (interaction.isButton() && interaction.customId.startsWith('rk:') && interaction.inGuild()) {
      try {
        await interaction.deferUpdate();
        const key = interaction.customId.slice(3);
        const embed = await buildRanksEmbed(interaction.guild, key);
        if (!embed) return;
        return await interaction.editReply({ embeds: [embed], components: [buildRankButtons(key)] });
      } catch (err) {
        console.error('❌ Rank button failed:', err);
        return;
      }
    }

    if (interaction.isButton() && interaction.customId.startsWith('cfs:')) {
      return handleConfessionReview(interaction);
    }

    // Custom voice channel panel: buttons, member pickers and pop-ups
    if ((interaction.isButton() || interaction.isUserSelectMenu() || interaction.isModalSubmit()) && /^vc[mu]?:/.test(interaction.customId)) {
      return handleCustomVcInteraction(interaction);
    }

    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === 'dmconfess') return handleDmConfess(interaction); // works in DMs and in servers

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

      case 'confess': {
        const blocked = confessBlockReason(interaction.guildId, interaction.channelId);
        if (blocked) return interaction.reply(hidden(blocked));
        const text = interaction.options.getString('message', true).trim();
        const result = await submitConfession(interaction.guild, interaction.user, interaction.channel, text);
        if (result.error) return interaction.reply(hidden(result.error));
        return interaction.reply(hidden('✅ Your confession was sent to the admins for review. If it is approved it will be posted anonymously.'));
      }

      case 'help':
        return sendHelp(async (payload) => {
          await interaction.reply(payload);
          return interaction.fetchReply();
        }, interaction.user.id);

      case 'ship': {
        await interaction.deferReply();
        const idA = interaction.options.getUser('user', true).id;
        const idB = interaction.options.getUser('other')?.id ?? interaction.user.id;
        return interaction.editReply(await buildShipPayload(interaction.guild, idA, idB, 'p'));
      }

      case 'marry': {
        const target = interaction.options.getUser('user', true);
        const problem = proposalError(interaction.guild, interaction.user, target);
        if (problem) return interaction.reply(hidden(problem));
        return runProposal(
          async (payload) => {
            await interaction.reply(payload);
            return interaction.fetchReply();
          },
          interaction.guild,
          interaction.user,
          target
        );
      }

      case 'divorce': {
        const problem = divorceError(interaction.guild, interaction.user);
        if (problem) return interaction.reply(hidden(problem));
        return startDivorce(
          async (payload) => {
            await interaction.reply(payload);
            return interaction.fetchReply();
          },
          interaction.guild,
          interaction.user
        );
      }

      case 'randomship': {
        await interaction.deferReply();
        const result = await buildRandomShipPayload(interaction.guild, interaction.options.getUser('user')?.id);
        if (result.error) return interaction.editReply(result.error);
        return interaction.editReply(result);
      }

      case 'family': {
        const sub = interaction.options.getSubcommand();
        const target = interaction.options.getUser('user');

        if (sub === 'tree') {
          await interaction.deferReply();
          const payload = await buildFamilyTreePayload(interaction.guild, target ?? interaction.user);
          return interaction.editReply({ ...payload, allowedMentions: { parse: [] } });
        }
        if (sub === 'removesibling') {
          const problem = siblingRemoveError(interaction.guild, interaction.user, target);
          if (problem) return interaction.reply(hidden(problem));
          await interaction.deferReply();
          return startSiblingRemoval(
            (payload) => interaction.editReply(payload),
            interaction.guild,
            interaction.user,
            target
          );
        }
        if (sub === 'remove') {
          const problem = familyRemoveError(interaction.guild, interaction.user, target);
          if (problem) return interaction.reply(hidden(problem));
          await interaction.deferReply();
          return startFamilyRemoval(
            (payload) => interaction.editReply(payload),
            interaction.guild,
            interaction.user,
            target
          );
        }

        if (sub === 'manage') {
          await interaction.deferReply();
          return interaction.editReply(await buildFamilyManagePayload(interaction.guild, interaction.user));
        }
        if (sub === 'children' || sub === 'parent' || sub === 'siblings') {
          return interaction.reply({ embeds: [buildFamilyListEmbed(interaction.guild, target ?? interaction.user, sub)], allowedMentions: { parse: [] } });
        }
        if (sub === 'relationship') {
          const other = interaction.options.getUser('other') ?? interaction.user;
          return interaction.reply({ embeds: [buildRelationshipEmbed(interaction.guild, other, interaction.options.getUser('user', true))], allowedMentions: { parse: [] } });
        }
        if (sub === 'disown') {
          const problem = disownError(interaction.guild, interaction.user, target);
          if (problem) return interaction.reply(hidden(problem));
          await interaction.deferReply();
          return startFamilyRemoval((payload) => interaction.editReply(payload), interaction.guild, interaction.user, target);
        }
        if (sub === 'runaway') {
          const plan = runawayPlan(interaction.guild, interaction.user, interaction.options.getUser('parent'));
          if (plan.error) return interaction.reply({ ...hidden(plan.error), allowedMentions: { parse: [] } });
          await interaction.deferReply();
          return startFamilyRemoval((payload) => interaction.editReply(payload), interaction.guild, interaction.user, { id: plan.parentId });
        }

        const role = sub === 'addchild' || sub === 'adopt' ? 'child' : sub === 'addsibling' ? 'sibling' : 'parent';
        const problem = familyRequestError(interaction.guild, interaction.user, target, role);
        if (problem) return interaction.reply(hidden(problem));
        return startFamilyRequest(
          async (payload) => {
            await interaction.reply(payload);
            return interaction.fetchReply();
          },
          interaction.guild,
          interaction.user,
          target,
          role
        );
      }

      case 'antinuke':
        return handleAntiNukeCommand(interaction);

      case 'snipe': {
        const payload = buildSnipePayload(interaction.channelId);
        if (!payload) return interaction.reply(hidden('🫥 Nothing was deleted in this channel in the last minute.'));
        return interaction.reply(payload);
      }

      case '247':
        return handleVc247Command(interaction);

      case 'av': {
        const user = interaction.options.getUser('user') ?? interaction.user;
        const member = interaction.options.getMember('user') ?? (user.id === interaction.user.id ? interaction.member : null);
        return interaction.reply(buildAvatarPayload(user, member));
      }

      case 'afk': {
        const dm = interaction.options.getBoolean('dm') ?? true;
        const reason = setAfk(interaction.guildId, interaction.user.id, interaction.options.getString('reason'), dm);
        return interaction.reply({
          embeds: [afkSetEmbed(interaction.user, interaction.member?.displayName ?? interaction.user.username, reason, dm)],
          allowedMentions: { parse: [] }
        });
      }

      case 'marriage': {
        const user = interaction.options.getUser('user') ?? interaction.user;
        return interaction.reply({ embeds: [buildMarriageEmbed(interaction.guild, user)], allowedMentions: { parse: [] } });
      }

      case 'link':
        return interaction.reply({ embeds: [buildLinkEmbed()] });

      case 'ranks': {
        const rankSub = interaction.options.getSubcommand();

        if (rankSub === 'war') {
          const page = interaction.options.getBoolean('overall') ? buildWarOverview(interaction.guildId, 0) : buildWarPage(interaction.guildId, 0);
          if (!page) return interaction.reply(hidden('📭 There are no wars in the war log yet. An admin can add one with `/ranks addwar`.'));
          return interaction.reply(page);
        }

        if (rankSub === 'deletewar') {
          if (!isAdmin(interaction.member)) return interaction.reply(hidden('❌ Only admins can delete wars.'));
          const warId = interaction.options.getInteger('war_id', true);
          const war = deleteWar(interaction.guildId, warId);
          if (!war) return interaction.reply(hidden(`❌ I could not find a war with ID **#${warId}**. Check the war ID at the bottom of the war page.`));
          logMod(interaction.guild, interaction.user, 'War deleted', `Deleted war **#${war.id}** against **${war.enemy}**.`);
          return interaction.reply(`🗑️ War **#${war.id}** against **${war.enemy}** was deleted from the war log.`);
        }

        if (rankSub === 'addwar') {
          if (!isAdmin(interaction.member)) return interaction.reply(hidden('❌ Only admins can add wars.'));
          const mvp = interaction.options.getUser('mvp', true);
          if (mvp.bot) return interaction.reply(hidden('❌ The MVP must be a real member, not a bot.'));
          const enemy = interaction.options.getString('enemy', true).trim();
          if (!enemy) return interaction.reply(hidden('❌ Give the enemy clan a name.'));
          const matches = [];
          for (let n = 1; n <= 5; n++) {
            const text = interaction.options.getString(`match${n}`);
            if (!text) continue;
            const match = parseWarMatch(text);
            if (!match) {
              return interaction.reply(
                hidden(`❌ I could not read **match${n}** (\`${text}\`). Write the versus and the standing like \`10v10 2-0\`, \`7v7 1-0\` or \`5v5 2-3\`.`)
              );
            }
            matches.push(match);
          }
          const war = addWar(interaction.guildId, {
            enemy,
            matches,
            mvpId: mvp.id,
            takedowns: interaction.options.getInteger('takedowns', true),
            date: interaction.options.getString('date')?.trim() || todayText(),
            caption: interaction.options.getString('caption')?.trim() || null,
            addedBy: interaction.user.id
          });
          logMod(interaction.guild, interaction.user, 'War added', `Added war **#${war.id}** against **${war.enemy}**.`);
          const page = buildWarPage(interaction.guildId, 0, false); // the new war is always the newest (page 1)
          return interaction.reply({ content: `✅ War **#${war.id}** was added to the war log.`, ...page });
        }

        const target = rankSub === 'user' ? interaction.options.getUser('user', true) : null;
        if (target) {
          if (target.bot) return interaction.reply(hidden('❌ Bots are not on the ranking.'));
          await interaction.deferReply();
          const member = interaction.options.getMember('user');
          const card = await buildRankCard(interaction.guild, target, member?.displayName ?? target.username);
          return interaction.editReply({ files: [card] });
        }

        await interaction.deferReply(); // looking up everyone's roles can take a few seconds
        const embed = await buildRanksEmbed(interaction.guild);
        if (!embed) return interaction.editReply('No one is on the ranking yet.');
        return interaction.editReply({ embeds: [embed], components: [buildRankButtons()] });
      }

      case 'gcash': {
        const sub = interaction.options.getSubcommand();
        const gid = interaction.guildId;
        let result;

        if (sub === 'coinflip') {
          const start = cashCoinflipStart(
            gid,
            interaction.user,
            interaction.options.getInteger('amount', true),
            interaction.options.getString('side') ?? 'heads'
          );
          if (start.error) return interaction.reply(hidden(start.error));
          return playCoinflip(async (payload) => {
            await interaction.reply(payload);
            return interaction.fetchReply();
          }, start.game);
        }

        if (sub === 'slots') {
          const start = cashSlotsStart(gid, interaction.user, interaction.options.getInteger('amount', true));
          if (start.error) return interaction.reply(hidden(start.error));
          return playSlots(async (payload) => {
            await interaction.reply(payload);
            return interaction.fetchReply();
          }, start.game);
        }

        if (sub === 'blackjack') {
          const start = cashBlackjackStart(gid, interaction.user, interaction.options.getInteger('amount', true));
          if (start.error) return interaction.reply(hidden(start.error));
          return playBlackjack(async (payload) => {
            await interaction.reply(payload);
            return interaction.fetchReply();
          }, start.game);
        }

        if (sub === 'balance') {
          result = cashBalance(gid, interaction.options.getUser('user') ?? interaction.user);
        } else if (sub === 'daily') {
          result = cashDaily(gid, interaction.user);
        } else if (sub === 'send') {
          result = cashSend(
            gid,
            interaction.user,
            interaction.options.getUser('user', true),
            interaction.options.getInteger('amount', true)
          );
        } else if (sub === 'leaderboard') {
          result = cashLeaderboard(gid);
        }

        if (!result) return;
        if (result.error) return interaction.reply(hidden(result.error));
        return interaction.reply(result);
      }

      case 'set': {
        if (!isAdmin(interaction.member)) {
          return interaction.reply(hidden('❌ Only admins can use this command.'));
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (interaction.options.getSubcommand() === 'toggle') {
          return interaction.editReply(
            await setConfessEnabled(
              interaction.guild,
              interaction.options.getBoolean('enabled', true),
              interaction.options.getChannel('channel'),
              interaction.user
            )
          );
        }

        const kind = interaction.options.getSubcommandGroup(); // 'confess' or 'mod'
        if (interaction.options.getBoolean('disable')) {
          return interaction.editReply(await disableLog(interaction.guild, kind, interaction.user));
        }
        const channel = interaction.options.getChannel('channel') ?? interaction.channel;
        const result = await setupLogThread(interaction.guild, channel, kind, interaction.user);
        return interaction.editReply(result.text);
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
          logMod(interaction.guild, interaction.user, 'Kills added', `Added **${amount}** kills to ${userLabel(target)}. Total: **${total}**`);
          return interaction.reply(`✅ Added **${amount}** kills to ${target}. Total: **${total}**`);
        }
        const { removed, total } = removeKills(interaction.guildId, target.id, amount);
        logMod(interaction.guild, interaction.user, 'Kills removed', `Removed **${removed}** kills from ${userLabel(target)}. Total: **${total}**`);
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
        logMod(
          interaction.guild,
          interaction.user,
          'Scrim posted',
          `Scrim **#${result.id}** (${getGuildScrims(interaction.guildId).scrims[result.id]?.title ?? 'unknown'}) posted in <#${interaction.channelId}>.`
        );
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
        logMod(interaction.guild, interaction.user, 'Scrim cancelled', `Scrim **#${id}** (${scrim.title}) was cancelled and its announcement removed.`);
        return interaction.editReply(`✅ Scrim **#${id}** (${scrim.title}) cancelled and its announcement removed.`);
      }

      case 'sethp': {
        if (!isAdmin(interaction.member)) {
          return interaction.reply(hidden('❌ Only admins can use this command.'));
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (interaction.options.getBoolean('disable')) {
          const off = disableHoneypot(interaction.guildId);
          if (off.startsWith('✅')) logMod(interaction.guild, interaction.user, 'Honeypot disabled', 'The honeypot channel was turned off.');
          return interaction.editReply(off);
        }
        const channel = interaction.options.getChannel('channel') ?? interaction.channel;
        const on = await setupHoneypot(interaction.guild, channel);
        if (on.startsWith('✅')) logMod(interaction.guild, interaction.user, 'Honeypot enabled', `Honeypot set to <#${channel.id}>.`);
        return interaction.editReply(on);
      }

      case 'setvc': {
        if (!isAdmin(interaction.member)) {
          return interaction.reply(hidden('❌ Only admins can use this command.'));
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (interaction.options.getBoolean('disable')) {
          getCvc(interaction.guildId).creatorId = null;
          saveCustomVc();
          logMod(interaction.guild, interaction.user, 'Custom voice channels disabled', 'The "Create VC" channel was turned off.');
          return interaction.editReply('✅ Custom voice channels are off. Existing ones delete themselves when empty.');
        }
        const result = await setupCustomVc(interaction.guild, interaction.options.getChannel('channel'));
        if (result.error) return interaction.editReply(result.error);
        logMod(interaction.guild, interaction.user, 'Custom voice channels enabled', `Join-to-create channel set to <#${result.creator.id}>.`);
        return interaction.editReply(`✅ Done! Anyone who joins <#${result.creator.id}> now gets their own voice channel with a control panel.`);
      }

      case 'vc': {
        const sub = interaction.options.getSubcommand();
        const channel = interaction.member.voice?.channel;
        if (!channel) return interaction.reply(hidden('❌ Join your custom voice channel first.'));
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (sub === 'panel') {
          const problem = cvcOwnerError(interaction.guild, channel, interaction.user.id);
          if (problem) return interaction.editReply(problem);
          await sendCvcPanel(channel, interaction.user.id);
          return interaction.editReply(`✅ Control panel posted in <#${channel.id}>.`);
        }
        const arg =
          sub === 'name' ? interaction.options.getString('name', true)
          : sub === 'limit' ? interaction.options.getInteger('amount', true)
          : ['permit', 'reject', 'kick', 'transfer'].includes(sub) ? interaction.options.getUser('user', true).id
          : undefined;
        const text = await cvcRun(interaction.guild, channel, interaction.user.id, sub, arg);
        return interaction.editReply({ content: text, allowedMentions: { parse: [] } });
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

// ---------- War log (/ranks war, /ranks addwar) ----------
const WARS_FILE = path.join(__dirname, 'wars.json');

function loadWars() {
  try {
    return JSON.parse(fs.readFileSync(WARS_FILE, 'utf8'));
  } catch {
    return {}; // file missing or invalid -> start empty
  }
}

function saveWars() {
  fs.writeFileSync(WARS_FILE, JSON.stringify(warData, null, 2));
}

// Structure: { [guildId]: { nextId, wars: { [id]: { id, enemy, matches: [{ a, b, syr, enemy }], mvpId, takedowns, date, caption } } } }
const warData = loadWars();

function getGuildWars(guildId) {
  if (!warData[guildId]) warData[guildId] = { nextId: 1, wars: {} };
  return warData[guildId];
}

// Removes one war by its id (ids are never reused, so the next new war still gets a fresh number)
function deleteWar(guildId, id) {
  const guildWars = getGuildWars(guildId);
  const war = guildWars.wars[id];
  if (!war) return null;
  delete guildWars.wars[id];
  saveWars();
  return war;
}

// Newest war first (page 1), oldest war last
function sortedWars(guildId) {
  return Object.values(getGuildWars(guildId).wars).sort((a, b) => b.id - a.id);
}

function addWar(guildId, war) {
  const guildWars = getGuildWars(guildId);
  const id = guildWars.nextId++; // the war id keeps counting up by itself
  guildWars.wars[id] = { id, ...war };
  saveWars();
  return guildWars.wars[id];
}

// Reads text like "10v10 2-0", "7v7 | 1-0" or "5 v 5: 2-3" -> { a: 10, b: 10, syr: 2, enemy: 0 } (null if it cannot be read)
function parseWarMatch(text) {
  const m = String(text)
    .trim()
    .match(/^(\d{1,2})\s*(?:v|vs|x)\s*(\d{1,2})\s*[|:,]?\s*(\d{1,3})\s*[-–:]\s*(\d{1,3})$/i);
  if (!m) return null;
  const [a, b, syr, enemy] = m.slice(1).map(Number);
  if (a < 1 || b < 1) return null;
  return { a, b, syr, enemy };
}

// The matches of a war. Wars saved by the older version (fixed 10 v 10 and 5 v 5) are converted on the fly.
function warMatches(w) {
  if (Array.isArray(w.matches)) return w.matches;
  return [
    { a: 10, b: 10, syr: w.tenSyr ?? 0, enemy: w.tenEnemy ?? 0 },
    { a: 5, b: 5, syr: w.fiveSyr ?? 0, enemy: w.fiveEnemy ?? 0 }
  ];
}

function todayText() {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Manila', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date());
}

// Total score of a war and who won it (SYR wins when it has more rounds in total)
function warOutcome(w) {
  const matches = warMatches(w);
  const syr = matches.reduce((sum, m) => sum + m.syr, 0);
  const enemy = matches.reduce((sum, m) => sum + m.enemy, 0);
  return { syr, enemy, kind: syr > enemy ? 'win' : syr < enemy ? 'lose' : 'draw' };
}

const WAR_OVERVIEW_PER_PAGE = 10;

// Summary page: record (W-L), win rate, and one short entry per war with only the result and the MVP.
function buildWarOverview(guildId, page = 0) {
  const list = sortedWars(guildId); // newest first
  if (!list.length) return null;

  let wins = 0;
  let losses = 0;
  let draws = 0;
  const mvpCount = new Map();
  for (const w of list) {
    const { kind } = warOutcome(w);
    if (kind === 'win') wins++;
    else if (kind === 'lose') losses++;
    else draws++;
    mvpCount.set(w.mvpId, (mvpCount.get(w.mvpId) ?? 0) + 1);
  }
  const winRate = Math.round((wins / list.length) * 1000) / 10; // draws count as wars played
  const ratio = losses === 0 ? (wins === 0 ? '0.00' : '∞ (no losses)') : (wins / losses).toFixed(2);
  const [topMvpId, topMvpCount] = [...mvpCount.entries()].sort((a, b) => b[1] - a[1])[0];

  const pages = Math.ceil(list.length / WAR_OVERVIEW_PER_PAGE);
  const p = Math.min(Math.max(page, 0), pages - 1);
  const lines = list.slice(p * WAR_OVERVIEW_PER_PAGE, (p + 1) * WAR_OVERVIEW_PER_PAGE).map((w) => {
    const { kind } = warOutcome(w);
    const icon = kind === 'win' ? '🏆' : kind === 'lose' ? '💀' : '🤝';
    const word = kind === 'win' ? 'Win' : kind === 'lose' ? 'Lose' : 'Draw';
    return `${icon} **#${w.id}** vs ${w.enemy}\n${word} • ⭐ <@${w.mvpId}> (${w.takedowns})`;
  });

  const sp = '\n\u200b\n';
  const stats =
    `**Record (W-L)**\n${wins} - ${losses}${draws ? `  •  ${draws} draw${draws === 1 ? '' : 's'}` : ''}${sp}` +
    `**Win rate**\n${winRate}%${sp}` +
    `**W/L ratio**\n${ratio}${sp}` +
    `**Most MVPs**\n<@${topMvpId}> — ${topMvpCount} time${topMvpCount === 1 ? '' : 's'}`;

  const embed = new EmbedBuilder()
    .setTitle('📊 SYR War Overview')
    .setDescription(`${stats}${sp}**Wars** (newest first)${sp}${lines.join(sp)}`.slice(0, 4096))
    .setColor(0x5865f2)
    .setFooter({ text: `Page ${p + 1}/${pages} • ${list.length} war${list.length === 1 ? '' : 's'}` });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`wov:prev:${Math.max(p - 1, 0)}`).setLabel('◀ Newer').setStyle(ButtonStyle.Secondary).setDisabled(p === 0),
    new ButtonBuilder().setCustomId('wov:page').setLabel(`${p + 1}/${pages}`).setStyle(ButtonStyle.Primary).setDisabled(true),
    new ButtonBuilder().setCustomId(`wov:next:${Math.min(p + 1, pages - 1)}`).setLabel('Older ▶').setStyle(ButtonStyle.Secondary).setDisabled(p === pages - 1),
    new ButtonBuilder().setCustomId('wov:log:0').setLabel('War log').setEmoji('⚔️').setStyle(ButtonStyle.Success)
  );
  return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
}

// One war per page. index 0 = newest war.
function buildWarPage(guildId, index = 0, withButtons = true) {
  const list = sortedWars(guildId);
  if (!list.length) return null;
  const i = Math.min(Math.max(index, 0), list.length - 1);
  const w = list[i];

  const matches = warMatches(w);
  const syr = matches.reduce((sum, m) => sum + m.syr, 0);
  const enemy = matches.reduce((sum, m) => sum + m.enemy, 0);
  const result = syr > enemy ? { text: '🏆 SYR Win', color: 0x2ecc71 } : syr < enemy ? { text: '💀 SYR Lose', color: 0xe74c3c } : { text: '🤝 Draw', color: 0xf1c40f };

  const sp = '\n\u200b\n'; // blank line with a bit of extra room
  const description = [
    ...(w.caption ? [`💬 *${w.caption}*`] : []), // optional caption, shown at the top
    ...matches.map((m) => `**${m.a} v ${m.b}**\n${m.syr} - ${m.enemy}`),
    `**Overall score**\n${syr} - ${enemy}`,
    `**${result.text}**`,
    `⭐ **MVP Player:** <@${w.mvpId}> — **${w.takedowns}** takedown${w.takedowns === 1 ? '' : 's'}`,
    `📅 ${w.date}\n🆔 **War ID:** #${w.id}`
  ].join(sp);

  const embed = new EmbedBuilder()
    .setTitle(`⚔️ SYR vs ${w.enemy}`)
    .setDescription(description)
    .setColor(result.color)
    .setFooter({ text: `Page ${i + 1}/${list.length} • War #${w.id}` });

  if (!withButtons) return { embeds: [embed], components: [], allowedMentions: { parse: [] } };

  const btn = (kind, label, targetIndex, disabled) =>
    new ButtonBuilder().setCustomId(`war:${kind}:${list[targetIndex].id}`).setLabel(label).setStyle(ButtonStyle.Secondary).setDisabled(disabled);
  const row = new ActionRowBuilder().addComponents(
    btn('first', '⏮', 0, i === 0), // newest
    btn('prev', '◀ Newer', Math.max(i - 1, 0), i === 0),
    new ButtonBuilder().setCustomId('war:page').setLabel(`${i + 1}/${list.length}`).setStyle(ButtonStyle.Primary).setDisabled(true),
    btn('next', 'Older ▶', Math.min(i + 1, list.length - 1), i === list.length - 1),
    btn('last', '⏭', list.length - 1, i === list.length - 1) // oldest
  );
  const overallRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('wov:open:0').setLabel('Overall').setEmoji('📊').setStyle(ButtonStyle.Success)
  );
  return { embeds: [embed], components: [row, overallRow], allowedMentions: { parse: [] } };
}

// ---------- Custom voice channels ("join to create") ----------
// An admin picks a "➕ Create VC" channel with /setvc. Whoever joins it gets their own voice channel and becomes its owner.
// The owner controls it with the button panel posted in the channel's chat, or with /vc ... from anywhere.
// The channel deletes itself when everyone has left. Needs the bot permissions: Manage Channels and Move Members.
const CVC_FILE = path.join(__dirname, 'customvc.json');

function loadCustomVc() {
  try {
    return JSON.parse(fs.readFileSync(CVC_FILE, 'utf8'));
  } catch {
    return {}; // file missing or invalid -> start empty
  }
}

function saveCustomVc() {
  fs.writeFileSync(CVC_FILE, JSON.stringify(customVc, null, 2));
}

// Structure: { [guildId]: { creatorId, active: { [channelId]: ownerId } } }
const customVc = loadCustomVc();

function getCvc(guildId) {
  if (!customVc[guildId]) customVc[guildId] = { creatorId: null, active: {} };
  if (!customVc[guildId].active) customVc[guildId].active = {};
  return customVc[guildId];
}

const cvcCreating = new Set(); // users whose channel is being created right now
const cvcRenames = new Map(); // channelId -> timestamps of recent renames (Discord allows 2 per 10 minutes)
const CVC_OWNER_PERMS = { ViewChannel: true, Connect: true, Speak: true, Stream: true };

function cvcPanelPayload(ownerId) {
  const embed = new EmbedBuilder()
    .setTitle('🎙️ Your voice channel')
    .setColor(0x9b59b6)
    .setDescription(
      `<@${ownerId}>, this is your channel. Use the buttons below to change it (only the owner can).\n` +
        '🔒 **Lock** stops new people from joining • 🙈 **Hide** makes it invisible to others\n' +
        '✅ **Permit** lets a member in even when locked/hidden • ⛔ **Reject** bans a member from it\n' +
        '👑 **Transfer** gives the channel away • **Claim** takes it if the owner left\n' +
        'You can also use `/vc` commands from any channel.'
    );
  const btn = (id, label, emoji, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(`vc:${id}`).setLabel(label).setEmoji(emoji).setStyle(style);
  return {
    content: `<@${ownerId}>`,
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(
        btn('lock', 'Lock', '🔒'),
        btn('unlock', 'Unlock', '🔓'),
        btn('hide', 'Hide', '🙈'),
        btn('unhide', 'Unhide', '👁️'),
        btn('name', 'Rename', '✏️', ButtonStyle.Primary)
      ),
      new ActionRowBuilder().addComponents(
        btn('limit', 'Limit', '👥', ButtonStyle.Primary),
        btn('permit', 'Permit', '✅'),
        btn('reject', 'Reject', '⛔'),
        btn('kick', 'Kick', '👢'),
        btn('transfer', 'Transfer', '👑')
      ),
      new ActionRowBuilder().addComponents(btn('claim', 'Claim', '🚩'), btn('info', 'Info', 'ℹ️'))
    ],
    allowedMentions: { users: [ownerId] }
  };
}

async function sendCvcPanel(channel, ownerId) {
  try {
    await channel.send(cvcPanelPayload(ownerId));
  } catch (err) {
    console.error('❌ Could not post the custom VC panel (the bot needs Send Messages in voice channels):', err.message);
  }
}

async function removeCustomVc(guild, channel) {
  const cfg = getCvc(guild.id);
  delete cfg.active[channel.id];
  saveCustomVc();
  cvcRenames.delete(channel.id);
  await channel.delete('Custom voice channel is empty').catch(() => {});
}

async function createCustomVc(guild, member, creator) {
  const cfg = getCvc(guild.id);

  // Already owns a channel? Just send them back to it.
  const existingId = Object.keys(cfg.active).find((id) => cfg.active[id] === member.id && guild.channels.cache.has(id));
  if (existingId) {
    await member.voice.setChannel(existingId).catch(() => {});
    return;
  }
  if (cvcCreating.has(member.id)) return;
  cvcCreating.add(member.id);
  try {
    const channel = await guild.channels.create({
      name: `${member.displayName}'s VC`.slice(0, 100),
      type: ChannelType.GuildVoice,
      parent: creator?.parentId ?? undefined, // same category (and permissions) as the "Create VC" channel
      reason: `Custom voice channel for ${member.user.tag}`
    });
    await channel.permissionOverwrites.edit(member.id, CVC_OWNER_PERMS);
    cfg.active[channel.id] = member.id;
    saveCustomVc();

    const moved = await member.voice.setChannel(channel).then(() => true).catch(() => false);
    if (!moved) return removeCustomVc(guild, channel); // they left before we could move them
    await sendCvcPanel(channel, member.id);
  } finally {
    cvcCreating.delete(member.id);
  }
}

// Gives the channel to someone else (the old owner loses their special access)
async function cvcTransfer(guild, channel, oldOwnerId, newOwnerId) {
  await channel.permissionOverwrites.delete(oldOwnerId).catch(() => {});
  await channel.permissionOverwrites.edit(newOwnerId, CVC_OWNER_PERMS);
  getCvc(guild.id).active[channel.id] = newOwnerId;
  saveCustomVc();
}

// Returns an error text when `userId` cannot control this channel, otherwise null
function cvcOwnerError(guild, channel, userId) {
  const ownerId = getCvc(guild.id).active[channel?.id];
  if (!channel || channel.type !== ChannelType.GuildVoice || !ownerId) return '❌ This is not a custom voice channel.';
  if (ownerId !== userId) {
    const left = channel.members.has(ownerId) ? '' : ' The owner is not in the channel, so you can use **Claim** (`/vc claim`).';
    return `❌ Only the owner <@${ownerId}> can do that.${left}`;
  }
  return null;
}

// Runs one action on a custom voice channel and returns the text to show the person.
// action: lock | unlock | hide | unhide | name | limit | permit | reject | kick | transfer | claim | info
async function cvcRun(guild, channel, userId, action, arg) {
  const cfg = getCvc(guild.id);
  if (!channel || channel.type !== ChannelType.GuildVoice || !cfg.active[channel.id]) return '❌ This is not a custom voice channel.';
  const ownerId = cfg.active[channel.id];
  const everyone = guild.roles.everyone.id;

  if (action === 'info') {
    const ow = channel.permissionOverwrites.cache.get(everyone);
    return (
      `ℹ️ **${channel.name}**\n👑 Owner: <@${ownerId}>${channel.members.has(ownerId) ? '' : ' (not in the channel)'}\n` +
      `👥 Members: ${channel.members.size}${channel.userLimit ? ` / ${channel.userLimit}` : ' (no limit)'}\n` +
      `${ow?.deny.has('Connect') ? '🔒 Locked' : '🔓 Open'} • ${ow?.deny.has('ViewChannel') ? '🙈 Hidden' : '👁️ Visible'}`
    );
  }

  if (action === 'claim') {
    if (!channel.members.has(userId)) return '❌ Join the voice channel first.';
    if (ownerId === userId) return '👑 You already own this channel.';
    if (channel.members.has(ownerId)) return `❌ <@${ownerId}> is still in the channel.`;
    await cvcTransfer(guild, channel, ownerId, userId);
    return '👑 You are now the owner of this channel.';
  }

  if (ownerId !== userId) return cvcOwnerError(guild, channel, userId);

  switch (action) {
    case 'lock':
      await channel.permissionOverwrites.edit(everyone, { Connect: false });
      return '🔒 Channel locked. Nobody new can join unless you **Permit** them.';
    case 'unlock':
      await channel.permissionOverwrites.edit(everyone, { Connect: null });
      return '🔓 Channel unlocked.';
    case 'hide':
      await channel.permissionOverwrites.edit(everyone, { ViewChannel: false });
      return '🙈 Channel hidden. Only you and permitted members can see it.';
    case 'unhide':
      await channel.permissionOverwrites.edit(everyone, { ViewChannel: null });
      return '👁️ Channel visible again.';
    case 'name': {
      const name = String(arg ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
      if (!name) return '❌ Give the channel a name.';
      const now = Date.now();
      const recent = (cvcRenames.get(channel.id) ?? []).filter((t) => now - t < 10 * 60 * 1000);
      if (recent.length >= 2) {
        const mins = Math.ceil((recent[0] + 10 * 60 * 1000 - now) / 60000);
        return `⏳ Discord only allows renaming a channel twice every 10 minutes. Try again in about ${mins} min.`;
      }
      recent.push(now);
      cvcRenames.set(channel.id, recent);
      await channel.setName(name);
      return `✏️ Channel renamed to **${name}**.`;
    }
    case 'limit': {
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 0 || n > 99) return '❌ The limit must be a number from 0 to 99 (0 = no limit).';
      await channel.setUserLimit(n);
      return n === 0 ? '👥 User limit removed.' : `👥 User limit set to **${n}**.`;
    }
    case 'permit':
    case 'reject':
    case 'kick':
    case 'transfer': {
      const member = await guild.members.fetch(String(arg)).catch(() => null);
      if (!member) return '❌ I could not find that member.';
      if (member.id === userId) return '❌ You cannot do that to yourself.';
      if (action === 'permit') {
        await channel.permissionOverwrites.edit(member.id, { ViewChannel: true, Connect: true });
        return `✅ <@${member.id}> can now see and join your channel.`;
      }
      if (action === 'reject') {
        await channel.permissionOverwrites.edit(member.id, { ViewChannel: false, Connect: false });
        if (member.voice.channelId === channel.id) await member.voice.disconnect('Rejected from a custom voice channel').catch(() => {});
        return `⛔ <@${member.id}> can no longer see or join your channel. Use **Permit** to let them back in.`;
      }
      if (action === 'kick') {
        if (member.voice.channelId !== channel.id) return '❌ That member is not in your channel.';
        await member.voice.disconnect('Kicked from a custom voice channel');
        return `👢 <@${member.id}> was kicked from the channel (they can rejoin unless you **Reject** them).`;
      }
      if (member.user.bot) return '❌ You cannot give the channel to a bot.';
      if (member.voice.channelId !== channel.id) return '❌ That member must be in your channel to receive it.';
      await cvcTransfer(guild, channel, userId, member.id);
      return `👑 <@${member.id}> is now the owner of this channel.`;
    }
    default:
      return '❌ Unknown action.';
  }
}

// Panel buttons (vc:), member pickers (vcu:) and rename / limit pop-ups (vcm:). Works on old panels after a restart too.
async function handleCustomVcInteraction(interaction) {
  if (!interaction.inGuild()) return;
  const guild = interaction.guild;
  const channel = guild.channels.cache.get(interaction.channelId);
  const id = interaction.customId;

  try {
    if (interaction.isButton()) {
      const action = id.slice(3);

      if (['name', 'limit'].includes(action)) {
        const problem = cvcOwnerError(guild, channel, interaction.user.id);
        if (problem) return interaction.reply(hidden(problem));
        const modal = new ModalBuilder()
          .setCustomId(`vcm:${action}`)
          .setTitle(action === 'name' ? 'Rename your voice channel' : 'Set the user limit')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('value')
                .setLabel(action === 'name' ? 'New channel name' : 'User limit (0 = no limit, max 99)')
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
                .setMaxLength(action === 'name' ? 100 : 2)
            )
          );
        return interaction.showModal(modal);
      }

      if (['permit', 'reject', 'kick', 'transfer'].includes(action)) {
        const problem = cvcOwnerError(guild, channel, interaction.user.id);
        if (problem) return interaction.reply(hidden(problem));
        const menu = new UserSelectMenuBuilder().setCustomId(`vcu:${action}`).setPlaceholder('Pick a member').setMinValues(1).setMaxValues(1);
        return interaction.reply({
          content: { permit: '✅ Who should be allowed in?', reject: '⛔ Who should be rejected?', kick: '👢 Who should be kicked?', transfer: '👑 Who gets the channel?' }[action],
          components: [new ActionRowBuilder().addComponents(menu)],
          flags: MessageFlags.Ephemeral
        });
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      return interaction.editReply(await cvcRun(guild, channel, interaction.user.id, action));
    }

    if (interaction.isUserSelectMenu()) {
      await interaction.deferUpdate();
      const text = await cvcRun(guild, channel, interaction.user.id, id.slice(4), interaction.values[0]);
      return interaction.editReply({ content: text, components: [], allowedMentions: { parse: [] } });
    }

    if (interaction.isModalSubmit()) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const text = await cvcRun(guild, channel, interaction.user.id, id.slice(4), interaction.fields.getTextInputValue('value'));
      return interaction.editReply({ content: text, allowedMentions: { parse: [] } });
    }
  } catch (err) {
    console.error('❌ Custom VC action failed:', err);
    const text = '❌ I could not do that. Make sure I have the Manage Channels and Move Members permissions.';
    if (interaction.deferred || interaction.replied) interaction.editReply({ content: text, components: [] }).catch(() => {});
    else if (interaction.isRepliable()) interaction.reply(hidden(text)).catch(() => {});
  }
}

// /setvc (admin): choose or create the "Create VC" channel
async function setupCustomVc(guild, creatorChannel) {
  const me = guild.members.me;
  const needed = [PermissionsBitField.Flags.ManageChannels, PermissionsBitField.Flags.MoveMembers];
  if (!me?.permissions.has(needed)) return { error: '❌ I need the **Manage Channels** and **Move Members** permissions to run custom voice channels.' };

  let creator = creatorChannel;
  if (!creator) {
    const category = await guild.channels.create({ name: '🎙️ Custom VCs', type: ChannelType.GuildCategory });
    creator = await guild.channels.create({ name: '➕ Create VC', type: ChannelType.GuildVoice, parent: category.id });
  }
  const cfg = getCvc(guild.id);
  cfg.creatorId = creator.id;
  saveCustomVc();
  return { creator };
}

// On startup: forget channels that no longer exist and delete the ones that are empty
async function cleanupCustomVcs() {
  for (const [guildId, cfg] of Object.entries(customVc)) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    let changed = false;
    for (const id of Object.keys(cfg.active ?? {})) {
      const ch = await guild.channels.fetch(id).catch(() => null);
      if (!ch) {
        delete cfg.active[id];
        changed = true;
      } else if (ch.members.size === 0 && vc247[guildId] !== id) {
        await ch.delete('Custom voice channel is empty').catch(() => {});
        delete cfg.active[id];
        changed = true;
      }
    }
    if (changed) saveCustomVc();
  }
}

client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  try {
    const cfg = customVc[newState.guild.id];
    if (!cfg || oldState.channelId === newState.channelId) return;

    // Joined the "Create VC" channel -> make their own channel
    if (cfg.creatorId && newState.channelId === cfg.creatorId && newState.member && !newState.member.user.bot) {
      await createCustomVc(newState.guild, newState.member, newState.channel);
    }

    // Left a custom channel -> delete it when it is empty
    if (oldState.channelId && cfg.active?.[oldState.channelId] && vc247[newState.guild.id] !== oldState.channelId) {
      const ch = newState.guild.channels.cache.get(oldState.channelId);
      if (!ch) {
        delete cfg.active[oldState.channelId];
        saveCustomVc();
      } else if (ch.members.size === 0) {
        await removeCustomVc(newState.guild, ch);
      }
    }
  } catch (err) {
    console.error('❌ Custom VC error (does the bot have Manage Channels and Move Members?):', err);
  }
});

// If someone deletes a custom channel (or the "Create VC" channel) by hand, forget it
client.on(Events.ChannelDelete, (channel) => {
  const cfg = customVc[channel.guildId];
  if (!cfg) return;
  if (cfg.creatorId === channel.id) cfg.creatorId = null;
  delete cfg.active?.[channel.id];
  cvcRenames.delete(channel.id);
  saveCustomVc();
});

// ---------- Confession (shared by `confess and /confess) ----------
// The embed never includes the author. Only if an admin turned on the confess log (/set confess log)
// is the author recorded, in that private thread.
const buildConfessionEmbed = (text) =>
  new EmbedBuilder()
    .setTitle('🤫 Anonymous confession')
    .setDescription(text)
    .setColor(0x9b59b6)
    .setFooter({ text: 'Sent anonymously' })
    .setTimestamp();

// ---------- Confession approval ----------
// A confession is NOT posted straight away. It is sent to the private confess log thread with the author's name
// and two buttons. An admin presses Approve (the bot posts it anonymously in the confession channel) or Decline.
// Pending confessions are saved to pending-confessions.json so the buttons keep working after a restart.
const PENDING_FILE = path.join(__dirname, 'pending-confessions.json');
const MAX_PENDING_PER_USER = 3;

function loadPending() {
  try {
    return JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
  } catch {
    return {};
  }
}

// Structure: { [id]: { guildId, channelId, authorId, targetId, text, via } }  (via = 'dm' for /dmconfess: it is DMed to targetId, not posted in a channel)
const pendingConfessions = loadPending();
const reviewingConfessions = new Set(); // ids being reviewed right now (stops two admins clicking at once)

function savePending() {
  fs.writeFileSync(PENDING_FILE, JSON.stringify(pendingConfessions, null, 2));
}

// Returns an error text if this user cannot submit a confession right now, otherwise null
async function confessSubmitError(guild, authorId) {
  const thread = await getLogThread(guild, 'confess');
  if (!thread) {
    return '❌ Confessions need an admin review thread, but it is not set up yet. An admin must run `/set confess log` first.';
  }
  const mine = Object.values(pendingConfessions).filter((c) => c.guildId === guild.id && c.authorId === authorId).length;
  if (mine >= MAX_PENDING_PER_USER) {
    return `❌ You already have ${MAX_PENDING_PER_USER} confessions waiting for approval. Wait until an admin reviews them.`;
  }
  return null;
}

// Sends the confession to the review thread. Returns { ok: true } or { error }.
async function submitConfession(guild, author, channel, text, via = 'channel') {
  const error = await confessSubmitError(guild, author.id);
  if (error) return { error };
  const thread = await getLogThread(guild, 'confess');

  const id = crypto.randomBytes(4).toString('hex');
  const embed = new EmbedBuilder()
    .setTitle('🤫 Confession waiting for approval')
    .setColor(0xf1c40f)
    .setDescription(text.slice(0, 4000))
    .addFields(
      { name: 'Author', value: userLabel(author).slice(0, 1024) },
      { name: 'Will be posted in', value: `<#${channel.id}>`, inline: true },
      ...(via === 'dm' ? [{ name: 'Sent via', value: '📩 Bot DM (`/dmconfess`)', inline: true }] : []),
      { name: 'ID', value: id, inline: true }
    )
    .setTimestamp();
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`cfs:a:${id}`).setLabel('Approve').setStyle(ButtonStyle.Success).setEmoji('✅'),
    new ButtonBuilder().setCustomId(`cfs:d:${id}`).setLabel('Decline').setStyle(ButtonStyle.Danger).setEmoji('❌')
  );

  try {
    await thread.send({ embeds: [embed], components: [row], allowedMentions: { parse: [] } });
  } catch (err) {
    console.error('❌ Could not send the confession for review:', err);
    return { error: '❌ I could not send your confession to the admins. Please try again later.' };
  }

  pendingConfessions[id] = { guildId: guild.id, channelId: channel.id, authorId: author.id, text, via };
  savePending();
  return { ok: true };
}

// Servers where the author, the target (if known) and the bot are all members and the confess log (review thread) is set up
async function dmConfessGuilds(user, targetId = null) {
  const checks = [...client.guilds.cache.values()]
    .filter((g) => logConfig[g.id]?.confess)
    .map(async (g) => {
      const inGuild = async (id) => g.members.cache.get(id) ?? (await g.members.fetch(id).catch(() => null));
      if (!(await inGuild(user.id))) return null;
      if (targetId && !(await inGuild(targetId))) return null;
      return g;
    });
  return (await Promise.all(checks)).filter(Boolean);
}

// Sends the anonymous DM to the admins for approval. Nothing reaches the target until an admin presses Approve.
async function submitDmConfession(guild, author, target, text) {
  const error = await confessSubmitError(guild, author.id);
  if (error) return { error };
  const thread = await getLogThread(guild, 'confess');

  const id = crypto.randomBytes(4).toString('hex');
  const embed = new EmbedBuilder()
    .setTitle('🤫 Anonymous DM waiting for approval')
    .setColor(0xf1c40f)
    .setDescription(text.slice(0, 4000))
    .addFields(
      { name: 'Author', value: userLabel(author).slice(0, 1024) },
      { name: 'Will be sent to', value: `<@${target.id}> — ${userLabel(target)}`.slice(0, 1024) },
      { name: 'ID', value: id, inline: true }
    )
    .setTimestamp();
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`cfs:a:${id}`).setLabel('Approve').setStyle(ButtonStyle.Success).setEmoji('✅'),
    new ButtonBuilder().setCustomId(`cfs:d:${id}`).setLabel('Decline').setStyle(ButtonStyle.Danger).setEmoji('❌')
  );
  try {
    await thread.send({ embeds: [embed], components: [row], allowedMentions: { parse: [] } });
  } catch (err) {
    console.error('❌ Could not send the DM confession for review:', err);
    return { error: '❌ I could not send your message to the admins. Please try again later.' };
  }

  pendingConfessions[id] = { guildId: guild.id, authorId: author.id, targetId: target.id, text, via: 'dm' };
  savePending();
  return { ok: true };
}

// Delivers an approved confession to the target's DM, without saying who wrote it
async function deliverDmConfession(guild, entry) {
  const user = await client.users.fetch(entry.targetId).catch(() => null);
  if (!user) return { error: 'I could not find that member any more.' };
  const embed = new EmbedBuilder()
    .setTitle('🤫 You got an anonymous message')
    .setColor(0x9b59b6)
    .setDescription(entry.text.slice(0, 4000))
    .setFooter({ text: `Sent anonymously through ${guild.name} • the admins approved it before it was sent` })
    .setTimestamp();
  try {
    await user.send({ embeds: [embed] });
    return { ok: true, user };
  } catch {
    return { error: `I could not DM <@${entry.targetId}>. Their DMs may be closed.` };
  }
}

// /dmconfess user message: an anonymous message that is DMed to the target once an admin approves it.
// Works in a DM with the bot (nobody sees you typing it) and in a server. The admins see who wrote it in the
// confess log thread, and the decision is logged.
async function handleDmConfess(interaction) {
  const target = interaction.options.getUser('user', true);
  const text = interaction.options.getString('message', true).trim();
  if (!text) return interaction.reply(hidden('❌ Write your message.'));
  if (target.bot) return interaction.reply(hidden('🤖 Bots cannot read confessions. Pick a real member.'));
  if (target.id === interaction.user.id) return interaction.reply(hidden('❌ You cannot send an anonymous message to yourself.'));

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let guild = null;
  if (interaction.inGuild()) {
    guild = interaction.guild;
    const member = await guild.members.fetch(target.id).catch(() => null);
    if (!member) return interaction.editReply(`❌ **${target.username}** is not in **${guild.name}**.`);
  } else {
    const guilds = await dmConfessGuilds(interaction.user, target.id);
    const picked = interaction.options.getString('server');
    if (picked) guild = guilds.find((g) => g.id === picked) ?? null;
    else if (guilds.length === 1) guild = guilds[0];

    if (!guild) {
      if (picked) return interaction.editReply('❌ I cannot use that server (are you, me and them all in it, and is the confess log set up?).');
      if (!guilds.length) return interaction.editReply(`❌ I could not find a server that you, **${target.username}** and I are all in, with the confess log set up by an admin.`);
      return interaction.editReply(`❌ We share more than one server. Pick one with the \`server\` option: ${guilds.map((g) => `**${g.name}**`).join(', ')}.`);
    }
  }

  const result = await submitDmConfession(guild, interaction.user, target, text);
  if (result.error) return interaction.editReply(result.error);
  return interaction.editReply(
    `✅ Your message for **${target.username}** was sent to the admins of **${guild.name}** for review. If it is approved I will DM it to them anonymously, and I will DM you the result.`
  );
}

// Approve / Decline buttons
async function handleConfessionReview(interaction) {
  const [, action, id] = interaction.customId.split(':');

  if (!interaction.inGuild() || !isAdmin(interaction.member)) {
    return interaction.reply(hidden('❌ Only admins can review confessions.'));
  }
  const entry = pendingConfessions[id];
  if (!entry || entry.guildId !== interaction.guildId) {
    return interaction.reply(hidden('ℹ️ This confession was already reviewed.'));
  }
  if (reviewingConfessions.has(id)) {
    return interaction.reply(hidden('⏳ Another admin is reviewing this one right now.'));
  }
  reviewingConfessions.add(id);

  try {
    await interaction.deferUpdate();
    const approve = action === 'a';
    let postedUrl = null;

    if (approve && entry.targetId) {
      // anonymous DM confession: send it to the target. If that fails it stays pending so an admin can try again or decline.
      const delivered = await deliverDmConfession(interaction.guild, entry);
      if (delivered.error) return interaction.followUp({ ...hidden(`❌ ${delivered.error} It stays pending: try again later or decline it.`), allowedMentions: { parse: [] } });
    } else if (approve) {
      const target = await client.channels.fetch(entry.channelId).catch(() => null);
      const sent = target?.isTextBased?.()
        ? await target.send({ embeds: [buildConfessionEmbed(entry.text)], allowedMentions: { parse: [] } }).catch((err) => {
            console.error('❌ Approved confession could not be posted:', err);
            return null;
          })
        : null;
      if (!sent) {
        // Keep it pending so an admin can fix the permissions and press Approve again (or decline)
        return interaction.followUp(hidden(`❌ I could not post it in <#${entry.channelId}>. Check my permissions there, then try again.`));
      }
      postedUrl = sent.url;
    }

    delete pendingConfessions[id];
    savePending();

    const embed = EmbedBuilder.from(interaction.message.embeds[0])
      .setTitle(approve ? '✅ Confession approved' : '❌ Confession declined')
      .setColor(approve ? 0x2ecc71 : 0xe74c3c)
      .addFields({ name: approve ? 'Approved by' : 'Declined by', value: userLabel(interaction.user).slice(0, 1024) });
    if (postedUrl) embed.addFields({ name: 'Posted confession', value: `[Jump to message](${postedUrl})` });
    if (approve && entry.targetId) embed.addFields({ name: 'Delivered', value: '📩 Sent to the target by DM, anonymously' });
    await interaction.editReply({ embeds: [embed], components: [] });

    // Confessions sent with /dmconfess: tell the author what happened (nobody else sees this)
    if (entry.via === 'dm') {
      client.users
        .fetch(entry.authorId)
        .then((u) =>
          u.send(
            entry.targetId
              ? approve
                ? `✅ Your anonymous message to <@${entry.targetId}> in **${interaction.guild.name}** was approved and delivered.`
                : `❌ Your anonymous message to <@${entry.targetId}> in **${interaction.guild.name}** was declined by the admins, so it was not sent.`
              : approve
                ? `✅ Your confession to **${interaction.guild.name}** was approved and posted anonymously in <#${entry.channelId}>.`
                : `❌ Your confession to **${interaction.guild.name}** was declined by the admins.`
          )
        )
        .catch(() => {}); // DMs closed -> fine
    }

    // The mod log gets the decision but NOT the author, so confessions stay anonymous outside the review thread
    logMod(
      interaction.guild,
      interaction.user,
      approve ? 'Confession approved' : 'Confession declined',
      approve
        ? entry.targetId
          ? `Anonymous DM confession \`${id}\` was approved and delivered.`
          : `Confession \`${id}\` was approved and posted in <#${entry.channelId}>.`
        : `Confession \`${id}\` was declined.`,
      approve ? 0x2ecc71 : 0xe74c3c
    );
  } catch (err) {
    console.error('❌ Confession review failed:', err);
    interaction.followUp(hidden('❌ Something went wrong while reviewing this confession.')).catch(() => {});
  } finally {
    reviewingConfessions.delete(id);
  }
}

// ---------- Ship & marriage (fun commands) ----------
const MARRIAGES_FILE = path.join(__dirname, 'marriages.json');

function loadMarriages() {
  try {
    return JSON.parse(fs.readFileSync(MARRIAGES_FILE, 'utf8'));
  } catch {
    return {};
  }
}

// Structure: { [guildId]: { [userId]: { partnerId, since } } }  (saved for BOTH people in a marriage)
const marriages = loadMarriages();

function saveMarriages() {
  fs.writeFileSync(MARRIAGES_FILE, JSON.stringify(marriages, null, 2));
}

function getMarriage(guildId, userId) {
  return marriages[guildId]?.[userId] ?? null;
}

function createMarriage(guildId, idA, idB) {
  const guildMarriages = (marriages[guildId] ??= {});
  const since = Date.now();
  guildMarriages[idA] = { partnerId: idB, since };
  guildMarriages[idB] = { partnerId: idA, since };
  saveMarriages();
  mergeFamiliesOnMarriage(guildId, idA, idB); // married couples are automatically in the same family
}

// Returns the marriage that was ended, or null if the person was not married
function endMarriage(guildId, userId) {
  const marriage = getMarriage(guildId, userId);
  if (!marriage) return null;
  delete marriages[guildId][userId];
  delete marriages[guildId][marriage.partnerId];
  saveMarriages();
  return marriage;
}

const escapeMd = (text) => String(text).replace(/([*_`~|\\])/g, '\\$1');

async function getDisplayName(guild, userId) {
  const member = await guild.members.fetch(userId).catch(() => null);
  if (member) return member.displayName;
  const user = await guild.client.users.fetch(userId).catch(() => null);
  return user?.username ?? 'Someone';
}

// ----- Ship -----
// The percentage comes from the two IDs, so the same pair always gets the same result (and A+B = B+A).
// SHIP_LUCK pushes the results up: 1 = totally fair (average 50%), lower = higher percentages more often.
// At 0.6 about 45% of pairs score 70%+ and only about 1 in 10 scores under 25%.
const SHIP_LUCK = 0.6;

function shipPercent(idA, idB, type) {
  const [x, y] = [idA, idB].sort();
  const hash = crypto.createHash('sha256').update(`${x}:${y}:${type}`).digest();
  const roll = hash.readUInt32BE(0) / 4294967296; // 0 to just under 1
  return Math.round(Math.pow(roll, SHIP_LUCK) * 100);
}

// First half of one name + second half of the other
function shipName(nameA, nameB) {
  const a = [...nameA];
  const b = [...nameB];
  return a.slice(0, Math.ceil(a.length / 2)).join('') + b.slice(Math.floor(b.length / 2)).join('');
}

// Highest 'min' first; the first tier the percentage reaches is used
const PARTNER_TIERS = [
  { min: 100, text: '💍 **PERFECT MATCH.** Somebody get the priest, we have a wedding!' },
  { min: 85, text: '💞 Soulmate energy! Everyone in the server already ships you two.' },
  { min: 70, text: '😍 Whoa, the chemistry is real. Start picking a wedding venue.' },
  { min: 55, text: '😊 Not bad at all! A dinner date could work out.' },
  { min: 40, text: '🤔 There is a spark... a tiny one. Candle-sized, but it is there.' },
  { min: 25, text: '🥶 Pretty cold in here. Bring a jacket on the first date.' },
  { min: 10, text: '😬 Awkward... maybe stay in separate group chats.' },
  { min: 0, text: '💀 Absolutely not. Even the bot is looking away.' }
];

const FRIEND_TIERS = [
  { min: 100, text: '👑 **BEST FRIENDS FOREVER.** Ride or die, no questions asked!' },
  { min: 85, text: '🤝 Inseparable duo! You two finish each other\'s sentences.' },
  { min: 70, text: '😄 Great friends! Gaming sessions together are guaranteed fun.' },
  { min: 55, text: '🙂 Solid friendship. You would definitely share your snacks.' },
  { min: 40, text: '😅 Friendly enough. Good for a casual hello in the chat.' },
  { min: 25, text: '😐 Just acquaintances... you know each other\'s names at least.' },
  { min: 10, text: '🫥 You are basically strangers who share a server.' },
  { min: 0, text: '🚫 Natural enemies. Do NOT put them on the same team.' }
];

async function buildShipPayload(guild, idA, idB, type = 'p') {
  const [nameA, nameB] = await Promise.all([getDisplayName(guild, idA), getDisplayName(guild, idB)]);
  const partner = type === 'p';
  const same = idA === idB;
  const marriedToEachOther = getMarriage(guild.id, idA)?.partnerId === idB;

  let pct = shipPercent(idA, idB, type);
  if (same || (partner && marriedToEachOther)) pct = 100;

  let verdict = (partner ? PARTNER_TIERS : FRIEND_TIERS).find((t) => pct >= t.min).text;
  if (same) verdict = partner ? '🪞 Self-love is the best love. 100% compatible with yourself!' : '🪞 You are your own best friend. Literally.';

  const filled = Math.round(pct / 10);
  const bar = (partner ? '❤️' : '💚').repeat(filled) + '🖤'.repeat(10 - filled);

  const lines = [`**${escapeMd(nameA)}** ${partner ? '💞' : '🤝'} **${escapeMd(nameB)}**`];
  if (!same) lines.push(`✨ Ship name: **${escapeMd(shipName(nameA, nameB))}**`);
  lines.push('', bar, `**${pct}%**`, verdict);

  if (partner && !same) {
    if (marriedToEachOther) {
      lines.push('', '💍 They are already married!');
    } else {
      for (const [id, name] of [[idA, nameA], [idB, nameB]]) {
        const other = getMarriage(guild.id, id);
        if (other) lines.push('', `👀 **${escapeMd(name)}** is already married to <@${other.partnerId}>... scandalous!`);
      }
    }
  }

  const color = pct < 25 ? 0x7f8c8d : pct < 50 ? 0xe67e22 : pct < 75 ? 0xe91e63 : 0xff4d94;
  const embed = new EmbedBuilder()
    .setTitle(partner ? '💘 Partner Rate' : '🤝 Friendship Rate')
    .setDescription(lines.join('\n'))
    .setColor(color);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`sh:p:${idA}:${idB}`).setLabel('Partner').setEmoji('💘').setStyle(partner ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`sh:f:${idA}:${idB}`).setLabel('Friendship').setEmoji('🤝').setStyle(partner ? ButtonStyle.Secondary : ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

// ----- Marriage -----
const activeProposals = new Set(); // user IDs with a proposal waiting for an answer

// Returns an error text if this proposal is not allowed, otherwise null
function proposalError(guild, proposer, target) {
  if (target.id === proposer.id) return '💀 You cannot marry yourself... nice try though.';
  if (target.bot) return '🤖 Bots cannot get married, they are already committed to their code.';

  if (isAncestor(guild.id, proposer.id, target.id) || isAncestor(guild.id, target.id, proposer.id)) {
    return '😬 That is your own parent or child! You cannot marry them.';
  }
  const proposerParents = getParents(guild.id, proposer.id);
  if (getParents(guild.id, target.id).some((id) => proposerParents.includes(id))) {
    return '😬 That is your sibling! You cannot marry them.';
  }

  const mine = getMarriage(guild.id, proposer.id);
  if (mine) return `😳 You are already married to <@${mine.partnerId}>! Use \`/divorce\` first.`;
  const theirs = getMarriage(guild.id, target.id);
  if (theirs) return `💔 <@${target.id}> is already married to <@${theirs.partnerId}>.`;

  if (activeProposals.has(proposer.id) || activeProposals.has(target.id)) {
    return '⏳ One of you already has a proposal waiting for an answer. Give it a moment!';
  }
  return null;
}

const WEDDING_LINES = [
  'The cake is cut, the rings are on. Congratulations! 🎂',
  'The whole server is throwing rice. 🍚',
  'May your ping always be low and your love always high. 🎮',
  'A new power couple has entered the chat. 😎'
];

// send(payload) must post the message and resolve to it (works for /marry and `marry).
async function runProposal(send, guild, proposer, target) {
  activeProposals.add(proposer.id);
  activeProposals.add(target.id);

  const proposeEmbed = new EmbedBuilder()
    .setTitle('💍 A proposal!')
    .setColor(0xff69b4)
    .setDescription(`<@${proposer.id}> got down on one knee for <@${target.id}>!\n\n**Will you marry them?** 💕`)
    .setFooter({ text: 'This proposal expires in 2 minutes' });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('mr:yes').setLabel('Yes!').setEmoji('💍').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('mr:no').setLabel('No...').setEmoji('💔').setStyle(ButtonStyle.Danger)
  );

  let msg;
  try {
    msg = await send({
      content: `<@${target.id}>`,
      embeds: [proposeEmbed],
      components: [row],
      allowedMentions: { users: [target.id] }
    });
  } catch (err) {
    activeProposals.delete(proposer.id);
    activeProposals.delete(target.id);
    throw err;
  }

  const collector = msg.createMessageComponentCollector({ componentType: ComponentType.Button, time: 2 * 60 * 1000 });

  collector.on('collect', async (i) => {
    try {
      if (i.user.id !== target.id) {
        return await i.reply(hidden(`❌ Only <@${target.id}> can answer this proposal.`));
      }
      collector.stop('answered');

      if (i.customId === 'mr:yes') {
        if (getMarriage(guild.id, proposer.id) || getMarriage(guild.id, target.id)) {
          return await i.update({
            content: '',
            embeds: [new EmbedBuilder().setColor(0x95a5a6).setDescription('💔 Too late, one of you got married to someone else in the meantime.')],
            components: []
          });
        }
        createMarriage(guild.id, proposer.id, target.id);
        const wedding = new EmbedBuilder()
          .setTitle('🎉 Just married!')
          .setColor(0x2ecc71)
          .setDescription(
            `💒 <@${proposer.id}> 💍 <@${target.id}>\n\n${WEDDING_LINES[Math.floor(Math.random() * WEDDING_LINES.length)]}`
          );
        return await i.update({ content: '', embeds: [wedding], components: [], allowedMentions: { parse: [] } });
      }

      const rejected = new EmbedBuilder()
        .setTitle('💔 Proposal declined')
        .setColor(0xe74c3c)
        .setDescription(`<@${target.id}> said no to <@${proposer.id}>. Ouch... there is always next time. 🫂`);
      await i.update({ content: '', embeds: [rejected], components: [], allowedMentions: { parse: [] } });
    } catch (err) {
      console.error('❌ Proposal button failed:', err);
    }
  });

  collector.on('end', (_collected, reason) => {
    activeProposals.delete(proposer.id);
    activeProposals.delete(target.id);
    if (reason === 'time') {
      const expired = new EmbedBuilder()
        .setTitle('⌛ Proposal expired')
        .setColor(0x95a5a6)
        .setDescription(`<@${target.id}> never answered <@${proposer.id}>. Awkward...`);
      msg.edit({ content: '', embeds: [expired], components: [], allowedMentions: { parse: [] } }).catch(() => {});
    }
  });
}

function buildMarriageEmbed(guild, user) {
  const marriage = getMarriage(guild.id, user.id);
  if (!marriage) {
    return new EmbedBuilder()
      .setTitle('💔 Single')
      .setColor(0x95a5a6)
      .setDescription(`<@${user.id}> is not married. Ready to mingle! Use \`/marry\` to propose.`);
  }
  const unix = Math.floor(marriage.since / 1000);
  return new EmbedBuilder()
    .setTitle('💞 Married')
    .setColor(0xff69b4)
    .setDescription(`<@${user.id}> 💍 <@${marriage.partnerId}>\n\nTogether since <t:${unix}:D> (<t:${unix}:R>)`);
}

// ----- Generic "the other person must say yes" buttons (used for divorce and family requests) -----
// send(payload) must post the message and resolve to it. onYes() runs when the answerer agrees and returns an embed.
async function runConsent(send, o) {
  const lockIds = o.lockIds ?? [];
  lockIds.forEach((id) => activeProposals.add(id));
  const unlock = () => lockIds.forEach((id) => activeProposals.delete(id));

  const embed = new EmbedBuilder()
    .setTitle(o.title)
    .setColor(o.color)
    .setDescription(o.description)
    .setFooter({ text: 'This request expires in 2 minutes' });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('cs:yes').setLabel(o.yesLabel).setEmoji(o.yesEmoji).setStyle(o.yesStyle ?? ButtonStyle.Success),
    new ButtonBuilder().setCustomId('cs:no').setLabel(o.noLabel).setEmoji(o.noEmoji).setStyle(o.noStyle ?? ButtonStyle.Danger)
  );

  let msg;
  try {
    msg = await send({
      content: `<@${o.answererId}>`,
      embeds: [embed],
      components: [row],
      allowedMentions: { users: [o.answererId] }
    });
  } catch (err) {
    unlock();
    throw err;
  }

  const collector = msg.createMessageComponentCollector({ componentType: ComponentType.Button, time: 2 * 60 * 1000 });

  collector.on('collect', async (i) => {
    try {
      if (i.user.id !== o.answererId) {
        return await i.reply(hidden(`❌ Only <@${o.answererId}> can answer this.`));
      }
      collector.stop('answered');
      await i.deferUpdate(); // drawing the family tree can take longer than Discord's 3 second limit
      const result = i.customId === 'cs:yes' ? await o.onYes() : o.noEmbed;
      // onYes can return an embed, or a full payload like { embeds, files }
      const payload = result instanceof EmbedBuilder ? { embeds: [result] } : result;
      await i.editReply({ content: '', components: [], allowedMentions: { parse: [] }, ...payload });
    } catch (err) {
      console.error('❌ Consent button failed:', err);
    }
  });

  collector.on('end', (_collected, reason) => {
    unlock();
    if (reason === 'time') {
      const expired = new EmbedBuilder().setTitle('⌛ Request expired').setColor(0x95a5a6).setDescription(o.expiredText);
      msg.edit({ content: '', embeds: [expired], components: [], allowedMentions: { parse: [] } }).catch(() => {});
    }
  });
}

const simpleEmbed = (title, color, description) => new EmbedBuilder().setTitle(title).setColor(color).setDescription(description);

// ----- Divorce (the partner has to agree) -----
// Returns an error text if the user cannot ask for a divorce right now, otherwise null
function divorceError(guild, user) {
  const marriage = getMarriage(guild.id, user.id);
  if (!marriage) return '❌ You are not married to anyone.';
  if (activeProposals.has(user.id) || activeProposals.has(marriage.partnerId)) {
    return '⏳ There is already a request waiting for an answer. Give it a moment!';
  }
  return null;
}

function startDivorce(send, guild, user) {
  const partnerId = getMarriage(guild.id, user.id).partnerId;
  return runConsent(send, {
    answererId: partnerId,
    lockIds: [user.id, partnerId],
    title: '💔 Divorce request',
    color: 0x7f8c8d,
    description: `<@${user.id}> wants a divorce from <@${partnerId}>.\n\n**<@${partnerId}>, do you agree?** The marriage only ends if you say yes.`,
    yesLabel: 'Agree to divorce',
    yesEmoji: '💔',
    yesStyle: ButtonStyle.Secondary,
    noLabel: 'Stay together',
    noEmoji: '💞',
    noStyle: ButtonStyle.Success,
    expiredText: `<@${partnerId}> never answered, so <@${user.id}> and <@${partnerId}> are still married.`,
    noEmbed: simpleEmbed('💞 Still together', 0xff69b4, `<@${partnerId}> chose to stay together. <@${user.id}> and <@${partnerId}> are still married!`),
    onYes: async () => {
      const now = getMarriage(guild.id, user.id);
      if (!now || now.partnerId !== partnerId) return simpleEmbed('ℹ️ Already single', 0x95a5a6, 'This marriage already ended.');
      endMarriage(guild.id, user.id);
      const ended = endStepParenthood(guild.id, user.id, partnerId);
      const lines = ended.slice(0, 6).map((l) => `• <@${l.parentId}> is no longer a parent of <@${l.childId}>`);
      if (ended.length > 6) lines.push(`• ...and ${ended.length - 6} more`);
      const stepNote = ended.length ? `\n\n👶 These links only existed because of the marriage, so they ended with it:\n${lines.join('\n')}` : '';
      return simpleEmbed('💔 Divorced', 0x7f8c8d, `<@${user.id}> and <@${partnerId}> are no longer married. Time to heal. 🫂${stepNote}`);
    }
  });
}

// ----- Family tree -----
const FAMILIES_FILE = path.join(__dirname, 'families.json');

function loadFamilies() {
  try {
    return JSON.parse(fs.readFileSync(FAMILIES_FILE, 'utf8'));
  } catch {
    return {};
  }
}

// Structure: { [guildId]: { [childId]: [parentId, parentId] } }  (a child has at most 2 parents)
const families = loadFamilies();

function saveFamilies() {
  fs.writeFileSync(FAMILIES_FILE, JSON.stringify(families, null, 2));
}

// Parents who only became a parent by MARRYING the child's other parent (step-parents). Their link ends with the marriage.
// Structure: { [guildId]: { [childId]: { [parentId]: spouseId } } }  (parents added with a family request are never listed here)
const FAMILY_STEPS_FILE = path.join(__dirname, 'family-steps.json');

function loadFamilySteps() {
  try {
    return JSON.parse(fs.readFileSync(FAMILY_STEPS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

const familySteps = loadFamilySteps();

function saveFamilySteps() {
  fs.writeFileSync(FAMILY_STEPS_FILE, JSON.stringify(familySteps, null, 2));
}

const isStepLink = (guildId, childId, parentId) => familySteps[guildId]?.[childId]?.[parentId] !== undefined;

// Makes a parent a "real" parent again (no longer tied to a marriage). Returns true if something changed (the caller saves).
function forgetStep(guildId, childId, parentId) {
  const steps = familySteps[guildId]?.[childId];
  if (!steps || steps[parentId] === undefined) return false;
  delete steps[parentId];
  if (Object.keys(steps).length === 0) delete familySteps[guildId][childId];
  return true;
}

const getParents = (guildId, id) => families[guildId]?.[id] ?? [];
const getChildren = (guildId, id) => Object.keys(families[guildId] ?? {}).filter((child) => families[guildId][child].includes(id));
const getSpouseId = (guildId, id) => getMarriage(guildId, id)?.partnerId ?? null;

// Is `ancestorId` a parent, grandparent, ... of `descendantId`?
function isAncestor(guildId, ancestorId, descendantId) {
  const seen = new Set();
  const queue = [...getParents(guildId, descendantId)];
  while (queue.length) {
    const id = queue.shift();
    if (id === ancestorId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...getParents(guildId, id));
  }
  return false;
}

// When two people marry they join the same family: each one's children become the other's children too.
function mergeFamiliesOnMarriage(guildId, idA, idB) {
  const guildFamilies = families[guildId];
  if (!guildFamilies) return;
  for (const [from, to] of [[idA, idB], [idB, idA]]) {
    for (const child of getChildren(guildId, from)) {
      const parents = guildFamilies[child];
      if (child !== to && !parents.includes(to) && parents.length < 2) {
        parents.push(to);
        ((familySteps[guildId] ??= {})[child] ??= {})[to] = from; // a step-parent: only for as long as they stay married to `from`
      }
    }
  }
  saveFamilies();
  saveFamilySteps();
}

// When a marriage ends, the step-parent links it created end too (the children go back to their own parents).
// A child is never left without any parent. Returns the list of { parentId, childId } that ended.
function endStepParenthood(guildId, idA, idB) {
  const ended = [];
  for (const [childId, steps] of Object.entries(familySteps[guildId] ?? {})) {
    for (const [parentId, viaId] of Object.entries(steps)) {
      if ((parentId === idA && viaId === idB) || (parentId === idB && viaId === idA)) ended.push({ parentId, childId });
    }
  }
  const result = [];
  for (const { parentId, childId } of ended) {
    const parents = getParents(guildId, childId).filter((p) => p !== parentId);
    forgetStep(guildId, childId, parentId);
    if (parents.length === 0) continue; // they are the only parent left, so they stay
    families[guildId][childId] = parents;
    result.push({ parentId, childId });
  }
  saveFamilies();
  saveFamilySteps();
  return result;
}

// The parents that would be added: the chosen parent plus their spouse (married couples are one family)
function parentsToAdd(guildId, parentId, childId) {
  const spouseId = getSpouseId(guildId, parentId);
  return spouseId && spouseId !== childId ? [parentId, spouseId] : [parentId];
}

// Returns an error text if this parent/child link is not allowed, otherwise null
function familyError(guildId, parentId, childId) {
  if (parentId === childId) return '💀 You cannot be your own family member.';
  if (getSpouseId(guildId, parentId) === childId) return '😬 That is your spouse! Married partners are already in the same family.';
  if (getParents(guildId, childId).includes(parentId) && !isStepLink(guildId, childId, parentId)) return '👪 They are already family.';
  if (isAncestor(guildId, childId, parentId)) return '🌀 That would make someone their own ancestor. Families cannot loop!';

  const toAdd = parentsToAdd(guildId, parentId, childId);
  if (toAdd.some((id) => id !== parentId && isAncestor(guildId, childId, id))) {
    return '🌀 That would make someone their own ancestor. Families cannot loop!';
  }
  const parents = new Set([...getParents(guildId, childId), ...toAdd]);
  if (parents.size > 2) return `👪 <@${childId}> would end up with more than 2 parents. Use \`/family remove\` first.`;
  return null;
}

// Siblings share a parent. So adding a sibling means the one without parents joins the other one's parents.
// Returns { error } or { joinerId, anchorId, parents } (joiner becomes a child of `parents`).
function siblingPlan(guildId, actorId, targetId) {
  if (actorId === targetId) return { error: '💀 You cannot be your own sibling.' };
  if (getSpouseId(guildId, actorId) === targetId) return { error: '😬 That is your spouse! Married partners cannot be siblings.' };

  const actorParents = getParents(guildId, actorId);
  const targetParents = getParents(guildId, targetId);
  if (actorParents.some((p) => targetParents.includes(p))) return { error: '👫 You are already siblings.' };
  if (isAncestor(guildId, targetId, actorId) || isAncestor(guildId, actorId, targetId)) {
    return { error: '🌀 One of you is already the other one\'s ancestor, so you cannot be siblings.' };
  }
  if (actorParents.length === 0 && targetParents.length === 0) {
    return { error: '👪 Siblings need a parent in common, and neither of you has a parent yet. Add one first with `/family addparent`.' };
  }
  if (actorParents.length > 0 && targetParents.length > 0) {
    return { error: '👪 You both already have different parents. Use `/family remove` on one side first, then add the sibling.' };
  }

  const joinerId = actorParents.length > 0 ? targetId : actorId;
  const anchorId = joinerId === actorId ? targetId : actorId;
  const parents = getParents(guildId, anchorId);
  if (parents.some((p) => isAncestor(guildId, joinerId, p) || getSpouseId(guildId, joinerId) === p)) {
    return { error: '🌀 That would make someone their own ancestor. Families cannot loop!' };
  }
  return { joinerId, anchorId, parents };
}

// role 'child': target becomes the actor's child. role 'parent': target becomes the actor's parent.
// role 'sibling': target becomes the actor's brother or sister.
function familyRequestError(guild, actor, target, role) {
  if (target.bot) return '🤖 Bots do not have families, they have source code.';
  if (target.id === actor.id) return '💀 You cannot be your own family member.';
  if (role === 'sibling') return siblingPlan(guild.id, actor.id, target.id).error ?? null;
  return role === 'child' ? familyError(guild.id, actor.id, target.id) : familyError(guild.id, target.id, actor.id);
}

function startSiblingRequest(send, guild, actor, target) {
  const plan = siblingPlan(guild.id, actor.id, target.id);
  const parentList = plan.parents.map((id) => `<@${id}>`).join(' & ');

  return runConsent(send, {
    answererId: target.id,
    title: '🧑‍🤝‍🧑 Family request',
    color: 0x2ecc71,
    description: `<@${actor.id}> wants to add <@${target.id}> as their **sibling**.\n👪 <@${plan.joinerId}> will join the family of ${parentList} as their child.\n\n**<@${target.id}>, do you accept?**`,
    yesLabel: 'Accept',
    yesEmoji: '💚',
    noLabel: 'Decline',
    noEmoji: '✖️',
    expiredText: `<@${target.id}> never answered <@${actor.id}>.`,
    noEmbed: simpleEmbed('✖️ Request declined', 0xe74c3c, `<@${target.id}> declined the sibling request from <@${actor.id}>.`),
    onYes: async () => {
      const latest = siblingPlan(guild.id, actor.id, target.id); // things may have changed while waiting
      if (latest.error) return simpleEmbed('ℹ️ Could not add', 0x95a5a6, latest.error);
      (families[guild.id] ??= {})[latest.joinerId] = [...latest.parents];
      saveFamilies();
      return simpleEmbed(
        '👫 New siblings!',
        0x2ecc71,
        `<@${actor.id}> and <@${target.id}> are now siblings. 🎉\n<@${latest.joinerId}> is now a child of ${latest.parents.map((id) => `<@${id}>`).join(' & ')}.\nSee it with \`/family tree\`.`
      );
    }
  });
}

function startFamilyRequest(send, guild, actor, target, role) {
  if (role === 'sibling') return startSiblingRequest(send, guild, actor, target);
  const parentId = role === 'child' ? actor.id : target.id;
  const childId = role === 'child' ? target.id : actor.id;
  const toAdd = parentsToAdd(guild.id, parentId, childId);
  const spouseNote = toAdd.length > 1 ? `\n💍 <@${toAdd[1]}> is married to <@${parentId}>, so they become a parent too.` : '';

  return runConsent(send, {
    answererId: target.id,
    title: role === 'child' ? '👶 Family request' : '👨‍👩‍👧 Family request',
    color: 0x2ecc71,
    description:
      role === 'child'
        ? `<@${actor.id}> wants to add <@${target.id}> as their **child**.${spouseNote}\n\n**<@${target.id}>, do you accept?**`
        : `<@${actor.id}> wants to add <@${target.id}> as their **parent**.${spouseNote}\n\n**<@${target.id}>, do you accept?**`,
    yesLabel: 'Accept',
    yesEmoji: '💚',
    noLabel: 'Decline',
    noEmoji: '✖️',
    expiredText: `<@${target.id}> never answered <@${actor.id}>.`,
    noEmbed: simpleEmbed('✖️ Request declined', 0xe74c3c, `<@${target.id}> declined the family request from <@${actor.id}>.`),
    onYes: async () => {
      const problem = familyError(guild.id, parentId, childId);
      if (problem) return simpleEmbed('ℹ️ Could not add', 0x95a5a6, problem);
      const guildFamilies = (families[guild.id] ??= {});
      const newParents = parentsToAdd(guild.id, parentId, childId);
      guildFamilies[childId] = [...new Set([...getParents(guild.id, childId), ...newParents])];
      saveFamilies();
      // chosen on purpose (a step-parent adopting counts too), so this no longer ends with a divorce
      if (newParents.map((p) => forgetStep(guild.id, childId, p)).some(Boolean)) saveFamilySteps();
      const who = parentsToAdd(guild.id, parentId, childId).map((id) => `<@${id}>`).join(' & ');
      return simpleEmbed('👨‍👩‍👧 The family grows!', 0x2ecc71, `${who} ${toAdd.length > 1 ? 'are' : 'is'} now ${toAdd.length > 1 ? 'the parents' : 'the parent'} of <@${childId}>. 🎉\nSee it with \`/family tree\`.`);
    }
  });
}

// Finds which one is the parent and which the child. Returns { parentId, childId } or { error }.
function findFamilyLink(guildId, actorId, targetId) {
  if (actorId === targetId) return { error: '💀 You cannot remove yourself.' };
  if (getParents(guildId, targetId).includes(actorId)) return { parentId: actorId, childId: targetId };
  if (getParents(guildId, actorId).includes(targetId)) return { parentId: targetId, childId: actorId };
  if (siblingRemovePlan(guildId, actorId, targetId).shared) {
    return { error: '👫 You two are siblings, not parent and child. Use `/family removesibling` instead.' };
  }
  return { error: '❌ You and that member are not parent and child.' };
}

// Returns an error text if this person cannot ask to remove a family member right now, otherwise null
function familyRemoveError(guild, actor, target) {
  if (target.bot) return '🤖 Bots do not have families, they have source code.';
  const link = findFamilyLink(guild.id, actor.id, target.id);
  if (link.error) return link.error;
  return null;
}

// Actually removes the link. A married couple is one family, so the parent's spouse is removed as a parent too
// (otherwise the child would still show up under the same couple in the tree).
function applyFamilyRemoval(guildId, parentId, childId) {
  const spouseId = getSpouseId(guildId, parentId);
  const toRemove = new Set([parentId]);
  if (spouseId && spouseId !== childId) toRemove.add(spouseId);

  const parents = getParents(guildId, childId).filter((id) => !toRemove.has(id));
  if (parents.length === 0) delete families[guildId]?.[childId];
  else families[guildId][childId] = parents;
  saveFamilies();
  if ([...toRemove].map((p) => forgetStep(guildId, childId, p)).some(Boolean)) saveFamilySteps();
  return [...toRemove];
}

// Removing a family member happens right away (no permission needed from the other member).
async function startFamilyRemoval(send, guild, actor, target) {
  const link = findFamilyLink(guild.id, actor.id, target.id);
  if (link.error) return send({ content: link.error, allowedMentions: { parse: [] } });
  const removed = applyFamilyRemoval(guild.id, link.parentId, link.childId);
  const who = removed.map((id) => `<@${id}>`).join(' & ');
  const embed = simpleEmbed(
    '✂️ Family member removed',
    0x95a5a6,
    `${who} ${removed.length > 1 ? 'are' : 'is'} no longer ${removed.length > 1 ? 'the parents' : 'the parent'} of <@${link.childId}>.\nThe family tree was updated. 🌳`
  );
  // Show the updated family tree right under the confirmation
  const tree = await buildFamilyTreePayload(guild, actor);
  return send({ embeds: [embed, ...(tree.embeds ?? [])], files: tree.files ?? [], allowedMentions: { parse: [] } });
}

// ---- Removing a sibling ----
// Siblings share a parent, so the member you pick leaves the parents you have in common
// (the same "remove someone from your family" as /family remove).
// Returns { error } or { shared } (the parents you have in common).
function siblingRemovePlan(guildId, actorId, targetId) {
  if (actorId === targetId) return { error: '💀 You cannot remove yourself.' };
  const mine = getParents(guildId, actorId);
  const shared = getParents(guildId, targetId).filter((p) => mine.includes(p));
  if (shared.length === 0) return { error: '❌ You and that member are not siblings.' };
  return { shared };
}

// The parents the member would stop being a child of: the shared ones, plus their spouses
// (a married couple is one family, otherwise the tree would still show them under the same couple)
function siblingLeavingParents(guildId, targetId, shared) {
  const parents = getParents(guildId, targetId);
  const leaving = new Set(shared);
  for (const p of shared) {
    const spouseId = getSpouseId(guildId, p);
    if (spouseId && parents.includes(spouseId)) leaving.add(spouseId);
  }
  return [...leaving];
}

// Returns an error text if this person cannot ask to remove a sibling right now, otherwise null
function siblingRemoveError(guild, actor, target) {
  if (target.bot) return '🤖 Bots do not have families, they have source code.';
  const plan = siblingRemovePlan(guild.id, actor.id, target.id);
  if (plan.error) return plan.error;
  return null;
}

// Actually removes the sibling. Returns { error } or { removed } (the parents they are no longer a child of).
function applySiblingRemoval(guildId, actorId, targetId) {
  const plan = siblingRemovePlan(guildId, actorId, targetId);
  if (plan.error) return plan;
  const before = getParents(guildId, targetId);
  for (const p of plan.shared) {
    if (getParents(guildId, targetId).includes(p)) applyFamilyRemoval(guildId, p, targetId);
  }
  const after = getParents(guildId, targetId);
  return { removed: before.filter((p) => !after.includes(p)) };
}

// Removing a sibling happens right away (no permission needed from the other member).
async function startSiblingRemoval(send, guild, actor, target) {
  const result = applySiblingRemoval(guild.id, actor.id, target.id);
  if (result.error) return send({ content: result.error, allowedMentions: { parse: [] } });
  const who = result.removed.map((id) => `<@${id}>`).join(' & ');
  const embed = simpleEmbed(
    '✂️ Sibling removed',
    0x95a5a6,
    `<@${target.id}> is no longer a child of ${who}, so <@${actor.id}> and <@${target.id}> are not siblings anymore.\nThe family tree was updated. 🌳`
  );
  // Show the updated family tree right under the confirmation
  const tree = await buildFamilyTreePayload(guild, actor);
  return send({ embeds: [embed, ...(tree.embeds ?? [])], files: tree.files ?? [], allowedMentions: { parse: [] } });
}

// ---------- Koya-style family tools (all free, no limits) ----------
// Relationships, lists of children / parents / siblings, the whole family size and the /family manage panel.
const FAMILY_MAX_UP = 12; // how many generations up the tree is searched

function ordinal(n) {
  const suffix = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (suffix[(v - 20) % 10] || suffix[v] || suffix[0]);
}

// "Grandparent" -> "Great-grandparent" -> "2x great-grandparent" ...
function greatLabel(extra, base) {
  if (extra <= 0) return base;
  const lower = base.toLowerCase();
  return extra === 1 ? `Great-${lower}` : `${extra}x great-${lower}`;
}

// m = generations up from A to the shared ancestor, n = generations down to B. Returns what B is to A.
function bloodLabel(m, n) {
  if (n === 0) return m === 1 ? 'Parent' : greatLabel(m - 2, 'Grandparent');
  if (m === 0) return n === 1 ? 'Child' : greatLabel(n - 2, 'Grandchild');
  if (m === 1 && n === 1) return 'Sibling';
  if (n === 1) return greatLabel(m - 2, 'Aunt/Uncle');
  if (m === 1) return greatLabel(n - 2, 'Niece/Nephew');
  const degree = Math.min(m, n) - 1;
  const removed = Math.abs(m - n);
  const times = removed === 1 ? 'once' : removed === 2 ? 'twice' : `${removed} times`;
  return `${ordinal(degree)} cousin${removed ? ` ${times} removed` : ''}`;
}

// id -> generations above `id` (the person themselves is 0)
function ancestorDistances(guildId, id) {
  const dist = new Map([[id, 0]]);
  let frontier = [id];
  for (let d = 1; d <= FAMILY_MAX_UP && frontier.length; d++) {
    const next = [];
    for (const x of frontier) {
      for (const p of getParents(guildId, x)) {
        if (!dist.has(p)) {
          dist.set(p, d);
          next.push(p);
        }
      }
    }
    frontier = next;
  }
  return dist;
}

// The closest shared ancestor of two people -> { m, n } or null when they are not blood related
function bloodRelation(guildId, aId, bId) {
  const da = ancestorDistances(guildId, aId);
  const db = ancestorDistances(guildId, bId);
  let best = null;
  for (const [ancestor, m] of da) {
    const n = db.get(ancestor);
    if (n === undefined) continue;
    if (!best || m + n < best.m + best.n) best = { m, n, ancestor };
  }
  return best;
}

// 'full' | 'half' | 'step' for two people who share a parent
function siblingKind(guildId, aId, bId) {
  const pa = getParents(guildId, aId);
  const pb = getParents(guildId, bId);
  const shared = pa.filter((p) => pb.includes(p));
  if (shared.length === 0) return null;
  if (shared.length === pa.length && shared.length === pb.length) return 'full';
  const viaStep = shared.every((p) => isStepLink(guildId, aId, p) || isStepLink(guildId, bId, p));
  return viaStep ? 'step' : 'half';
}

function getSiblings(guildId, id) {
  const result = new Map();
  for (const p of getParents(guildId, id)) {
    for (const kid of getChildren(guildId, p)) {
      if (kid !== id && !result.has(kid)) result.set(kid, siblingKind(guildId, id, kid));
    }
  }
  return [...result.entries()].map(([sid, kind]) => ({ id: sid, kind }));
}

// Everyone that is connected to `id` through parents, children and spouses (the whole family)
function familyNeighbours(guildId, id) {
  const edges = [...getParents(guildId, id).map((x) => [x, 'parent']), ...getChildren(guildId, id).map((x) => [x, 'child'])];
  const spouse = getSpouseId(guildId, id);
  if (spouse) edges.push([spouse, 'spouse']);
  return edges;
}

function familySize(guildId, id) {
  const seen = new Set([id]);
  const queue = [id];
  while (queue.length) {
    for (const [next] of familyNeighbours(guildId, queue.shift())) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen.size;
}

// Shortest way from A to B through the family -> [{ id, via }] (via = how you get to that person from the one before)
function familyPath(guildId, aId, bId, maxSteps = 14) {
  const prev = new Map([[aId, null]]);
  let frontier = [aId];
  for (let step = 0; step < maxSteps && frontier.length; step++) {
    const next = [];
    for (const x of frontier) {
      for (const [id, via] of familyNeighbours(guildId, x)) {
        if (prev.has(id)) continue;
        prev.set(id, { from: x, via });
        if (id === bId) {
          const path = [];
          for (let cur = bId; cur !== aId; cur = prev.get(cur).from) path.unshift({ id: cur, via: prev.get(cur).via });
          return [{ id: aId, via: null }, ...path];
        }
        next.push(id);
      }
    }
    frontier = next;
  }
  return null;
}

// What B is to A: { label } or null when they are not connected at all
function describeRelationship(guildId, aId, bId) {
  if (getSpouseId(guildId, aId) === bId) return { label: 'Spouse' };

  const blood = bloodRelation(guildId, aId, bId);
  if (blood) {
    let label = bloodLabel(blood.m, blood.n);
    if (label === 'Sibling') {
      const kind = siblingKind(guildId, aId, bId);
      label = kind === 'half' ? 'Half-sibling' : kind === 'step' ? 'Step-sibling' : 'Sibling';
    } else if (label === 'Parent' && isStepLink(guildId, aId, bId)) label = 'Step-parent';
    else if (label === 'Child' && isStepLink(guildId, bId, aId)) label = 'Step-child';
    return { label };
  }

  const spouseA = getSpouseId(guildId, aId);
  if (spouseA) {
    const r = bloodRelation(guildId, spouseA, bId); // a relative of my spouse
    if (r) return { label: `${bloodLabel(r.m, r.n)}-in-law` };
  }
  const spouseB = getSpouseId(guildId, bId);
  if (spouseB) {
    const r = bloodRelation(guildId, aId, spouseB); // the spouse of one of my relatives
    if (r) return { label: `${bloodLabel(r.m, r.n)}-in-law` };
  }
  return familyPath(guildId, aId, bId) ? { label: 'Distant relative' } : null;
}

function buildRelationshipEmbed(guild, a, b) {
  const gid = guild.id;
  if (a.bot || b.bot) return simpleEmbed('🤖 No family', 0x95a5a6, 'Bots do not have families, they have source code.');
  if (a.id === b.id) return simpleEmbed('🪞 That is the same person', 0x95a5a6, 'Pick two different members to see how they are related.');

  const rel = describeRelationship(gid, a.id, b.id);
  if (!rel) {
    return simpleEmbed('🔗 Relationship', 0x95a5a6, `<@${a.id}> and <@${b.id}> are not related (yet). 💞\nUse \`/marry\`, \`/family adopt\` or \`/family addparent\` to connect them.`);
  }
  const path = familyPath(gid, a.id, b.id);
  const pathText =
    path && path.length > 2
      ? `\n\n**Path**\n${path.map((p, i) => (i === 0 ? `<@${p.id}>` : `*${p.via}* <@${p.id}>`)).join(' → ')}`
      : '';
  return simpleEmbed(
    '🔗 Relationship',
    0x9b59b6,
    `<@${b.id}> is <@${a.id}>'s **${rel.label}**.${pathText}\n\n👥 Family size: **${familySize(gid, a.id)}**`
  );
}

// kind: 'children' | 'parent' | 'siblings'
function buildFamilyListEmbed(guild, user, kind) {
  const gid = guild.id;
  if (user.bot) return simpleEmbed('🤖 No family', 0x95a5a6, 'Bots do not have families, they have source code.');

  if (kind === 'children') {
    const kids = getChildren(gid, user.id);
    if (!kids.length) return simpleEmbed('👶 Children', 0x3498db, `<@${user.id}> has no children yet. Use \`/family adopt\` to add one.`);
    const lines = kids.map((kid) => {
      const other = getParents(gid, kid).find((p) => p !== user.id);
      return `• <@${kid}>${isStepLink(gid, kid, user.id) ? ' *(step-child)*' : ''}${other ? ` — with <@${other}>` : ''}`;
    });
    return simpleEmbed(`👶 Children (${kids.length})`, 0x3498db, `<@${user.id}>'s children:\n\n${lines.join('\n')}`);
  }

  if (kind === 'parent') {
    const parents = getParents(gid, user.id);
    if (!parents.length) return simpleEmbed('👪 Parents', 0x3498db, `<@${user.id}> has no parents yet. Use \`/family addparent\` to add one.`);
    const lines = parents.map((p) => `• <@${p}>${isStepLink(gid, user.id, p) ? ' *(step-parent)*' : ''}`);
    return simpleEmbed(`👪 Parents (${parents.length})`, 0x3498db, `<@${user.id}>'s parents:\n\n${lines.join('\n')}`);
  }

  const siblings = getSiblings(gid, user.id);
  if (!siblings.length) return simpleEmbed('👫 Siblings', 0x3498db, `<@${user.id}> has no siblings yet. Use \`/family addsibling\` to add one.`);
  const lines = siblings.map((s) => `• <@${s.id}>${s.kind === 'half' ? ' *(half-sibling)*' : s.kind === 'step' ? ' *(step-sibling)*' : ''}`);
  return simpleEmbed(`👫 Siblings (${siblings.length})`, 0x3498db, `<@${user.id}>'s siblings:\n\n${lines.join('\n')}`);
}

// The /family manage panel: your family at a glance, with menus to disown a child or run away from a parent
async function buildFamilyManagePayload(guild, user) {
  const gid = guild.id;
  const parents = getParents(gid, user.id);
  const kids = getChildren(gid, user.id);
  const siblings = getSiblings(gid, user.id);
  const spouse = getSpouseId(gid, user.id);
  const list = (ids, max = 8) => (ids.length ? ids.slice(0, max).map((i) => `<@${i}>`).join(', ') + (ids.length > max ? ` +${ids.length - max} more` : '') : '*none*');

  const name = await getDisplayName(guild, user.id);
  const embed = new EmbedBuilder()
    .setTitle(`👪 ${escapeMd(name)}'s Family`)
    .setColor(0x9b59b6)
    .setDescription('Open your tree with the button, or use the menus to remove someone from your family (it happens right away).')
    .addFields(
      { name: '💍 Spouse', value: spouse ? `<@${spouse}>` : '*none*' },
      { name: '👪 Parents', value: list(parents) },
      { name: '👶 Children', value: list(kids) },
      { name: '👫 Siblings', value: list(siblings.map((s) => s.id)) },
      { name: '👥 Family size', value: `${familySize(gid, user.id)}` }
    );

  const rows = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`fm:tree:${user.id}`).setLabel('Family tree').setEmoji('🌳').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`fm:refresh:${user.id}`).setLabel('Refresh').setEmoji('🔄').setStyle(ButtonStyle.Secondary)
    )
  ];
  const menu = async (action, placeholder, ids) => {
    const shown = ids.slice(0, 25);
    const names = await Promise.all(shown.map((id) => getDisplayName(guild, id)));
    return new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`fm:${action}:${user.id}`)
        .setPlaceholder(placeholder)
        .addOptions(shown.map((id, i) => ({ label: names[i].slice(0, 100), value: id })))
    );
  };
  if (kids.length) rows.push(await menu('disown', 'Disown a child…', kids));
  if (parents.length) rows.push(await menu('runaway', 'Run away from a parent…', parents));

  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

// Buttons and menus of the /family manage panel (only the person who opened it can use them)
async function handleFamilyManage(interaction) {
  const [, action, ownerId] = interaction.customId.split(':');
  if (interaction.user.id !== ownerId) return interaction.reply(hidden('❌ This is not your family panel. Open your own with `/family manage`.'));
  const guild = interaction.guild;

  try {
    if (action === 'tree') {
      await interaction.deferReply();
      const payload = await buildFamilyTreePayload(guild, interaction.user);
      return interaction.editReply({ ...payload, allowedMentions: { parse: [] } });
    }
    if (action === 'refresh') return interaction.update(await buildFamilyManagePayload(guild, interaction.user));

    if ((action === 'disown' || action === 'runaway') && interaction.isStringSelectMenu()) {
      const otherId = interaction.values[0];
      const [parentId, childId] = action === 'disown' ? [interaction.user.id, otherId] : [otherId, interaction.user.id];
      let note = '❌ That family link no longer exists.';
      if (getParents(guild.id, childId).includes(parentId)) {
        const removed = applyFamilyRemoval(guild.id, parentId, childId);
        note = `✂️ ${removed.map((id) => `<@${id}>`).join(' & ')} ${removed.length > 1 ? 'are' : 'is'} no longer ${removed.length > 1 ? 'the parents' : 'the parent'} of <@${childId}>.`;
      }
      await interaction.update(await buildFamilyManagePayload(guild, interaction.user));
      return interaction.followUp({ content: note, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
  } catch (err) {
    console.error('❌ Family panel failed:', err);
    if (!interaction.replied && !interaction.deferred) interaction.reply(hidden('❌ Something went wrong. Try `/family manage` again.')).catch(() => {});
  }
}

// /family disown: only your own children
function disownError(guild, actor, target) {
  if (target.bot) return '🤖 Bots do not have families, they have source code.';
  const gid = guild.id;
  if (target.id === actor.id) return '💀 You cannot disown yourself.';
  if (getParents(gid, target.id).includes(actor.id)) return null;
  if (getParents(gid, actor.id).includes(target.id)) return '👪 That is your **parent**, not your child. Use `/family runaway` instead.';
  return '❌ That member is not your child.';
}

// /family runaway: leave a parent. Returns { error } or { parentId }
function runawayPlan(guild, actor, parentUser) {
  const parents = getParents(guild.id, actor.id);
  if (!parents.length) return { error: '👪 You do not have a parent to run away from.' };
  if (parentUser) {
    if (parentUser.bot) return { error: '🤖 Bots do not have families, they have source code.' };
    if (!parents.includes(parentUser.id)) return { error: '❌ That member is not your parent.' };
    return { parentId: parentUser.id };
  }
  if (parents.length > 1) return { error: `👪 You have two parents (${parents.map((p) => `<@${p}>`).join(' & ')}). Pick one with the \`parent\` option.` };
  return { parentId: parents[0] };
}

// Builds the tree starting from `id`, listing children (and their spouses) below it
function buildFamilyNode(guildId, id, depth, seen, budget) {
  seen.add(id);
  const spouseId = getSpouseId(guildId, id); // only a real spouse is shown next to someone (no dashed "ex / co-parent" partner)
  const partnerKind = 'spouse';

  if (spouseId) seen.add(spouseId);
  const node = { id, spouseId, partnerKind, children: [] };
  if (depth >= 15) return node; // very deep families are still shown in full

  // a married couple is one family; an unmarried co-parent only shares the children they have with this person
  const kids = new Set([...getChildren(guildId, id), ...(spouseId && partnerKind === 'spouse' ? getChildren(guildId, spouseId) : [])]);
  for (const kid of kids) {
    if (seen.has(kid)) continue;
    if (budget.left <= 0) {
      budget.cut = true;
      break;
    }
    budget.left--;
    const child = buildFamilyNode(guildId, kid, depth + 1, seen, budget);
    // the child's other parent is not the one shown next to this person (e.g. an ex): say so under the child's name
    child.extraParentId = getParents(guildId, kid).find((p) => p !== id && p !== spouseId) ?? null;
    node.children.push(child);
  }
  return node;
}

// ---- Family tree image: soft pink background, profile pictures and names ----
const TREE = {
  avatar: 96, // profile picture diameter
  slot: 150, // width reserved for one person (picture + name)
  coupleGap: 14, // space between the two people of a married couple
  siblingGap: 28, // space between two family branches
  levelHeight: 230, // distance from one generation to the next
  margin: 60,
  header: 110
};
const TREE_FONT = 'sans-serif';
const TREE_BG = '#fbe9ee'; // soft blush pink background (change this color to restyle the tree)

function treeNodeWidth(n) {
  return n.spouseId ? TREE.slot * 2 + TREE.coupleGap : TREE.slot;
}

// Gives every node its subtree width, then its x (centre) and y (top of the picture)
function layoutFamilyNode(n, left, depth) {
  const kidsWidth = n.children.reduce((sum, c, i) => sum + subtreeWidth(c) + (i ? TREE.siblingGap : 0), 0);
  const width = Math.max(treeNodeWidth(n), kidsWidth);
  n.x = left + width / 2;
  n.y = TREE.header + TREE.margin / 2 + depth * TREE.levelHeight;
  let cursor = left + (width - kidsWidth) / 2;
  for (const c of n.children) {
    layoutFamilyNode(c, cursor, depth + 1);
    cursor += subtreeWidth(c) + TREE.siblingGap;
  }
  return width;
}
function subtreeWidth(n) {
  if (n._w === undefined) {
    const kids = n.children.reduce((sum, c, i) => sum + subtreeWidth(c) + (i ? TREE.siblingGap : 0), 0);
    n._w = Math.max(treeNodeWidth(n), kids);
  }
  return n._w;
}
const treeDepth = (n) => 1 + Math.max(0, ...n.children.map(treeDepth));

function fitText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = [...text];
  while (t.length > 1 && ctx.measureText(t.join('') + '…').width > maxWidth) t.pop();
  return t.join('') + '…';
}

function drawHeart(ctx, cx, cy, size, color) {
  const s = size / 2;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy + s * 0.9);
  ctx.bezierCurveTo(cx - s * 1.6, cy - s * 0.2, cx - s * 0.7, cy - s * 1.3, cx, cy - s * 0.4);
  ctx.bezierCurveTo(cx + s * 0.7, cy - s * 1.3, cx + s * 1.6, cy - s * 0.2, cx, cy + s * 0.9);
  ctx.closePath();
  ctx.fill();
}

function drawPerson(ctx, cx, top, person, highlight, caption) {
  const r = TREE.avatar / 2;
  const cy = top + r;

  // soft ring (blue for the member the tree was opened for)
  ctx.beginPath();
  ctx.arc(cx, cy, r + 4, 0, Math.PI * 2);
  ctx.fillStyle = highlight ? '#d9467a' : '#ffffff';
  ctx.fill();

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  if (person.avatar) {
    ctx.drawImage(person.avatar, cx - r, top, TREE.avatar, TREE.avatar);
  } else {
    ctx.fillStyle = '#d9a3b4';
    ctx.fillRect(cx - r, top, TREE.avatar, TREE.avatar);
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 40px ${TREE_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText([...person.name][0]?.toUpperCase() ?? '?', cx, cy);
  }
  ctx.restore();

  ctx.fillStyle = '#4a2433';
  ctx.font = `bold 20px ${TREE_FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(fitText(ctx, person.name, TREE.slot - 16), cx, top + TREE.avatar + 34);
  if (caption) {
    ctx.fillStyle = '#a0707f';
    ctx.font = `15px ${TREE_FONT}`;
    ctx.fillText(fitText(ctx, caption, TREE.slot - 6), cx, top + TREE.avatar + 55);
  }
}

async function buildFamilyTreePayload(guild, user) {
  const gid = guild.id;

  // Climb up to find the top of this person's family, so the whole family is shown (a married-in partner follows their spouse's side)
  let rootId = user.id;
  for (let i = 0; i < FAMILY_MAX_UP; i++) {
    const spouseId = getSpouseId(gid, rootId);
    const up = getParents(gid, rootId)[0] ?? (spouseId ? getParents(gid, spouseId)[0] : undefined);
    if (!up) break;
    rootId = up;
  }

  const budget = { left: 150, cut: false }; // up to 150 people in one picture, no paywall
  const root = buildFamilyNode(gid, rootId, 0, new Set(), budget);

  const ids = new Set();
  const collect = (n) => {
    ids.add(n.id);
    if (n.spouseId) ids.add(n.spouseId);
    if (n.extraParentId) ids.add(n.extraParentId);
    n.children.forEach(collect);
  };
  collect(root);

  // name + profile picture of everybody in the tree
  const people = new Map();
  await Promise.all(
    [...ids].map(async (id) => {
      const member = await guild.members.fetch(id).catch(() => null);
      const u = member?.user ?? (await guild.client.users.fetch(id).catch(() => null));
      const name = member?.displayName ?? u?.username ?? 'Someone';
      people.set(id, { name, avatar: u ? await loadAvatar(member ?? u) : null });
    })
  );
  const ownerName = people.get(user.id)?.name ?? (await getDisplayName(guild, user.id));

  const alone = root.children.length === 0 && !root.spouseId && rootId === user.id;
  if (alone) {
    return {
      embeds: [
        simpleEmbed(`🌳 ${escapeMd(ownerName)}'s Family Tree`, 0x2ecc71, 'No family yet! Use `/family adopt`, `/family addparent`, `/family addsibling` or `/marry` someone to start one. 💞')
      ]
    };
  }

  // size of the picture
  const totalWidth = subtreeWidth(root);
  const W = Math.max(Math.ceil(totalWidth + TREE.margin * 2), 620);
  const H = TREE.header + TREE.margin + treeDepth(root) * TREE.levelHeight - 40;
  layoutFamilyNode(root, (W - totalWidth) / 2, 0);

  // Very big families are drawn smaller so the picture always fits in one image
  const scale = Math.min(1, 8000 / Math.max(W, H));
  const canvas = createCanvas(Math.round(W * scale), Math.round(H * scale));
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.fillStyle = TREE_BG; // soft romantic pink background
  ctx.fillRect(0, 0, W, H);

  // title
  ctx.fillStyle = '#4a2433';
  ctx.font = `bold 38px ${TREE_FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(fitText(ctx, `${ownerName}'s Family Tree`, W - 80), W / 2, 62);
  ctx.strokeStyle = '#e9b8c6';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(W / 2 - 60, 84);
  ctx.lineTo(W / 2 + 60, 84);
  ctx.stroke();

  // lines first, so the pictures are drawn on top
  const line = '#d9a3b4';
  ctx.strokeStyle = line;
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  const drawLines = (n) => {
    const avatarMid = n.y + TREE.avatar / 2;
    if (n.spouseId) {
      const half = (TREE.slot + TREE.coupleGap) / 2;
      ctx.setLineDash(n.partnerKind === 'coparent' ? [9, 7] : []); // dashed = not married (anymore)
      ctx.beginPath();
      ctx.moveTo(n.x - half, avatarMid);
      ctx.lineTo(n.x + half, avatarMid);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (n.children.length) {
      const capOff = !n.spouseId && n.extraParentId ? 22 : 0; // a single person with a caption under the name: start the line lower
      const fromY = n.spouseId ? avatarMid + (n.partnerKind === 'coparent' ? 0 : 10) : n.y + TREE.avatar + 46 + capOff;
      const midY = n.y + TREE.avatar + 70 + capOff;
      const childTop = (c) => c.y - 6;
      ctx.beginPath();
      ctx.moveTo(n.x, fromY);
      ctx.lineTo(n.x, midY);
      const xs = n.children.map((c) => c.x);
      ctx.moveTo(Math.min(...xs, n.x), midY);
      ctx.lineTo(Math.max(...xs, n.x), midY);
      for (const c of n.children) {
        ctx.moveTo(c.x, midY);
        ctx.lineTo(c.x, childTop(c));
      }
      ctx.stroke();
    }
    n.children.forEach(drawLines);
  };
  drawLines(root);

  const drawNode = (n) => {
    const caption = n.extraParentId ? `also child of ${people.get(n.extraParentId)?.name ?? 'someone'}` : null;
    if (n.spouseId) {
      const half = (TREE.slot + TREE.coupleGap) / 2;
      drawPerson(ctx, n.x - half, n.y, people.get(n.id), n.id === user.id, caption);
      drawPerson(ctx, n.x + half, n.y, people.get(n.spouseId), n.spouseId === user.id);
      if (n.partnerKind === 'spouse') {
        const my = n.y + TREE.avatar / 2;
        ctx.beginPath();
        ctx.arc(n.x, my, 15, 0, Math.PI * 2);
        ctx.fillStyle = TREE_BG;
        ctx.fill();
        drawHeart(ctx, n.x, my, 22, '#e0527d');
      }
    } else {
      drawPerson(ctx, n.x, n.y, people.get(n.id), n.id === user.id, caption);
    }
    n.children.forEach(drawNode);
  };
  drawNode(root);

  if (budget.cut) {
    ctx.fillStyle = '#a57585';
    ctx.font = `18px ${TREE_FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText('… and more', W - 30, H - 20);
  }

  return {
    content: `👥 **${ids.size}** people in this family tree${budget.cut ? ' (the biggest branches are cut off)' : ''}`,
    files: [new AttachmentBuilder(canvas.toBuffer('image/png'), { name: 'family-tree.png' })]
  };
}

// ----- Random ship -----
// Only members the bot has seen (chatted since it started) can be picked, because the bot has no Server Members intent.
function pickRandomMembers(guild, count, excludeIds = []) {
  const pool = guild.members.cache.filter((m) => !m.user.bot && !excludeIds.includes(m.id)).map((m) => m.id);
  if (pool.length < count) return null;
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count);
}

async function buildRandomShipPayload(guild, userId) {
  const ids = userId ? [userId, ...(pickRandomMembers(guild, 1, [userId]) ?? [])] : pickRandomMembers(guild, 2);
  if (!ids || ids.length < 2) return { error: '😢 I have not seen enough members chatting yet. Try again after more people have talked!' };
  return { content: '🎲 **Random ship!**', ...(await buildShipPayload(guild, ids[0], ids[1], 'p')) };
}

// ---------- Anti-nuke (/antinuke) ----------
// Protects the server against raids and nukes (ideas taken from Protector and Guard style bots):
//  - RAID: a flood of brand new accounts joining -> invites paused, server locked down, raiders kicked
//  - SPAM RAID: many accounts sending the same message / leaked tokens -> channel locked, spam deleted
//  - NUKE: mass deleting channels or roles, mass bans/kicks, mass creating channels/roles/webhooks, by an account or a bot
//      -> burst limits (15 seconds) AND slow limits (1 hour), with a warning before the limit is reached
//      -> the offender is punished (strip roles / timeout / kick / ban, bots are quarantined)
//      -> the damage is undone: deleted channels and roles restored, bans reverted, the junk they created deleted
//  - GUARDS (optional): unauthorized bot additions and webhook creation
//  - BACKUPS: roles, channels and permissions are saved automatically so deleted roles and channels can come back
//  - PANIC MODE: lock the whole server by hand
//  - per-action whitelist, sensitivity levels, a log channel
// The bot needs: Manage Server, Manage Channels, Manage Roles, Kick Members, Ban Members, Moderate Members, View Audit Log,
// Manage Messages and Manage Webhooks, and its role must be ABOVE the roles it has to strip.
// Joins are only seen when the "Server Members Intent" is on (see the intents at the top).
const ANTINUKE_FILE = path.join(__dirname, 'antinuke.json');
const ANBACKUP_FILE = path.join(__dirname, 'antinuke_backups.json');

function loadJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {}; // file missing or invalid -> start empty
  }
}
const saveAntiNuke = () => fs.writeFileSync(ANTINUKE_FILE, JSON.stringify(antiNuke, null, 2));
const saveAnBackups = () => fs.writeFileSync(ANBACKUP_FILE, JSON.stringify(anBackups));

// { [guildId]: { enabled, threshold, punishment, logChannelId, guard: { bots, webhooks },
//                trusted: { [userId]: ['all'] | ['channels','roles','bans','kicks','webhooks','bots'] },
//                lockdown: null | { since, prevVerification, kicked },
//                lockedChannels: { [channelId]: { prev, at, reason } },
//                flagged: { [userId]: { since, kind, isBot, removedRoles } },
//                quarantined: { [botId]: { at, roles } } }
const antiNuke = loadJsonFile(ANTINUKE_FILE);
// { [guildId]: { at, roles: [...], channels: [...], members: { [userId]: [roleId] } } }
const anBackups = loadJsonFile(ANBACKUP_FILE);

function an(guildId) {
  const cfg = (antiNuke[guildId] ??= {});
  cfg.enabled ??= false;
  cfg.threshold ??= 'medium';
  cfg.punishment ??= 'strip';
  cfg.logChannelId ??= null;
  cfg.guard ??= { bots: false, webhooks: false };
  if (Array.isArray(cfg.trusted)) cfg.trusted = Object.fromEntries(cfg.trusted.map((id) => [id, ['all']])); // older versions saved a plain list
  cfg.trusted ??= {};
  cfg.lockdown ??= null;
  cfg.lockedChannels ??= {};
  cfg.flagged ??= {};
  cfg.quarantined ??= {};
  return cfg;
}

// Tune the sensitivity here (or with /antinuke threshold)
const AN = {
  RAID_WINDOW_MS: 30 * 1000, // look at joins from the last 30 seconds...
  RAID_JOINS: 8, // ...if this many NEW accounts joined, it is a raid
  NEW_ACCOUNT_DAYS: 7, // an account younger than this counts as new
  SPAM_WINDOW_MS: 10 * 1000, // spam is measured over 10 seconds
  SPAM_SAME_ACCOUNTS: 5, // this many different accounts sending the same message = spam raid
  TOKEN_MESSAGES: 3, // this many messages that contain a token = spam raid
  ACTION_WINDOW_MS: 15 * 1000, // burst: mass actions within 15 seconds
  HOUR_MS: 60 * 60 * 1000, // slow: mass actions within one hour
  LIMITS: { ChannelDelete: 3, ChannelCreate: 5, RoleDelete: 3, RoleCreate: 5, MemberBanAdd: 4, MemberKick: 5, WebhookCreate: 4 },
  HOURLY: { ChannelDelete: 8, ChannelCreate: 20, RoleDelete: 8, RoleCreate: 20, MemberBanAdd: 10, MemberKick: 15, WebhookCreate: 10 },
  UNDO_WINDOW_MS: 3 * 60 * 1000, // what the nuker did in the last 3 minutes is undone
  BACKUP_EVERY_MS: 30 * 60 * 1000 // automatic backup
};
const AN_LEVELS = { low: 1.7, medium: 1, high: 0.7, ultra: 0.5 }; // multiplies every limit: lower = stricter
const AN_VERIFICATION_VERY_HIGH = 4;
const AN_WATCHED = new Map([
  [AuditLogEvent.ChannelDelete, 'ChannelDelete'],
  [AuditLogEvent.ChannelCreate, 'ChannelCreate'],
  [AuditLogEvent.RoleDelete, 'RoleDelete'],
  [AuditLogEvent.RoleCreate, 'RoleCreate'],
  [AuditLogEvent.MemberBanAdd, 'MemberBanAdd'],
  [AuditLogEvent.MemberKick, 'MemberKick'],
  [AuditLogEvent.WebhookCreate, 'WebhookCreate']
]);
const AN_CATEGORY = { ChannelDelete: 'channels', ChannelCreate: 'channels', RoleDelete: 'roles', RoleCreate: 'roles', MemberBanAdd: 'bans', MemberKick: 'kicks', WebhookCreate: 'webhooks' };
const AN_KIND_TEXT = {
  ChannelDelete: 'deleting channels',
  ChannelCreate: 'creating lots of channels',
  RoleDelete: 'deleting roles',
  RoleCreate: 'creating lots of roles',
  MemberBanAdd: 'mass banning',
  MemberKick: 'mass kicking',
  WebhookCreate: 'creating lots of webhooks'
};
const AN_TOKEN_RE = /[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,40}|mfa\.[A-Za-z0-9_-]{80,}/;

const anLevel = (cfg) => AN_LEVELS[cfg.threshold] ?? 1;
const anLimit = (cfg, kind, hourly = false) => Math.max(2, Math.round((hourly ? AN.HOURLY : AN.LIMITS)[kind] * anLevel(cfg)));
const anRaidJoins = (cfg) => Math.max(3, Math.round(AN.RAID_JOINS * anLevel(cfg)));

// In-memory trackers (reset when the bot restarts)
const anJoins = new Map(); // guildId -> [{ id, at, young }]
const anSpam = new Map(); // channelId -> [{ userId, key, at, msg, isToken }]
const anActions = new Map(); // `${guildId}:${executorId}:${kind}` -> [timestamps within the last hour]
const anNukeLog = new Map(); // `${guildId}:${executorId}` -> what that account did recently
const anSnapshots = new Map(); // deleted channelId -> { snap, messages, at }
const anMsgCache = new Map(); // channelId -> last messages (only while anti-nuke is on, deleted messages are removed again)
const anThrottle = new Map(); // misc "do not repeat this too often" timers

const anOnce = (key, ms) => {
  const now = Date.now();
  if (now - (anThrottle.get(key) ?? 0) < ms) return false;
  anThrottle.set(key, now);
  return true;
};
const anLog = (guildId, executorId) => {
  const key = `${guildId}:${executorId}`;
  if (!anNukeLog.has(key)) anNukeLog.set(key, { deleted: [], created: [], rolesDeleted: [], rolesCreated: [], bans: [], webhooks: [] });
  return anNukeLog.get(key);
};

// category: null = only "all" counts (raids, spam), otherwise one of channels | roles | bans | kicks | webhooks | bots
function isTrusted(guild, userId, category = null) {
  if (userId === client.user?.id || userId === guild.ownerId || GLOBAL_ADMIN_IDS.includes(userId)) return true;
  const entry = an(guild.id).trusted[userId];
  return Boolean(entry && (entry.includes('all') || (category && entry.includes(category))));
}

// Tells the log channel (if set), the mod log and DMs the server owner
async function anAlert(guild, title, details, color = 0xe74c3c) {
  const cfg = an(guild.id);
  const embed = new EmbedBuilder().setTitle(`🚨 ${title}`).setColor(color).setDescription(`${details}`.slice(0, 4000)).setFooter({ text: guild.name }).setTimestamp();

  if (cfg.logChannelId) {
    const channel = guild.channels.cache.get(cfg.logChannelId);
    if (channel?.isTextBased()) await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => {});
  }
  logMod(guild, 'Anti-nuke', title, details, color);
  if (!anOnce(`dm:${guild.id}`, 15000)) return;
  try {
    const owner = await guild.fetchOwner();
    await owner.send({ embeds: [embed] });
  } catch {
    // owner DMs closed
  }
}

async function setInvitesPaused(guild, paused) {
  if (typeof guild.disableInvites === 'function') return guild.disableInvites(paused);
  const features = new Set(guild.features);
  if (paused) features.add('INVITES_DISABLED');
  else features.delete('INVITES_DISABLED');
  return guild.edit({ features: [...features] });
}

// ----- backups: roles, channels and permissions (no messages) -----
async function createAnBackup(guild, { force = false } = {}) {
  const old = anBackups[guild.id];
  const roles = [...guild.roles.cache.values()]
    .filter((r) => r.id !== guild.id && !r.managed)
    .map((r) => ({ id: r.id, name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions.bitfield.toString(), position: r.position }));
  const channels = [...guild.channels.cache.values()].map(anSnapshotChannel);

  // never overwrite a good backup with a server that was just emptied
  if (!force && old && (channels.length < old.channels.length * 0.7 || roles.length < old.roles.length * 0.7)) {
    return { skipped: 'The server has much less than the saved backup, so I kept the old backup.' };
  }

  const members = {};
  if (guild.memberCount <= 2000 && process.env.DISABLE_MEMBERS_INTENT !== 'true') {
    await guild.members.fetch().catch(() => null);
    const saved = new Set(roles.map((r) => r.id));
    for (const member of guild.members.cache.values()) {
      const have = member.roles.cache.filter((r) => saved.has(r.id)).map((r) => r.id);
      if (have.length) members[member.id] = have;
    }
  }
  anBackups[guild.id] = { at: Date.now(), roles, channels, members };
  saveAnBackups();
  return { roles: roles.length, channels: channels.length, members: Object.keys(members).length };
}

// Recreates roles that were deleted. roleIds = which ones. Returns { restored, roleMap: oldId -> newId }
async function anRestoreRoles(guild, roleIds, roleMap = new Map()) {
  const backup = anBackups[guild.id];
  if (!backup) return { restored: 0, noBackup: true, roleMap };
  const wanted = backup.roles.filter((r) => roleIds.includes(r.id) && !guild.roles.cache.has(r.id)).sort((a, b) => a.position - b.position);
  let restored = 0;
  for (const info of wanted) {
    const role = await guild.roles
      .create({ name: info.name, color: info.color, hoist: info.hoist, mentionable: info.mentionable, permissions: BigInt(info.permissions), reason: 'Anti-nuke: restoring a deleted role' })
      .catch(() => null);
    if (!role) continue;
    restored++;
    roleMap.set(info.id, role.id);
    const top = guild.members.me?.roles.highest.position ?? 1;
    await role.setPosition(Math.max(1, Math.min(info.position, top - 1))).catch(() => {});
    const holders = Object.entries(backup.members ?? {}).filter(([, ids]) => ids.includes(info.id)).map(([uid]) => uid).slice(0, 300);
    for (const uid of holders) {
      const member = guild.members.cache.get(uid) ?? (await guild.members.fetch(uid).catch(() => null));
      if (member) await member.roles.add(role, 'Anti-nuke: restoring a deleted role').catch(() => {});
    }
  }
  return { restored, roleMap };
}

// A restored role lost its channel permissions when it was deleted: give them back
async function anReapplyOverwrites(guild, roleMap, idMap = new Map()) {
  const backup = anBackups[guild.id];
  if (!backup || !roleMap.size) return;
  for (const snap of backup.channels) {
    const channel = guild.channels.cache.get(snap.id) ?? guild.channels.cache.get(idMap.get(snap.id));
    if (!channel?.permissionOverwrites) continue;
    for (const o of snap.overwrites) {
      const newId = roleMap.get(o.id);
      if (!newId || o.type !== 0 || channel.permissionOverwrites.cache.has(newId)) continue;
      const perms = {};
      for (const name of new PermissionsBitField(BigInt(o.allow)).toArray()) perms[name] = true;
      for (const name of new PermissionsBitField(BigInt(o.deny)).toArray()) perms[name] = false;
      await channel.permissionOverwrites.edit(newId, perms, { reason: 'Anti-nuke: restoring role permissions' }).catch(() => {});
    }
  }
}

// ----- raid: lots of new accounts joining (or panic mode by hand) -----
async function startLockdown(guild, raiderIds, headline) {
  const cfg = an(guild.id);
  if (cfg.lockdown) return false;
  cfg.lockdown = { since: Date.now(), prevVerification: guild.verificationLevel, kicked: 0 };
  saveAntiNuke();

  const steps = [];
  try {
    await setInvitesPaused(guild, true);
    steps.push('⏸️ Invites are **paused**');
  } catch {
    steps.push('⚠️ I could not pause the invites (I need **Manage Server**)');
  }
  try {
    if (guild.verificationLevel < AN_VERIFICATION_VERY_HIGH) await guild.setVerificationLevel(AN_VERIFICATION_VERY_HIGH, 'Anti-nuke lockdown');
    steps.push('🔐 Verification level raised to the highest');
  } catch {
    steps.push('⚠️ I could not raise the verification level');
  }

  let kicked = 0;
  for (const id of raiderIds) {
    const member = guild.members.cache.get(id) ?? (await guild.members.fetch(id).catch(() => null));
    if (!member || isTrusted(guild, id) || !member.kickable) continue;
    if (await member.kick('Anti-nuke: raid detected').then(() => true).catch(() => false)) kicked++;
  }
  cfg.lockdown.kicked += kicked;
  saveAntiNuke();
  if (raiderIds.length) steps.push(`👢 Kicked **${kicked}** raider${kicked === 1 ? '' : 's'}`);
  steps.push('🚪 Everyone who joins during the lockdown is kicked');
  await anAlert(guild, headline, `${steps.join('\n')}\n\nWhen it is safe, an admin uses \`/antinuke clear\` to open the server again.`);
  return true;
}

client.on(Events.GuildMemberAdd, async (member) => {
  try {
    const guild = member.guild;
    const cfg = antiNuke[guild.id];
    if (!cfg?.enabled) return;

    // During a lockdown nobody new is allowed in
    if (cfg.lockdown) {
      if (isTrusted(guild, member.id)) return;
      if (await member.kick('Anti-nuke: the server is on lockdown').then(() => true).catch(() => false)) cfg.lockdown.kicked = (cfg.lockdown.kicked ?? 0) + 1;
      return;
    }
    if (member.user.bot) return;

    const now = Date.now();
    const young = now - member.user.createdTimestamp < AN.NEW_ACCOUNT_DAYS * 24 * 60 * 60 * 1000;
    const list = (anJoins.get(guild.id) ?? []).filter((j) => now - j.at < AN.RAID_WINDOW_MS);
    list.push({ id: member.id, at: now, young });
    anJoins.set(guild.id, list);

    const youngJoins = list.filter((j) => j.young);
    if (youngJoins.length >= anRaidJoins(cfg)) {
      anJoins.delete(guild.id);
      await startLockdown(guild, youngJoins.map((j) => j.id), `Raid detected: ${youngJoins.length} new accounts joined within ${AN.RAID_WINDOW_MS / 1000} seconds`);
    }
  } catch (err) {
    console.error('❌ Anti-nuke join check failed:', err);
  }
});

// ----- spam raid: many accounts sending the same thing / tokens -----
const AN_LOCK_PERMS = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads', 'AddReactions'];
const AN_TEXT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum];

async function lockChannel(channel, reason, notice = null) {
  const cfg = an(channel.guild.id);
  if (cfg.lockedChannels[channel.id]) return false;
  const everyone = channel.guild.roles.everyone;
  const overwrite = channel.permissionOverwrites.cache.get(everyone.id);
  const prev = {};
  for (const perm of AN_LOCK_PERMS) {
    const bit = PermissionsBitField.Flags[perm];
    prev[perm] = overwrite?.allow.has(bit) ? true : overwrite?.deny.has(bit) ? false : null; // remember what it was
  }
  if (notice) await channel.send(notice).catch(() => {}); // say it BEFORE locking, afterwards the bot may not be able to talk here
  await channel.permissionOverwrites.edit(everyone, Object.fromEntries(AN_LOCK_PERMS.map((p) => [p, false])), { reason: `Anti-nuke: ${reason}` });
  cfg.lockedChannels[channel.id] = { prev, at: Date.now(), reason };
  saveAntiNuke();
  return true;
}

async function openChannel(channel) {
  const cfg = an(channel.guild.id);
  const entry = cfg.lockedChannels[channel.id];
  if (!entry) return false;
  await channel.permissionOverwrites.edit(channel.guild.roles.everyone, entry.prev, { reason: 'Anti-nuke: channel opened again' });
  delete cfg.lockedChannels[channel.id];
  saveAntiNuke();
  channel.send('🔓 This channel is open again.').catch(() => {});
  return true;
}

const anNormalize = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200);

// Returns true when the message was removed as spam
async function handleAntiNukeMessage(message) {
  const guild = message.guild;
  const cfg = antiNuke[guild.id];
  if (!cfg?.enabled) return false;

  // Keep the last messages of every channel (in memory only) so a deleted channel can be restored with them
  if ((message.content || message.attachments.size) && !message.system) {
    const cached = anMsgCache.get(message.channelId) ?? [];
    cached.push({
      id: message.id,
      authorName: message.member?.displayName ?? message.author.username,
      avatar: message.author.displayAvatarURL({ size: 128 }),
      content: (message.content ?? '').slice(0, 1500),
      files: [...message.attachments.values()].map((a) => a.url)
    });
    if (cached.length > 30) cached.shift();
    anMsgCache.set(message.channelId, cached);
  }

  if (isTrusted(guild, message.author.id)) return false;
  if (message.member?.permissions.has([PermissionsBitField.Flags.ManageMessages]) || message.member?.permissions.has(PermissionsBitField.Flags.Administrator)) return false;

  const now = Date.now();
  const content = message.content ?? '';
  const isToken = AN_TOKEN_RE.test(content);
  const key = anNormalize(content);
  const list = (anSpam.get(message.channelId) ?? []).filter((e) => now - e.at < AN.SPAM_WINDOW_MS);
  list.push({ userId: message.author.id, key, at: now, msg: message, isToken });
  anSpam.set(message.channelId, list);

  const sameAccounts = Math.max(3, Math.round(AN.SPAM_SAME_ACCOUNTS * anLevel(cfg)));
  const sameKey = key.length >= 3 ? list.filter((e) => e.key === key) : [];
  const floodTrigger = new Set(sameKey.map((e) => e.userId)).size >= sameAccounts;
  const tokenTrigger = list.filter((e) => e.isToken).length >= AN.TOKEN_MESSAGES;

  if (!floodTrigger && !tokenTrigger) {
    if (isToken) {
      message.delete().catch(() => {}); // a leaked token should never stay visible
      return true;
    }
    return false;
  }

  // Spam raid: lock the channel and wipe the spam
  const spam = list.filter((e) => (floodTrigger && e.key === key) || e.isToken);
  anSpam.set(message.channelId, list.filter((e) => !spam.includes(e)));
  const channel = message.channel;
  const locked = await lockChannel(
    channel,
    floodTrigger ? 'many accounts sending the same message' : 'tokens being sent',
    '🔒 **This channel was locked by anti-nuke** because of a spam raid. The spam was deleted. Admins can open it again with `/antinuke open`.'
  ).catch((err) => {
    console.error('❌ Anti-nuke could not lock the channel:', err.message);
    return false;
  });
  await channel.bulkDelete(spam.map((e) => e.msg.id), true).catch(() => {});
  if (locked) {
    const accounts = new Set(spam.map((e) => e.userId)).size;
    await anAlert(
      guild,
      'Spam raid: channel locked',
      `<#${channel.id}> was locked and **${spam.length}** spam message${spam.length === 1 ? '' : 's'} from **${accounts}** account${accounts === 1 ? '' : 's'} were deleted (${floodTrigger ? 'the same message from many accounts' : 'tokens'}).\nUse \`/antinuke open channel:#${channel.name}\` to open it again.`,
      0xe67e22
    );
  }
  return true;
}

// Deleted messages must not come back in a restored channel
client.on(Events.MessageDelete, (message) => {
  const list = anMsgCache.get(message.channelId);
  if (list) anMsgCache.set(message.channelId, list.filter((m) => m.id !== message.id));
});
client.on(Events.MessageBulkDelete, (messages, channel) => {
  const list = anMsgCache.get(channel.id);
  if (list) anMsgCache.set(channel.id, list.filter((m) => !messages.has(m.id)));
});
client.on(Events.MessageUpdate, (_old, message) => {
  const entry = anMsgCache.get(message.channelId)?.find((m) => m.id === message.id);
  if (entry && message.content != null) entry.content = message.content.slice(0, 1500);
});

// ----- nuke: mass actions by one account or bot -----
function anSnapshotChannel(channel) {
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    topic: channel.topic ?? null,
    nsfw: channel.nsfw ?? false,
    parentId: channel.parentId ?? null,
    position: channel.rawPosition ?? 0,
    rateLimitPerUser: channel.rateLimitPerUser ?? 0,
    bitrate: channel.bitrate ?? null,
    userLimit: channel.userLimit ?? null,
    rtcRegion: channel.rtcRegion ?? null,
    defaultAutoArchiveDuration: channel.defaultAutoArchiveDuration ?? null,
    overwrites: [...(channel.permissionOverwrites?.cache.values() ?? [])].map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() }))
  };
}

// Remember every deleted channel for a few minutes so it can be rebuilt
client.on(Events.ChannelDelete, (channel) => {
  if (!channel.guild || !antiNuke[channel.guild.id]?.enabled) return;
  anSnapshots.set(channel.id, { guildId: channel.guild.id, snap: anSnapshotChannel(channel), messages: [...(anMsgCache.get(channel.id) ?? [])], at: Date.now() });
  anMsgCache.delete(channel.id);
});

async function anRestoreMessages(channel, messages) {
  if (!messages.length || !channel.isTextBased?.() || !channel.createWebhook) return;
  const clean = (name) => String(name).replace(/clyde|discord/gi, '*').slice(0, 80) || 'user';
  const hook = await channel.createWebhook({ name: 'Anti-nuke restore', reason: 'Anti-nuke: restoring messages' }).catch(() => null);
  if (!hook) {
    const text = messages.map((m) => `**${m.authorName}:** ${m.content || '*(attachment)*'}`).join('\n').slice(-3800);
    await channel.send({ embeds: [new EmbedBuilder().setTitle('♻️ Channel restored by anti-nuke').setDescription(text).setColor(0x2ecc71)], allowedMentions: { parse: [] } }).catch(() => {});
    return;
  }
  try {
    await hook.send({ content: '♻️ **This channel was restored by anti-nuke.** Here are the last messages from before it was deleted:', allowedMentions: { parse: [] } });
    for (const m of messages) {
      const body = [m.content, ...m.files].filter(Boolean).join('\n').slice(0, 2000) || '*(empty)*';
      await hook.send({ username: clean(m.authorName), avatarURL: m.avatar, content: body, allowedMentions: { parse: [] } }).catch(() => {});
    }
  } finally {
    await hook.delete().catch(() => {});
  }
}

async function anRestoreChannel(guild, entry, idMap, roleMap = new Map()) {
  const snap = entry.snap;
  const parentId = snap.parentId ? idMap.get(snap.parentId) ?? (guild.channels.cache.has(snap.parentId) ? snap.parentId : null) : null;
  const overwrites = snap.overwrites
    .map((o) => ({ ...o, id: o.type === 0 ? roleMap.get(o.id) ?? o.id : o.id })) // a restored role has a new id
    .filter((o) => (o.type === 0 ? guild.roles.cache.has(o.id) : guild.members.cache.has(o.id)))
    .map((o) => ({ id: o.id, type: o.type, allow: BigInt(o.allow), deny: BigInt(o.deny) }));

  const textLike = AN_TEXT_TYPES.includes(snap.type);
  const voiceLike = [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(snap.type);
  const options = { name: snap.name, type: snap.type, parent: parentId ?? undefined, position: snap.position, permissionOverwrites: overwrites, reason: 'Anti-nuke: restoring a deleted channel' };
  if (textLike) Object.assign(options, { topic: snap.topic ?? undefined, nsfw: snap.nsfw, rateLimitPerUser: snap.rateLimitPerUser });
  if (voiceLike) Object.assign(options, { userLimit: snap.userLimit ?? undefined, rtcRegion: snap.rtcRegion ?? undefined, bitrate: snap.bitrate ?? undefined });

  let created;
  try {
    created = await guild.channels.create(options);
  } catch {
    // some setting is not allowed any more (for example the bitrate): try again with the basics
    created = await guild.channels.create({ name: snap.name, type: snap.type, parent: parentId ?? undefined, permissionOverwrites: overwrites, reason: options.reason }).catch(() => null);
  }
  if (!created) return null;
  idMap.set(snap.id, created.id);
  anSnapshots.delete(snap.id);
  if (textLike && entry.messages?.length) await anRestoreMessages(created, entry.messages);
  return created;
}

// Rebuilds deleted channels (categories first, so their channels go back inside them)
async function anRestoreChannels(guild, channelIds, roleMap = new Map(), idMap = new Map()) {
  const entries = channelIds.map((id) => anSnapshots.get(id)).filter(Boolean);
  entries.sort((a, b) => (b.snap.type === ChannelType.GuildCategory) - (a.snap.type === ChannelType.GuildCategory) || a.snap.position - b.snap.position);
  let restored = 0;
  for (const entry of entries) {
    if (await anRestoreChannel(guild, entry, idMap, roleMap).catch(() => null)) restored++;
  }
  return restored;
}

// Manual restore from the saved backup: brings back every role and channel that is missing
async function anRestoreFromBackup(guild) {
  const backup = anBackups[guild.id];
  if (!backup) return null;
  const roleMap = new Map();
  const idMap = new Map();

  const missingRoles = backup.roles.filter((r) => !guild.roles.cache.has(r.id) && !guild.roles.cache.some((x) => x.name === r.name));
  const roles = await anRestoreRoles(guild, missingRoles.map((r) => r.id), roleMap);

  const present = (snap) => guild.channels.cache.has(snap.id) || guild.channels.cache.some((c) => c.name === snap.name && c.type === snap.type);
  const missingChannels = backup.channels.filter((snap) => !present(snap));
  missingChannels.sort((a, b) => (b.type === ChannelType.GuildCategory) - (a.type === ChannelType.GuildCategory) || a.position - b.position);
  let channels = 0;
  for (const snap of missingChannels) {
    if (await anRestoreChannel(guild, { snap, messages: [] }, idMap, roleMap).catch(() => null)) channels++;
  }
  await anReapplyOverwrites(guild, roleMap, idMap);
  await createAnBackup(guild, { force: true }); // ids changed, save the new state
  return { roles: roles.restored, missingRoles: missingRoles.length, channels, missingChannels: missingChannels.length };
}

async function anStripMember(guild, member) {
  const keep = member.roles.cache.filter((r) => r.id !== guild.id && (r.managed || !r.editable)); // roles that cannot be removed stay
  const removed = member.roles.cache.filter((r) => r.id !== guild.id && !keep.has(r.id));
  await member.roles.set([...keep.keys()], 'Anti-nuke: compromised account');
  return { removed: [...removed.values()], stuck: [...keep.values()].filter((r) => !r.managed) };
}

// Bots keep their place but lose every permission: their own (managed) role is emptied, other roles are taken away
async function anQuarantineBot(guild, member, cfg) {
  const record = { at: Date.now(), roles: [] };
  for (const role of member.roles.cache.values()) {
    if (role.id === guild.id) continue;
    record.roles.push({ id: role.id, name: role.name, managed: role.managed, perms: role.permissions.bitfield.toString() });
    try {
      if (role.managed && role.editable) await role.setPermissions(0n, 'Anti-nuke: quarantined bot');
      else if (!role.managed && role.editable) await member.roles.remove(role, 'Anti-nuke: quarantined bot');
    } catch {
      // cannot change this role
    }
  }
  cfg.quarantined[member.id] = record;
  return record;
}

// The punishment chosen with /antinuke punishment (roles are always taken away first)
async function anPunish(guild, executorId, member, isBot, cfg) {
  const steps = [];
  const mode = cfg.punishment;
  const reason = 'Anti-nuke: mass destructive actions';

  if (!member) {
    steps.push('⚠️ That account is no longer in the server');
    if (mode === 'ban') await guild.members.ban(executorId, { reason }).then(() => steps.push('🔨 Banned'), () => {});
    return steps;
  }
  if (isBot) {
    const record = await anQuarantineBot(guild, member, cfg);
    steps.push(`🔒 Bot **quarantined**: ${record.roles.length} role${record.roles.length === 1 ? '' : 's'} emptied or removed`);
  } else {
    try {
      const { removed, stuck } = await anStripMember(guild, member);
      cfg.flagged[executorId].removedRoles = removed.map((r) => r.id);
      steps.push(`🧹 Stripped **${removed.length}** role${removed.length === 1 ? '' : 's'}: ${removed.map((r) => r.name).join(', ') || '—'}`);
      if (stuck.length) steps.push(`⚠️ I could not remove (my role is too low): ${stuck.map((r) => r.name).join(', ')}`);
    } catch (err) {
      steps.push(`⚠️ I could not strip their roles (${err.message}). Move my role **above** theirs.`);
    }
    if (mode === 'timeout') {
      await member.timeout(28 * 24 * 60 * 60 * 1000, reason).then(() => steps.push('🤐 Timed out for 28 days'), () => steps.push('⚠️ I could not time them out'));
    }
  }
  if (mode === 'kick') await member.kick(reason).then(() => steps.push('👢 Kicked'), () => steps.push('⚠️ I could not kick them'));
  if (mode === 'ban') await member.ban({ reason }).then(() => steps.push('🔨 Banned'), () => steps.push('⚠️ I could not ban them'));
  return steps;
}

async function anDeleteWebhook(webhookId) {
  const hook = await client.fetchWebhook(webhookId).catch(() => null);
  if (hook) await hook.delete('Anti-nuke: webhook made by a nuker').catch(() => {});
  return Boolean(hook);
}

async function handleNuker(guild, executorId, kind, why) {
  const cfg = an(guild.id);
  if (cfg.flagged[executorId]) return;

  const user = await client.users.fetch(executorId).catch(() => null);
  const isBot = Boolean(user?.bot);
  cfg.flagged[executorId] = { since: Date.now(), kind, isBot, removedRoles: [] };
  saveAntiNuke();

  const member = guild.members.cache.get(executorId) ?? (await guild.members.fetch(executorId).catch(() => null));
  const steps = await anPunish(guild, executorId, member, isBot, cfg);

  // Undo the damage of the last minutes
  const now = Date.now();
  const log = anLog(guild.id, executorId);
  const window = why.includes('hour') ? AN.HOUR_MS : AN.UNDO_WINDOW_MS; // a slow nuke is undone for the whole hour
  const recent = (list) => [...new Set(list.filter((d) => now - d.at < window).map((d) => d.id))];

  const roleMap = new Map();
  const deletedRoles = recent(log.rolesDeleted);
  if (deletedRoles.length) {
    const result = await anRestoreRoles(guild, deletedRoles, roleMap);
    steps.push(
      result.noBackup
        ? `⚠️ ${deletedRoles.length} role${deletedRoles.length === 1 ? ' was' : 's were'} deleted but there is no backup (use \`/antinuke backup create\`)`
        : `♻️ Restored **${result.restored}/${deletedRoles.length}** deleted role${deletedRoles.length === 1 ? '' : 's'}`
    );
  }
  const deletedChannels = recent(log.deleted);
  const idMap = new Map();
  if (deletedChannels.length) {
    const restored = await anRestoreChannels(guild, deletedChannels, roleMap, idMap);
    steps.push(`♻️ Restored **${restored}/${deletedChannels.length}** deleted channel${deletedChannels.length === 1 ? '' : 's'} with their permissions and recent messages`);
  }
  if (roleMap.size) await anReapplyOverwrites(guild, roleMap, idMap);

  const createdChannels = recent(log.created);
  let removed = 0;
  for (const id of createdChannels) {
    const channel = guild.channels.cache.get(id);
    if (channel && (await channel.delete('Anti-nuke: channel made by a nuker').then(() => true).catch(() => false))) removed++;
  }
  if (createdChannels.length) steps.push(`🗑️ Deleted **${removed}** channel${removed === 1 ? '' : 's'} that the nuker created`);

  const createdRoles = recent(log.rolesCreated);
  let removedRoles = 0;
  for (const id of createdRoles) {
    const role = guild.roles.cache.get(id);
    if (role && (await role.delete('Anti-nuke: role made by a nuker').then(() => true).catch(() => false))) removedRoles++;
  }
  if (createdRoles.length) steps.push(`🗑️ Deleted **${removedRoles}** role${removedRoles === 1 ? '' : 's'} that the nuker created`);

  const hooks = recent(log.webhooks);
  let removedHooks = 0;
  for (const id of hooks) if (await anDeleteWebhook(id)) removedHooks++;
  if (hooks.length) steps.push(`🗑️ Deleted **${removedHooks}** webhook${removedHooks === 1 ? '' : 's'} that the nuker created`);

  const banned = recent(log.bans);
  let unbanned = 0;
  for (const id of banned) {
    if (await guild.members.unban(id, 'Anti-nuke: ban made by a nuker').then(() => true).catch(() => false)) unbanned++;
  }
  if (banned.length) steps.push(`↩️ Reverted **${unbanned}/${banned.length}** ban${banned.length === 1 ? '' : 's'}`);
  saveAntiNuke();

  await anAlert(
    guild,
    isBot ? 'Nuke bot stopped' : 'Compromised account stopped',
    `${isBot ? 'Bot' : 'Account'} <@${executorId}> (${user?.tag ?? executorId}) was seen **${AN_KIND_TEXT[kind]}** (${why}).\n\n${steps.join('\n')}\n\nAfter you have checked everything, \`/antinuke clear\` resets the alarm.`
  );
}

// Warning before the limit (the account gets a DM, the admins see it in the log)
async function anWarn(guild, executorId, kind, count, limit, span) {
  if (!anOnce(`warn:${guild.id}:${executorId}:${kind}`, 60000)) return;
  const user = await client.users.fetch(executorId).catch(() => null);
  logMod(guild, 'Anti-nuke', 'Warning: close to the limit', `<@${executorId}> did **${count}** × ${AN_KIND_TEXT[kind]} ${span}. The limit is **${limit}**.`, 0xf1c40f);
  if (user && !user.bot) {
    user
      .send({
        embeds: [
          new EmbedBuilder()
            .setTitle('⚠️ Anti-nuke warning')
            .setColor(0xf1c40f)
            .setDescription(`You did **${count}** × ${AN_KIND_TEXT[kind]} ${span} in **${guild.name}**. One more and anti-nuke will treat your account as compromised: your roles will be removed and your changes undone.\n\nSlow down, or ask the owner to \`/antinuke trust\` you.`)
        ]
      })
      .catch(() => {});
  }
}

// An unauthorized bot was added
async function anHandleBotAdd(guild, entry) {
  const cfg = an(guild.id);
  const executorId = entry.executorId;
  const botId = entry.targetId;
  if (isTrusted(guild, executorId, 'bots') || isTrusted(guild, botId)) return;

  const bot = await guild.members.fetch(botId).catch(() => null);
  if (cfg.guard.bots) {
    const kicked = bot ? await bot.kick('Anti-nuke: unauthorized bot').then(() => true).catch(() => false) : false;
    await anAlert(
      guild,
      kicked ? 'Unauthorized bot removed' : 'Unauthorized bot could not be removed',
      `<@${executorId}> added the bot <@${botId}>${kicked ? ', so I **kicked** it' : ' but I could not kick it (my role is too low)'}.\nIf it is fine, use \`/antinuke trust user:@bot\` and add it again.`,
      0xe67e22
    );
  } else if (bot?.permissions.has(PermissionsBitField.Flags.Administrator)) {
    await anAlert(guild, 'New bot with Administrator', `<@${executorId}> added the bot <@${botId}> with **Administrator**. If you do not know it, remove it (or turn on \`/antinuke guard feature:bots\`).`, 0xf1c40f);
  }
}

// Real-time audit log: who did what
client.on(Events.GuildAuditLogEntryCreate ?? 'guildAuditLogEntryCreate', async (entry, guild) => {
  try {
    const cfg = antiNuke[guild.id];
    if (!cfg?.enabled) return;
    const executorId = entry.executorId;
    if (!executorId || executorId === client.user?.id) return;

    if (entry.action === AuditLogEvent.BotAdd) return await anHandleBotAdd(guild, entry);

    const kind = AN_WATCHED.get(entry.action);
    if (!kind || isTrusted(guild, executorId, AN_CATEGORY[kind])) return;
    const now = Date.now();

    // remember what they did, so it can be undone
    const log = anLog(guild.id, executorId);
    const item = { id: entry.targetId, at: now };
    if (kind === 'ChannelDelete') log.deleted.push(item);
    if (kind === 'ChannelCreate') log.created.push(item);
    if (kind === 'RoleDelete') log.rolesDeleted.push(item);
    if (kind === 'RoleCreate') log.rolesCreated.push(item);
    if (kind === 'MemberBanAdd') log.bans.push(item);
    if (kind === 'WebhookCreate') log.webhooks.push(item);

    // Webhook guard: nobody who is not trusted may make webhooks
    if (kind === 'WebhookCreate' && cfg.guard.webhooks) {
      await anDeleteWebhook(entry.targetId);
      if (anOnce(`hook:${guild.id}:${executorId}`, 30000)) await anAlert(guild, 'Webhook blocked', `<@${executorId}> created a webhook and I deleted it. Use \`/antinuke trust user:@them action:Webhooks\` to allow it.`, 0xe67e22);
    }

    // Already stopped, but still going: undo each new thing straight away
    if (cfg.flagged[executorId]) {
      if (kind === 'ChannelCreate') guild.channels.cache.get(entry.targetId)?.delete('Anti-nuke: channel made by a nuker').catch(() => {});
      if (kind === 'RoleCreate') guild.roles.cache.get(entry.targetId)?.delete('Anti-nuke: role made by a nuker').catch(() => {});
      if (kind === 'MemberBanAdd') guild.members.unban(entry.targetId, 'Anti-nuke: ban made by a nuker').catch(() => {});
      if (kind === 'ChannelDelete') {
        if (!anSnapshots.has(entry.targetId)) await new Promise((r) => setTimeout(r, 1000)); // the delete event can arrive a moment later
        await anRestoreChannels(guild, [entry.targetId]);
      }
      if (kind === 'RoleDelete') {
        const roleMap = new Map();
        await anRestoreRoles(guild, [entry.targetId], roleMap);
        await anReapplyOverwrites(guild, roleMap);
      }
      return;
    }

    // Count: a short burst, and a slow one over an hour
    const key = `${guild.id}:${executorId}:${kind}`;
    const times = (anActions.get(key) ?? []).filter((t) => now - t < AN.HOUR_MS);
    times.push(now);
    anActions.set(key, times);
    const burst = times.filter((t) => now - t < AN.ACTION_WINDOW_MS).length;
    const burstLimit = anLimit(cfg, kind);
    const hourLimit = anLimit(cfg, kind, true);

    if (burst >= burstLimit || times.length >= hourLimit) {
      anActions.delete(key);
      if (kind === 'ChannelDelete' && !anSnapshots.has(entry.targetId)) await new Promise((r) => setTimeout(r, 1000));
      await handleNuker(guild, executorId, kind, burst >= burstLimit ? `${burst} in ${AN.ACTION_WINDOW_MS / 1000} seconds` : `${times.length} in one hour`);
    } else if (burstLimit >= 3 && burst === burstLimit - 1) {
      await anWarn(guild, executorId, kind, burst, burstLimit, `in ${AN.ACTION_WINDOW_MS / 1000} seconds`);
    } else if (hourLimit >= 4 && times.length === hourLimit - 1) {
      await anWarn(guild, executorId, kind, times.length, hourLimit, 'in the last hour');
    }
  } catch (err) {
    console.error('❌ Anti-nuke audit check failed:', err);
  }
});

// Forget old snapshots and counters, refresh the backups
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of anSnapshots) if (now - entry.at > 10 * 60 * 1000) anSnapshots.delete(id);
  for (const [key, list] of anNukeLog) {
    for (const field of Object.keys(list)) list[field] = list[field].filter((d) => now - d.at < AN.HOUR_MS);
    if (Object.values(list).every((l) => !l.length)) anNukeLog.delete(key);
  }
  for (const [key, times] of anActions) {
    const fresh = times.filter((t) => now - t < AN.HOUR_MS);
    if (fresh.length) anActions.set(key, fresh);
    else anActions.delete(key);
  }
  for (const [id, list] of anSpam) {
    const fresh = list.filter((e) => now - e.at < AN.SPAM_WINDOW_MS);
    if (fresh.length) anSpam.set(id, fresh);
    else anSpam.delete(id);
  }
}, 60 * 1000);

setInterval(async () => {
  for (const [guildId, cfg] of Object.entries(antiNuke)) {
    // never back up during an attack: that would save the damaged server
    if (!cfg.enabled || cfg.lockdown || Object.keys(cfg.flagged ?? {}).length) continue;
    const guild = client.guilds.cache.get(guildId);
    if (guild) await createAnBackup(guild).catch((err) => console.error('❌ Anti-nuke backup failed:', err.message));
  }
}, AN.BACKUP_EVERY_MS);

// ----- /antinuke -----
const AN_NEEDED_PERMS = [
  ['ManageGuild', 'Manage Server'],
  ['ManageChannels', 'Manage Channels'],
  ['ManageRoles', 'Manage Roles'],
  ['KickMembers', 'Kick Members'],
  ['BanMembers', 'Ban Members'],
  ['ModerateMembers', 'Moderate Members'],
  ['ViewAuditLog', 'View Audit Log'],
  ['ManageMessages', 'Manage Messages'],
  ['ManageWebhooks', 'Manage Webhooks']
];

// Everything handled: invites on, lockdown over, channels open again, alarms reset
async function clearAntiNuke(guild) {
  const cfg = an(guild.id);
  const lines = [];

  if (cfg.lockdown || guild.features.includes('INVITES_DISABLED')) {
    try {
      await setInvitesPaused(guild, false);
      lines.push('▶️ Invites are **open** again');
    } catch {
      lines.push('⚠️ I could not resume the invites (I need **Manage Server**)');
    }
  }
  if (cfg.lockdown?.prevVerification != null && guild.verificationLevel !== cfg.lockdown.prevVerification) {
    await guild.setVerificationLevel(cfg.lockdown.prevVerification, 'Anti-nuke cleared').then(
      () => lines.push('🔓 Verification level put back'),
      () => lines.push('⚠️ I could not put the verification level back')
    );
  }
  if (cfg.lockdown) lines.push(`🧹 Lockdown ended (**${cfg.lockdown.kicked ?? 0}** raiders were kicked)`);
  cfg.lockdown = null;

  let opened = 0;
  for (const id of Object.keys(cfg.lockedChannels)) {
    const channel = guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
    if (!channel) delete cfg.lockedChannels[id];
    else if (await openChannel(channel).catch(() => false)) opened++;
  }
  if (opened) lines.push(`🔓 Opened **${opened}** locked channel${opened === 1 ? '' : 's'}`);

  const flagged = Object.keys(cfg.flagged).length;
  cfg.flagged = {};
  anJoins.delete(guild.id);
  for (const key of [...anNukeLog.keys()]) if (key.startsWith(`${guild.id}:`)) anNukeLog.delete(key);
  for (const key of [...anActions.keys()]) if (key.startsWith(`${guild.id}:`)) anActions.delete(key);
  if (flagged) lines.push(`🚩 Cleared **${flagged}** flagged account${flagged === 1 ? '' : 's'} (their roles stay removed until you give them back)`);
  saveAntiNuke();
  if (!lines.length) lines.push('Nothing was active, but the alarms are reset.');
  return lines;
}

// Panic mode: lock the whole server by hand (clear it with /antinuke clear)
async function panicMode(guild, actor) {
  const started = await startLockdown(guild, [], `Panic mode started by ${actor.tag ?? actor.username}`);
  let locked = 0;
  for (const channel of guild.channels.cache.values()) {
    if (!AN_TEXT_TYPES.includes(channel.type)) continue;
    if (await lockChannel(channel, 'panic mode', '🔒 **Panic mode:** the server is locked by an admin. It will open again soon.').catch(() => false)) locked++;
  }
  return { started, locked };
}

const AN_PUNISHMENTS = { strip: 'Strip roles', timeout: 'Strip roles + 28-day timeout', kick: 'Strip roles + kick', ban: 'Strip roles + ban' };

async function handleAntiNukeCommand(interaction) {
  if (!isAdmin(interaction.member)) return interaction.reply(hidden('❌ Only admins can use anti-nuke.'));
  const guild = interaction.guild;
  const cfg = an(guild.id);
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand();

  if (group === 'backup') {
    await interaction.deferReply();
    if (sub === 'create') {
      const result = await createAnBackup(guild, { force: true });
      logMod(guild, interaction.user, 'Anti-nuke backup created', `${result.roles} roles, ${result.channels} channels.`, 0x2ecc71);
      return interaction.editReply(`💾 Backup saved: **${result.roles}** roles, **${result.channels}** channels with their permissions${result.members ? `, and the roles of **${result.members}** members` : ''}. Messages are not part of a backup.`);
    }
    if (sub === 'info') {
      const backup = anBackups[guild.id];
      if (!backup) return interaction.editReply('📭 There is no backup yet. Create one with `/antinuke backup create` (it is also created when you turn anti-nuke on, and every 30 minutes).');
      return interaction.editReply(`💾 Last backup <t:${Math.floor(backup.at / 1000)}:R>: **${backup.roles.length}** roles, **${backup.channels.length}** channels, **${Object.keys(backup.members ?? {}).length}** members with roles.`);
    }
    if (sub === 'delete') {
      delete anBackups[guild.id];
      saveAnBackups();
      return interaction.editReply('🗑️ Backup deleted.');
    }
    // restore: only brings back what is missing, nothing existing is touched
    const result = await anRestoreFromBackup(guild);
    if (!result) return interaction.editReply('📭 There is no backup to restore from.');
    logMod(guild, interaction.user, 'Anti-nuke restore', `Roles ${result.roles}/${result.missingRoles}, channels ${result.channels}/${result.missingChannels}.`, 0x2ecc71);
    return interaction.editReply(
      result.missingRoles + result.missingChannels === 0
        ? '✅ Nothing is missing: every saved role and channel still exists.'
        : `♻️ Brought back **${result.roles}/${result.missingRoles}** missing roles and **${result.channels}/${result.missingChannels}** missing channels. Existing roles and channels were not touched.`
    );
  }

  if (sub === 'panel') return interaction.reply({ ...buildAntiNukePanel(guild), flags: MessageFlags.Ephemeral });

  if (sub === 'on') {
    await interaction.deferReply();
    cfg.enabled = true;
    saveAntiNuke();
    if (!anBackups[guild.id]) await createAnBackup(guild, { force: true }).catch(() => {});
    const me = guild.members.me;
    const missing = AN_NEEDED_PERMS.filter(([flag]) => !me?.permissions.has(PermissionsBitField.Flags[flag])).map(([, label]) => label);
    const warnings = [];
    if (missing.length) warnings.push(`⚠️ I am missing these permissions: **${missing.join(', ')}**`);
    if (process.env.DISABLE_MEMBERS_INTENT === 'true') warnings.push('⚠️ The Server Members Intent is turned off, so I cannot see joins (raid protection will not work).');
    logMod(guild, interaction.user, 'Anti-nuke enabled', 'Raid, spam and nuke protection is on.');
    return interaction.editReply({
      embeds: [
        simpleEmbed(
          '🛡️ Anti-nuke is ON',
          0x2ecc71,
          [
            `• **Raids:** ${anRaidJoins(cfg)}+ new accounts (younger than ${AN.NEW_ACCOUNT_DAYS} days) in ${AN.RAID_WINDOW_MS / 1000}s → invites paused, server locked down, raiders kicked`,
            '• **Spam raids:** many accounts sending the same message, or tokens → channel locked, spam deleted',
            `• **Nukes:** mass deleting channels/roles, mass bans/kicks, mass creating channels/roles/webhooks (fast **and** slow over an hour) → **${AN_PUNISHMENTS[cfg.punishment].toLowerCase()}**, bots quarantined, everything undone`,
            `• Sensitivity: **${cfg.threshold}** (\`/antinuke threshold\`) • Backup saved automatically`,
            '',
            'The server owner is always trusted. Use `/antinuke trust` for admins and bots that need to do big changes.',
            ...warnings
          ].join('\n')
        )
      ]
    });
  }

  if (sub === 'off') {
    cfg.enabled = false;
    anSpam.clear();
    anMsgCache.clear();
    saveAntiNuke();
    logMod(guild, interaction.user, 'Anti-nuke disabled', 'Protection is off.', 0x95a5a6);
    return interaction.reply(`🛑 Anti-nuke is **off**.${cfg.lockdown ? ' (A lockdown is still active, use `/antinuke clear` to end it.)' : ''}`);
  }

  if (sub === 'open') {
    const channel = interaction.options.getChannel('channel') ?? interaction.channel;
    if (!cfg.lockedChannels[channel.id]) return interaction.reply(hidden('❌ Anti-nuke did not lock that channel.'));
    await interaction.deferReply();
    const ok = await openChannel(channel).catch(() => false);
    return interaction.editReply(ok ? `🔓 <#${channel.id}> is open again.` : '❌ I could not open it. I need **Manage Channels**.');
  }

  if (sub === 'clear') {
    await interaction.deferReply();
    const lines = await clearAntiNuke(guild);
    logMod(guild, interaction.user, 'Anti-nuke cleared', lines.join('\n'), 0x2ecc71);
    return interaction.editReply({ embeds: [simpleEmbed('✅ All clear', 0x2ecc71, `${lines.join('\n')}\n\nThe server is open again.`)] });
  }

  if (sub === 'panic') {
    await interaction.deferReply();
    const { started, locked } = await panicMode(guild, interaction.user);
    logMod(guild, interaction.user, 'Panic mode', `Locked ${locked} channels.`, 0xe74c3c);
    return interaction.editReply(
      `🚨 **Panic mode:** ${started ? 'invites paused, new joins are kicked, ' : ''}**${locked}** channel${locked === 1 ? '' : 's'} locked. Use \`/antinuke clear\` when it is safe.`
    );
  }

  if (sub === 'threshold') {
    cfg.threshold = interaction.options.getString('level', true);
    saveAntiNuke();
    return interaction.reply(
      `🎚️ Sensitivity set to **${cfg.threshold}**. Now: ${['ChannelDelete', 'MemberBanAdd', 'RoleDelete'].map((k) => `${AN_KIND_TEXT[k]} ${anLimit(cfg, k)} in ${AN.ACTION_WINDOW_MS / 1000}s / ${anLimit(cfg, k, true)} per hour`).join(', ')}; raids at ${anRaidJoins(cfg)} new accounts.`
    );
  }

  if (sub === 'punishment') {
    cfg.punishment = interaction.options.getString('type', true);
    saveAntiNuke();
    return interaction.reply(`⚖️ Punishment for nukers: **${AN_PUNISHMENTS[cfg.punishment]}**. Bots are always quarantined first.`);
  }

  if (sub === 'guard') {
    const feature = interaction.options.getString('feature', true);
    const enabled = interaction.options.getBoolean('enabled', true);
    cfg.guard[feature] = enabled;
    saveAntiNuke();
    return interaction.reply(
      feature === 'bots'
        ? `🤖 Bot guard is **${enabled ? 'on' : 'off'}**.${enabled ? ' Bots added by someone who is not trusted are kicked.' : ''}`
        : `🪝 Webhook guard is **${enabled ? 'on' : 'off'}**.${enabled ? ' Webhooks made by someone who is not trusted are deleted.' : ''}`
    );
  }

  if (sub === 'logs') {
    const channel = interaction.options.getChannel('channel');
    cfg.logChannelId = channel?.id ?? null;
    saveAntiNuke();
    return interaction.reply(channel ? `📝 Anti-nuke alerts go to <#${channel.id}> (and to the mod log and the owner's DM).` : '📝 The anti-nuke log channel was removed. Alerts still go to the mod log and the owner.');
  }

  if (sub === 'trust' || sub === 'untrust') {
    const user = interaction.options.getUser('user', true);
    const action = interaction.options.getString('action') ?? 'all';
    const entry = cfg.trusted[user.id] ?? [];
    if (sub === 'trust') {
      cfg.trusted[user.id] = action === 'all' ? ['all'] : [...new Set([...entry.filter((c) => c !== 'all'), action])];
      saveAntiNuke();
      return interaction.reply({ content: `✅ <@${user.id}> is trusted for **${cfg.trusted[user.id].join(', ')}**: anti-nuke will not act on that.`, allowedMentions: { parse: [] } });
    }
    if (action === 'all') delete cfg.trusted[user.id];
    else if (entry.includes('all')) return interaction.reply(hidden('❌ They are trusted for everything. Use `/antinuke untrust` without an action to remove them.'));
    else cfg.trusted[user.id] = entry.filter((c) => c !== action);
    if (cfg.trusted[user.id]?.length === 0) delete cfg.trusted[user.id];
    saveAntiNuke();
    return interaction.reply({ content: `✅ Trust removed for <@${user.id}> (${action}).`, allowedMentions: { parse: [] } });
  }

  // status
  const list = (obj, fmt) => Object.keys(obj).map(fmt).join(', ') || '—';
  const backup = anBackups[guild.id];
  return interaction.reply({
    embeds: [
      new EmbedBuilder()
        .setTitle('🛡️ Anti-nuke status')
        .setColor(cfg.lockdown ? 0xe74c3c : cfg.enabled ? 0x2ecc71 : 0x95a5a6)
        .addFields(
          { name: 'Protection', value: cfg.enabled ? '✅ On' : '🛑 Off', inline: true },
          { name: 'Sensitivity', value: cfg.threshold, inline: true },
          { name: 'Punishment', value: AN_PUNISHMENTS[cfg.punishment], inline: true },
          { name: 'Lockdown', value: cfg.lockdown ? `🚨 Active since <t:${Math.floor(cfg.lockdown.since / 1000)}:R> (${cfg.lockdown.kicked ?? 0} kicked)` : 'No', inline: true },
          { name: 'Guards', value: `Bots: ${cfg.guard.bots ? 'on' : 'off'} • Webhooks: ${cfg.guard.webhooks ? 'on' : 'off'}`, inline: true },
          { name: 'Backup', value: backup ? `<t:${Math.floor(backup.at / 1000)}:R>` : 'none yet', inline: true },
          { name: 'Log channel', value: cfg.logChannelId ? `<#${cfg.logChannelId}>` : '—' },
          { name: 'Locked channels', value: list(cfg.lockedChannels, (id) => `<#${id}>`).slice(0, 1024) },
          { name: 'Flagged accounts', value: list(cfg.flagged, (id) => `<@${id}>`).slice(0, 1024) },
          { name: 'Quarantined bots', value: list(cfg.quarantined, (id) => `<@${id}>`).slice(0, 1024) },
          { name: 'Trusted (server owner always is)', value: list(cfg.trusted, (id) => `<@${id}> (${cfg.trusted[id].join(', ')})`).slice(0, 1024) }
        )
    ],
    allowedMentions: { parse: [] }
  });
}

// ----- /antinuke panel: change every setting with buttons and menus -----
function buildAntiNukePanel(guild, notice = null) {
  const cfg = an(guild.id);
  const backup = anBackups[guild.id];
  const onOff = (v) => (v ? '✅ On' : '🛑 Off');

  const embed = new EmbedBuilder()
    .setTitle('🛡️ Anti-nuke panel')
    .setColor(cfg.lockdown ? 0xe74c3c : cfg.enabled ? 0x2ecc71 : 0x95a5a6)
    .setDescription(
      [
        'Change the settings with the buttons and menus below. Everything is saved right away.',
        '',
        '**Limits at this sensitivity**',
        `• Channels or roles deleted: **${anLimit(cfg, 'ChannelDelete')}** in ${AN.ACTION_WINDOW_MS / 1000}s or **${anLimit(cfg, 'ChannelDelete', true)}** per hour`,
        `• Members banned: **${anLimit(cfg, 'MemberBanAdd')}** in ${AN.ACTION_WINDOW_MS / 1000}s or **${anLimit(cfg, 'MemberBanAdd', true)}** per hour`,
        `• Raid: **${anRaidJoins(cfg)}** new accounts within ${AN.RAID_WINDOW_MS / 1000}s`
      ].join('\n')
    )
    .addFields(
      { name: 'Protection', value: onOff(cfg.enabled), inline: true },
      { name: 'Sensitivity', value: cfg.threshold, inline: true },
      { name: 'Punishment', value: AN_PUNISHMENTS[cfg.punishment], inline: true },
      { name: 'Bot guard', value: onOff(cfg.guard.bots), inline: true },
      { name: 'Webhook guard', value: onOff(cfg.guard.webhooks), inline: true },
      { name: 'Log channel', value: cfg.logChannelId ? `<#${cfg.logChannelId}>` : '—', inline: true },
      { name: 'Lockdown', value: cfg.lockdown ? `🚨 Active (${cfg.lockdown.kicked ?? 0} kicked)` : 'No', inline: true },
      { name: 'Locked channels', value: `${Object.keys(cfg.lockedChannels).length}`, inline: true },
      { name: 'Backup', value: backup ? `<t:${Math.floor(backup.at / 1000)}:R>` : 'none yet', inline: true }
    );
  if (notice) embed.addFields({ name: 'Last action', value: String(notice).slice(0, 1024) });

  const button = (id, label, emoji, style) => new ButtonBuilder().setCustomId(`anp:${id}`).setLabel(label).setEmoji(emoji).setStyle(style);
  const rows = [
    new ActionRowBuilder().addComponents(
      button('toggle', cfg.enabled ? 'Protection: ON' : 'Protection: OFF', cfg.enabled ? '🛡️' : '🛑', cfg.enabled ? ButtonStyle.Success : ButtonStyle.Danger),
      button('guard:bots', `Bot guard: ${cfg.guard.bots ? 'ON' : 'OFF'}`, '🤖', cfg.guard.bots ? ButtonStyle.Success : ButtonStyle.Secondary),
      button('guard:webhooks', `Webhook guard: ${cfg.guard.webhooks ? 'ON' : 'OFF'}`, '🪝', cfg.guard.webhooks ? ButtonStyle.Success : ButtonStyle.Secondary),
      button('backup', 'Backup now', '💾', ButtonStyle.Secondary),
      button('refresh', 'Refresh', '🔄', ButtonStyle.Secondary)
    ),
    new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('anp:threshold')
        .setPlaceholder('Sensitivity')
        .addOptions(
          { label: 'Low', description: 'Needs big actions to react (fewest false alarms)', value: 'low', default: cfg.threshold === 'low' },
          { label: 'Medium', description: 'Recommended', value: 'medium', default: cfg.threshold === 'medium' },
          { label: 'High', description: 'Reacts to smaller actions', value: 'high', default: cfg.threshold === 'high' },
          { label: 'Ultra', description: 'Reacts to almost anything (may catch real admins)', value: 'ultra', default: cfg.threshold === 'ultra' }
        )
    ),
    new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('anp:punish')
        .setPlaceholder('Punishment for nukers')
        .addOptions(
          Object.entries(AN_PUNISHMENTS).map(([value, label]) => ({ label, description: value === 'strip' ? 'Default' : undefined, value, default: cfg.punishment === value }))
        )
    ),
    new ActionRowBuilder().addComponents(
      (() => {
        const menu = new ChannelSelectMenuBuilder()
          .setCustomId('anp:logs')
          .setPlaceholder('📝 Alert log channel (deselect to remove it)')
          .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setMinValues(0)
          .setMaxValues(1);
        if (cfg.logChannelId && guild.channels.cache.has(cfg.logChannelId)) menu.setDefaultChannels(cfg.logChannelId);
        return menu;
      })()
    ),
    new ActionRowBuilder().addComponents(
      button('panic', 'Panic mode', '🚨', ButtonStyle.Danger),
      button('clear', 'All clear', '✅', ButtonStyle.Success),
      button('nologs', 'Remove log channel', '🗑️', ButtonStyle.Secondary).setDisabled(!cfg.logChannelId)
    )
  ];
  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

async function handleAntiNukePanel(interaction) {
  if (!isAdmin(interaction.member)) return interaction.reply(hidden('❌ Only admins can change anti-nuke.'));
  const guild = interaction.guild;
  const cfg = an(guild.id);
  const [, action, extra] = interaction.customId.split(':');

  try {
    // Panic mode asks "are you sure?" first (it locks every channel)
    if (action === 'panic') {
      return await interaction.reply({
        content: '🚨 **Panic mode** pauses invites, kicks everyone who joins and locks **every** text channel. Are you sure?',
        components: [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('anp:panicyes').setLabel('Yes, lock the server').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('anp:panicno').setLabel('Cancel').setStyle(ButtonStyle.Secondary)
          )
        ],
        flags: MessageFlags.Ephemeral
      });
    }
    if (action === 'panicno') return await interaction.update({ content: '👍 Cancelled.', components: [] });
    if (action === 'panicyes') {
      await interaction.update({ content: '🚨 Locking the server...', components: [] });
      const { started, locked } = await panicMode(guild, interaction.user);
      logMod(guild, interaction.user, 'Panic mode', `Locked ${locked} channels.`, 0xe74c3c);
      return await interaction.editReply(`🚨 Panic mode: ${started ? 'invites paused, new joins are kicked, ' : ''}**${locked}** channel${locked === 1 ? '' : 's'} locked. Use **All clear** on the panel when it is safe.`);
    }

    await interaction.deferUpdate();
    let notice = null;

    if (action === 'toggle') {
      cfg.enabled = !cfg.enabled;
      if (cfg.enabled) {
        if (!anBackups[guild.id]) await createAnBackup(guild, { force: true }).catch(() => {});
        const me = guild.members.me;
        const missing = AN_NEEDED_PERMS.filter(([flag]) => !me?.permissions.has(PermissionsBitField.Flags[flag])).map(([, label]) => label);
        notice = missing.length ? `Protection is on, but I am missing: **${missing.join(', ')}**` : 'Protection is on.';
        logMod(guild, interaction.user, 'Anti-nuke enabled', 'Turned on from the panel.');
      } else {
        anSpam.clear();
        anMsgCache.clear();
        notice = `Protection is off.${cfg.lockdown ? ' A lockdown is still active: use All clear.' : ''}`;
        logMod(guild, interaction.user, 'Anti-nuke disabled', 'Turned off from the panel.', 0x95a5a6);
      }
    } else if (action === 'guard') {
      cfg.guard[extra] = !cfg.guard[extra];
      notice = `${extra === 'bots' ? 'Bot' : 'Webhook'} guard is ${cfg.guard[extra] ? 'on' : 'off'}.`;
    } else if (action === 'threshold' && interaction.isStringSelectMenu()) {
      cfg.threshold = interaction.values[0];
      notice = `Sensitivity set to ${cfg.threshold}.`;
    } else if (action === 'punish' && interaction.isStringSelectMenu()) {
      cfg.punishment = interaction.values[0];
      notice = `Punishment set to: ${AN_PUNISHMENTS[cfg.punishment]}.`;
    } else if (action === 'logs' && interaction.isChannelSelectMenu()) {
      cfg.logChannelId = interaction.values[0] ?? null;
      notice = cfg.logChannelId ? `Alerts now go to <#${cfg.logChannelId}>.` : 'Log channel removed.';
    } else if (action === 'nologs') {
      cfg.logChannelId = null;
      notice = 'Log channel removed.';
    } else if (action === 'backup') {
      const result = await createAnBackup(guild, { force: true });
      notice = `💾 Backup saved: ${result.roles} roles, ${result.channels} channels.`;
    } else if (action === 'clear') {
      const lines = await clearAntiNuke(guild);
      logMod(guild, interaction.user, 'Anti-nuke cleared', lines.join('\n'), 0x2ecc71);
      notice = lines.join('\n');
    }
    saveAntiNuke();
    return await interaction.editReply(buildAntiNukePanel(guild, notice));
  } catch (err) {
    console.error('❌ Anti-nuke panel failed:', err);
    const text = '❌ Something went wrong. Check that I have the permissions I need.';
    if (interaction.deferred || interaction.replied) interaction.followUp({ content: text, flags: MessageFlags.Ephemeral }).catch(() => {});
    else interaction.reply(hidden(text)).catch(() => {});
  }
}

// ---------- Snipe (/snipe) ----------
// Remembers messages that were deleted in the last minute so /snipe can show them again.
// Kept in memory only (never saved to disk) and forgotten after a minute.
const SNIPE_WINDOW_MS = 60 * 1000;
const snipeCache = new Map(); // channelId -> newest first: [{ authorName, avatar, content, attachments, deletedAt }]

client.on(Events.MessageDelete, (message) => {
  try {
    if (!message.guild || message.partial || !message.author || message.author.bot) return; // unknown author = we never saw the message
    const content = message.content ?? '';
    if (/^`confess(\s|$)/i.test(content.trim())) return; // the bot deletes confession commands to keep the author secret
    if (honeypots[message.guild.id] === message.channelId) return; // honeypot messages are cleaned up on purpose
    const attachments = [...message.attachments.values()].map((a) => ({ name: a.name ?? 'file', url: a.url, isImage: Boolean(a.contentType?.startsWith('image/')) }));
    if (!content.trim() && !attachments.length) return;

    const list = snipeCache.get(message.channelId) ?? [];
    list.unshift({
      authorName: message.member?.displayName ?? message.author.username,
      avatar: message.author.displayAvatarURL({ size: 128 }),
      content,
      attachments,
      deletedAt: Date.now()
    });
    snipeCache.set(message.channelId, list.slice(0, 10));
  } catch (err) {
    console.error('❌ Snipe cache failed:', err);
  }
});

// Forget anything older than a minute
setInterval(() => {
  const now = Date.now();
  for (const [channelId, list] of snipeCache) {
    const fresh = list.filter((e) => now - e.deletedAt <= SNIPE_WINDOW_MS);
    if (fresh.length) snipeCache.set(channelId, fresh);
    else snipeCache.delete(channelId);
  }
}, 30 * 1000);

// The messages deleted in this channel during the last minute (up to 5, newest first), or null when there are none
function buildSnipePayload(channelId) {
  const now = Date.now();
  const list = (snipeCache.get(channelId) ?? []).filter((e) => now - e.deletedAt <= SNIPE_WINDOW_MS).slice(0, 5);
  if (!list.length) return null;

  const embeds = list.map((e) => {
    const embed = new EmbedBuilder()
      .setColor(0xe74c3c)
      .setAuthor({ name: e.authorName, iconURL: e.avatar })
      .setDescription(e.content.trim() ? e.content.slice(0, 1000) : '*(no text)*')
      .setFooter({ text: `🗑️ Deleted ${Math.max(1, Math.round((now - e.deletedAt) / 1000))}s ago` });
    const firstImage = e.attachments.find((a) => a.isImage);
    if (firstImage) embed.setImage(firstImage.url);
    if (e.attachments.length) {
      embed.addFields({ name: '📎 Attachments', value: e.attachments.map((a) => `[${a.name}](${a.url})`).join('\n').slice(0, 1024) });
    }
    return embed;
  });
  return { content: `👀 **${list.length}** message${list.length === 1 ? '' : 's'} deleted in the last minute (newest first):`, embeds, allowedMentions: { parse: [] } };
}

// ---------- 24/7 voice channel ----------
// The bot joins a voice channel and stays there (to "grind hours"). It rejoins by itself when it is kicked, moved,
// disconnected or after a restart. Needs the packages: npm install @discordjs/voice tweetnacl
let voiceLib = null;
try {
  voiceLib = require('@discordjs/voice');
} catch {
  console.warn('⚠️ @discordjs/voice is not installed, so the 24/7 voice feature is off. Run: npm install @discordjs/voice tweetnacl');
}

const VC247_FILE = path.join(__dirname, 'vc247.json');

function loadVc247() {
  try {
    return JSON.parse(fs.readFileSync(VC247_FILE, 'utf8'));
  } catch {
    return {}; // file missing or invalid -> no 24/7 channels
  }
}

function saveVc247() {
  fs.writeFileSync(VC247_FILE, JSON.stringify(vc247, null, 2));
}

// Structure: { [guildId]: channelId }
const vc247 = loadVc247();
const vc247Busy = new Set(); // guilds that are reconnecting right now

// Joins (or re-joins) the voice channel and waits until the connection is ready
async function connect247(guild, channelId) {
  const { joinVoiceChannel, entersState, VoiceConnectionStatus, getVoiceConnection } = voiceLib;
  getVoiceConnection(guild.id)?.destroy(); // one connection per server, start clean

  const connection = joinVoiceChannel({
    channelId,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: true, // the bot does not need to hear anything
    selfMute: false
  });

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      // moved to another channel? then it reconnects by itself
      await Promise.race([entersState(connection, VoiceConnectionStatus.Signalling, 5000), entersState(connection, VoiceConnectionStatus.Connecting, 5000)]);
    } catch {
      // really disconnected (kicked or network problem) -> try again shortly
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      setTimeout(() => ensure247(guild.id), 5000);
    }
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20000);
  } catch (err) {
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
    throw err;
  }
  return connection;
}

// Makes sure the bot is in the saved 24/7 channel of this server
async function ensure247(guildId) {
  const channelId = vc247[guildId];
  if (!voiceLib || !channelId || vc247Busy.has(guildId)) return;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;

  const channel = guild.channels.cache.get(channelId);
  if (!channel) {
    delete vc247[guildId]; // the channel was deleted
    saveVc247();
    return;
  }

  const { getVoiceConnection, VoiceConnectionStatus } = voiceLib;
  const connection = getVoiceConnection(guildId);
  const healthy = connection && connection.state.status !== VoiceConnectionStatus.Destroyed && guild.members.me?.voice.channelId === channelId;
  if (healthy) return;

  vc247Busy.add(guildId);
  try {
    await connect247(guild, channelId);
    console.log(`🎧 24/7: joined ${channel.name} in ${guild.name}`);
  } catch (err) {
    console.error(`❌ 24/7: could not join ${channel.name} in ${guild.name} (will retry):`, err.message);
  } finally {
    vc247Busy.delete(guildId);
  }
}

function startVc247() {
  if (!voiceLib) return;
  for (const guildId of Object.keys(vc247)) ensure247(guildId);
  setInterval(() => {
    for (const guildId of Object.keys(vc247)) ensure247(guildId);
  }, 60 * 1000); // safety check every minute
}

// Kicked, moved away or disconnected -> go straight back
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (!voiceLib || newState.id !== client.user?.id) return;
  const saved = vc247[newState.guild.id];
  if (saved && newState.channelId !== saved) setTimeout(() => ensure247(newState.guild.id), 2000);
});

// The 24/7 channel was deleted -> forget it
client.on(Events.ChannelDelete, (channel) => {
  if (!channel.guildId || vc247[channel.guildId] !== channel.id) return;
  delete vc247[channel.guildId];
  saveVc247();
  voiceLib?.getVoiceConnection(channel.guildId)?.destroy();
});

// A custom voice channel that only the bot is left in is deleted (custom channels never stay empty)
async function releaseCustomVc(guild, channelId) {
  if (!getCvc(guild.id).active[channelId]) return;
  const channel = guild.channels.cache.get(channelId);
  if (channel && [...channel.members.values()].every((m) => m.user.bot)) await removeCustomVc(guild, channel);
}

// /247 join [channel] | leave | status
async function handleVc247Command(interaction) {
  const sub = interaction.options.getSubcommand();
  const guild = interaction.guild;
  const savedId = vc247[guild.id];

  if (sub === 'status') {
    if (!savedId) return interaction.reply(hidden('📴 24/7 mode is off. An admin can turn it on with `/247 join`.'));
    const inChannel = guild.members.me?.voice.channelId === savedId;
    return interaction.reply({ content: `🎧 24/7 mode is on for <#${savedId}>. ${inChannel ? '✅ I am in the channel.' : '⏳ I am reconnecting...'}`, allowedMentions: { parse: [] } });
  }

  if (!isAdmin(interaction.member)) return interaction.reply(hidden('❌ Only admins can change the 24/7 voice channel.'));
  if (!voiceLib) {
    return interaction.reply(hidden('❌ The voice package is not installed on the bot. The owner must run `npm install @discordjs/voice tweetnacl` and restart the bot.'));
  }

  if (sub === 'leave') {
    if (!savedId) return interaction.reply(hidden('📴 24/7 mode is already off.'));
    delete vc247[guild.id];
    saveVc247();
    voiceLib.getVoiceConnection(guild.id)?.destroy();
    logMod(guild, interaction.user, '24/7 voice disabled', `I left <#${savedId}> and will not rejoin.`);
    await releaseCustomVc(guild, savedId); // a custom channel nobody is in anymore goes away
    return interaction.reply('👋 Left the voice channel. 24/7 mode is off.');
  }

  // join
  const channel = interaction.options.getChannel('channel') ?? interaction.member.voice?.channel;
  if (!channel) return interaction.reply(hidden('❌ Pick a voice channel with the `channel` option, or join one first.'));
  if (channel.type !== ChannelType.GuildVoice) return interaction.reply(hidden('❌ That has to be a normal voice channel.'));
  const customCfg = getCvc(guild.id);
  const isCustomVc = Boolean(customCfg.active[channel.id]);
  if (customCfg.creatorId === channel.id) {
    return interaction.reply(hidden('❌ That is the "➕ Create VC" channel, people only pass through it. Pick a normal voice channel or a custom voice channel.'));
  }
  const need = [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.Connect];
  if (!channel.permissionsFor(guild.members.me)?.has(need)) {
    return interaction.reply(
      hidden(`❌ I need the **View Channel** and **Connect** permissions in that voice channel.${isCustomVc ? ' (The owner can let me in with `/vc permit`, or you can give my role the permissions.)' : ''}`)
    );
  }

  await interaction.deferReply();
  const previousId = savedId;
  vc247[guild.id] = channel.id;
  saveVc247();
  vc247Busy.add(guild.id);
  try {
    await connect247(guild, channel.id);
  } catch (err) {
    console.error('❌ 24/7 join failed:', err);
    return interaction.editReply('⚠️ I saved <#' + channel.id + '> but could not connect yet. I will keep retrying every minute. If it never works, make sure `@discordjs/voice` and `tweetnacl` are installed.');
  } finally {
    vc247Busy.delete(guild.id);
  }
  logMod(guild, interaction.user, '24/7 voice enabled', `I will stay in <#${channel.id}>.`);
  if (previousId && previousId !== channel.id) await releaseCustomVc(guild, previousId); // the old custom channel is no longer needed
  const customNote = isCustomVc ? '\n📌 This is a custom voice channel, so it will **not delete itself** while I am in it.' : '';
  return interaction.editReply({
    embeds: [simpleEmbed('🎧 24/7 mode on', 0x2ecc71, `I joined <#${channel.id}> and will stay there. If I am kicked, moved or the bot restarts, I come back by myself.${customNote}\nUse \`/247 leave\` to turn it off.`)],
    allowedMentions: { parse: [] }
  });
}

// ---------- Avatar (/av) ----------
// mode 'g' = the global profile picture, 's' = the server profile picture (only when the member has one)
function buildAvatarPayload(user, member, mode = 'g') {
  const hasServerAvatar = Boolean(member?.avatar);
  const useServer = mode === 's' && hasServerAvatar;
  const source = useServer ? member : user;
  const avatarHash = useServer ? member.avatar : user.avatar;
  const animated = Boolean(avatarHash?.startsWith('a_')); // animated avatars have a hash that starts with a_
  const url = (extension) => source.displayAvatarURL({ size: 1024, extension, forceStatic: extension !== 'gif' });
  const name = member?.displayName ?? user.username;

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`🖼️ ${name}'s ${useServer ? 'server ' : ''}avatar`)
    .setImage(source.displayAvatarURL({ size: 1024 }))
    .setFooter({ text: `ID: ${user.id}${animated ? ' • animated' : ''}` });

  const links = [['PNG', 'png'], ['JPG', 'jpg'], ['WEBP', 'webp'], ...(animated ? [['GIF', 'gif']] : [])].map(([label, ext]) =>
    new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url(ext))
  );
  const components = [new ActionRowBuilder().addComponents(links)];
  if (hasServerAvatar) {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`av:g:${user.id}`).setLabel('Global avatar').setEmoji('🌐').setStyle(useServer ? ButtonStyle.Secondary : ButtonStyle.Primary).setDisabled(!useServer),
        new ButtonBuilder().setCustomId(`av:s:${user.id}`).setLabel('Server avatar').setEmoji('🏠').setStyle(useServer ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(useServer)
      )
    );
  }
  return { embeds: [embed], components, allowedMentions: { parse: [] } };
}

// ---------- AFK (like Dyno) ----------
// /afk [reason] marks you as away. Anyone who mentions you is told you are AFK (and why).
// The moment you send a message again you are welcomed back and the AFK status is removed.
const AFK_FILE = path.join(__dirname, 'afk.json');

function loadAfk() {
  try {
    return JSON.parse(fs.readFileSync(AFK_FILE, 'utf8'));
  } catch {
    return {}; // file missing or invalid -> nobody is AFK
  }
}

function saveAfk() {
  fs.writeFileSync(AFK_FILE, JSON.stringify(afkData, null, 2));
}

// Structure: { [guildId]: { [userId]: { reason, since, dm, pings } } }
const afkData = loadAfk();
const afkDmCooldown = new Map(); // `${afkUserId}:${pingerId}` -> last DM time (stops DM floods)
const afkNoticeCooldown = new Map(); // `${channelId}:${userId}` -> last time we told people (stops spam when someone is mentioned many times)

function setAfk(guildId, userId, reason, dm = true) {
  const clean = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 150) || 'AFK';
  (afkData[guildId] ??= {})[userId] = { reason: clean, since: Date.now(), dm, pings: 0 }; // dm = send them a DM when they are mentioned
  saveAfk();
  return clean;
}

function formatDuration(ms) {
  const totalMinutes = Math.floor(ms / 60000);
  if (totalMinutes < 1) return 'less than a minute';
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (minutes && parts.length < 2) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  return parts.slice(0, 2).join(' and ');
}

// ----- AFK embeds -----
const AFK_COLORS = { set: 0x9b59b6, notice: 0x5865f2, back: 0x2ecc71 };
const afkFooter = (text) => ({ text });

// Shown when someone sets themselves AFK
function afkSetEmbed(user, name, reason, dm = true) {
  return new EmbedBuilder()
    .setColor(AFK_COLORS.set)
    .setAuthor({ name: `${name} is now AFK`, iconURL: user.displayAvatarURL({ size: 128 }) })
    .setTitle('💤 See you soon!')
    .setDescription(
      `${escapeMd(reason)}\n\nI will tell anyone who mentions you, and welcome you back when you talk again.` +
        (dm ? '\n📩 I will **DM you** who pinged you and what they said.' : '')
    )
    .setThumbnail(user.displayAvatarURL({ size: 256 }))
    .setFooter(afkFooter('Send any message to come back'))
    .setTimestamp();
}

// Shown when someone mentions an AFK member
function afkNoticeEmbed(user, name, afk) {
  return new EmbedBuilder()
    .setColor(AFK_COLORS.notice)
    .setAuthor({ name: `${name} is AFK`, iconURL: user.displayAvatarURL({ size: 128 }) })
    .setTitle('💤 Currently away')
    .setDescription(`${escapeMd(afk.reason)}`)
    .addFields({ name: '⏰ Away since', value: `<t:${Math.floor(afk.since / 1000)}:R>`, inline: true })
    .setThumbnail(user.displayAvatarURL({ size: 128 }))
    .setFooter(afkFooter('They will see your message when they are back'));
}

// Shown when an AFK member comes back
function afkWelcomeEmbed(user, name, afk) {
  return new EmbedBuilder()
    .setColor(AFK_COLORS.back)
    .setAuthor({ name: `Welcome back, ${name}!`, iconURL: user.displayAvatarURL({ size: 128 }) })
    .setTitle('👋 You are back')
    .setDescription(`You were AFK for **${formatDuration(Date.now() - afk.since)}**.`)
    .addFields(
      { name: '💤 You were away because', value: `${escapeMd(afk.reason)}` },
      ...(afk.pings ? [{ name: '📩 Mentions while away', value: `${afk.pings}`, inline: true }] : [])
    )
    .setFooter(afkFooter('Your AFK status was removed'));
}

// DMs the AFK member who mentioned them, what was said and a link to the message
async function sendAfkPingDm(message, afkUser) {
  try {
    // never leak a message from a channel the AFK member cannot see
    const member = message.guild.members.cache.get(afkUser.id) ?? (await message.guild.members.fetch(afkUser.id).catch(() => null));
    if (!member || !message.channel.permissionsFor(member)?.has(PermissionsBitField.Flags.ViewChannel)) return;

    const pinger = message.member?.displayName ?? message.author.username;
    const text = message.cleanContent?.trim();
    const embed = new EmbedBuilder()
      .setColor(AFK_COLORS.notice)
      .setAuthor({ name: `${pinger} mentioned you`, iconURL: message.author.displayAvatarURL({ size: 128 }) })
      .setTitle('📩 You were mentioned while AFK')
      .setDescription(text ? text.slice(0, 1500) : '*(no text)*')
      .addFields({ name: '📍 Where', value: `${message.guild.name} • <#${message.channel.id}>` })
      .setTimestamp(message.createdTimestamp);
    if (message.attachments.size) embed.addFields({ name: '📎 Attachments', value: `${message.attachments.size}`, inline: true });

    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel('Jump to message').setStyle(ButtonStyle.Link).setURL(message.url));
    await afkUser.send({ embeds: [embed], components: [row] });
  } catch {
    // DMs closed -> nothing we can do
  }
}

// Runs on every server message: welcomes AFK members back and tells people when they mention someone who is AFK
async function handleAfk(message) {
  try {
    const guildId = message.guild.id;
    const users = afkData[guildId];
    if (!users || Object.keys(users).length === 0) return;

    // 1) the author was AFK and is back (the afk command itself does not count)
    const mine = users[message.author.id];
    if (mine && !/^`afk(\s|$)/i.test(message.content.trim())) {
      delete users[message.author.id];
      saveAfk();
      const welcome = await message
        .reply({
          embeds: [afkWelcomeEmbed(message.author, message.member?.displayName ?? message.author.username, mine)],
          allowedMentions: { parse: [], repliedUser: false }
        })
        .catch(() => null);
      if (welcome) setTimeout(() => welcome.delete().catch(() => {}), 15000); // keep the chat clean
    }

    // 2) somebody mentioned (or replied to) a member who is AFK
    const now = Date.now();
    const embeds = [];
    for (const user of message.mentions.users.values()) {
      const afk = users[user.id];
      if (!afk || user.bot || user.id === message.author.id) continue;

      afk.pings = (afk.pings ?? 0) + 1;
      saveAfk();
      const dmKey = `${user.id}:${message.author.id}`;
      if (afk.dm !== false && now - (afkDmCooldown.get(dmKey) ?? 0) > 5000) {
        afkDmCooldown.set(dmKey, now);
        sendAfkPingDm(message, user); // runs in the background
      }

      const key = `${message.channel.id}:${user.id}`;
      if (now - (afkNoticeCooldown.get(key) ?? 0) < 10000) continue;
      afkNoticeCooldown.set(key, now);
      const name = message.guild.members.cache.get(user.id)?.displayName ?? user.username;
      embeds.push(afkNoticeEmbed(user, name, afk));
      if (embeds.length >= 5) break;
    }
    if (embeds.length) await message.reply({ embeds, allowedMentions: { parse: [], repliedUser: false } });
  } catch (err) {
    console.error('❌ AFK handler failed:', err);
  }
}

// ---------- Prefix (!) commands ----------
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return; // commands only work in servers

  // Honeypot: kick anyone who chats in the honeypot channel (admins are ignored)
  if (await handleHoneypot(message)) return;

  if (await handleAntiNukeMessage(message)) return; // anti-nuke: spam raids and leaked tokens

  await handleAfk(message); // AFK welcome-back and "this person is AFK" notices

  const command = message.content.trim().split(/\s+/)[0].toLowerCase();

  // !ping command
  if (message.content === '`ping') {
    message.reply('Pong! 🏓');
  }

  // !hello command
  if (message.content === '`hello') {
    message.reply(`Hello ${message.author.username}! 👋`);
  }

  // !info command
  if (message.content === '`info') {
    message.reply('I am Syr, a Discord bot made by Adrian!');
  }

  // `confess [message]  post a message anonymously (the original is deleted)
  if (command === '`confess') {
    const blocked = confessBlockReason(message.guild.id, message.channel.id);
    if (blocked) return message.reply(blocked);
    const text = message.content.trim().slice('`confess'.length).trim();
    if (!text) return message.reply('Usage: `` `confess [message] ``');
    if (text.length > 1000) return message.reply('❌ A confession can be at most 1000 characters.');

    // Without Manage Messages the original cannot be removed, so nothing is posted
    const me = message.guild.members.me ?? (await message.guild.members.fetchMe());
    if (!me.permissions.has(PermissionsBitField.Flags.ManageMessages)) {
      return message.reply('❌ I need the **Manage Messages** permission to keep confessions anonymous.');
    }

    const problem = await confessSubmitError(message.guild, message.author.id);
    if (problem) return message.reply(problem);

    // Delete the original first so nobody sees who wrote it, then send it to the admins for review
    try {
      await message.delete();
    } catch (err) {
      console.error('❌ Confess delete failed:', err);
      return message.reply('❌ I could not delete your message, so nothing was sent.');
    }

    const result = await submitConfession(message.guild, message.author, message.channel, text);
    // No @mention of the author on purpose: that would reveal who confessed. The notice removes itself.
    const notice = await message.channel
      .send(result.error ?? '📨 A confession was sent to the admins for review.')
      .catch(() => null);
    if (notice) setTimeout(() => notice.delete().catch(() => {}), 8000);
    return;
  }

  // !link command (everyone)
  if (command === '`link') {
    return message.reply({ embeds: [buildLinkEmbed()] });
  }

  // !help command
  if (command === '`help') {
    return sendHelp((payload) => message.reply(payload), message.author.id);
  }

  // !gcash / !gc  (Ghost cash)
  //   !gcash [@user]            balance
  //   !gc send @user [amount]   give cash
  //   !gc lb | leaderboard      leaderboard
  //   !gc cf [amount] [heads/tails]  50/50 with animation, win = 2x bet
  //   !gc blackjack|bj [amount] Hit / Stand buttons, win = 2.5x bet
  //   !gc slots|slot [amount]   animated slot machine, 3 matching symbols = 3x bet
  //   !gc daily                 claim 500, resets 00:00 GMT+8
  if (command === '`gcash' || command === '`gc') {
    const args = message.content.trim().split(/\s+/).slice(1);
    const sub = args[0]?.toLowerCase();
    const gid = message.guild.id;
    const amountArg = args.slice(1).find((a) => /^\d+$/.test(a));
    const amount = amountArg ? Number(amountArg) : NaN;
    const mentioned = message.mentions.users.first();
    const sideArg = args.slice(1).find((a) => /^(h|t|heads|tails)$/i.test(a));
    const side = sideArg && /^(h|heads)$/i.test(sideArg) ? 'heads' : sideArg ? 'tails' : 'heads';
    let result;

    if (sub === 'send') {
      if (!mentioned || isNaN(amount)) return message.reply('Usage: `` `gc send @user [amount]` ``');
      result = cashSend(gid, message.author, mentioned, amount);
    } else if (sub === 'lb' || sub === 'leaderboard') {
      result = cashLeaderboard(gid);
    } else if (sub === 'coinflip' || sub === 'cf') {
      if (isNaN(amount)) return message.reply('Usage: `` `gc cf [amount] [heads/tails]` ``');
      const start = cashCoinflipStart(gid, message.author, amount, side);
      if (start.error) return message.reply(start.error);
      return playCoinflip((payload) => message.reply(payload), start.game);
    } else if (sub === 'slots' || sub === 'slot') {
      if (isNaN(amount)) return message.reply('Usage: `` `gc slots [amount]` ``');
      const start = cashSlotsStart(gid, message.author, amount);
      if (start.error) return message.reply(start.error);
      return playSlots((payload) => message.reply(payload), start.game);
    } else if (sub === 'blackjack' || sub === 'bj') {
      if (isNaN(amount)) return message.reply('Usage: `` `gc blackjack [amount]` ``');
      const start = cashBlackjackStart(gid, message.author, amount);
      if (start.error) return message.reply(start.error);
      return playBlackjack((payload) => message.reply(payload), start.game);
    } else if (sub === 'daily') {
      result = cashDaily(gid, message.author);
    } else if (!sub || mentioned) {
      result = cashBalance(gid, mentioned ?? message.author);
    } else {
      return message.reply(GCASH_USAGE);
    }

    if (result.error) return message.reply(result.error);
    return message.reply(result);
  }

  // !ship @user [@user2]  (leave out the second person to ship with yourself)
  if (command === '`ship') {
    const ids = [...new Set([...message.content.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
    if (ids.length === 0) {
      return message.reply('Usage: `` `ship @user [@user2] `` — leave out the second person to ship with yourself.');
    }
    const [idA, idB] = ids.length === 1 ? [ids[0], message.author.id] : ids;
    return message.reply({ ...(await buildShipPayload(message.guild, idA, idB, 'p')), allowedMentions: { parse: [] } });
  }

  // !marry @user
  if (command === '`marry') {
    const target = message.mentions.users.first();
    if (!target) return message.reply('Usage: `` `marry @user ``');
    const problem = proposalError(message.guild, message.author, target);
    if (problem) return message.reply({ content: problem, allowedMentions: { parse: [] } });
    return runProposal((payload) => message.reply(payload), message.guild, message.author, target);
  }

  // !divorce
  if (command === '`divorce') {
    const problem = divorceError(message.guild, message.author);
    if (problem) return message.reply(problem);
    return startDivorce((payload) => message.reply(payload), message.guild, message.author);
  }

  // !randomship [@user]
  if (command === '`randomship') {
    const result = await buildRandomShipPayload(message.guild, message.mentions.users.first()?.id);
    if (result.error) return message.reply(result.error);
    return message.reply({ ...result, allowedMentions: { parse: [] } });
  }

  // !family [tree|manage|adopt|disown|runaway|children|parent|siblings|relationship|addchild|addparent|addsibling|remove|removesibling] [@user]
  if (command === '`family') {
    const args = message.content.trim().split(/\s+/).slice(1);
    let sub = args[0]?.toLowerCase();
    const mentioned = [...message.mentions.users.values()];
    const target = mentioned[0];
    if (sub === 'adopt') sub = 'addchild'; // same thing

    if (!sub || sub === 'tree' || sub.startsWith('<@')) {
      const payload = await buildFamilyTreePayload(message.guild, target ?? message.author);
      return message.reply({ ...payload, allowedMentions: { parse: [] } });
    }
    if (sub === 'manage') {
      return message.reply(await buildFamilyManagePayload(message.guild, message.author));
    }
    if (sub === 'children' || sub === 'parent' || sub === 'parents' || sub === 'siblings') {
      const kind = sub === 'parents' ? 'parent' : sub;
      return message.reply({ embeds: [buildFamilyListEmbed(message.guild, target ?? message.author, kind)], allowedMentions: { parse: [] } });
    }
    if (sub === 'relationship') {
      if (!target) return message.reply('Usage: `` `family relationship @user [@other] ``');
      const [first, second] = mentioned.length > 1 ? [mentioned[1], mentioned[0]] : [message.author, target];
      return message.reply({ embeds: [buildRelationshipEmbed(message.guild, first, second)], allowedMentions: { parse: [] } });
    }
    if (sub === 'runaway') {
      const plan = runawayPlan(message.guild, message.author, target);
      if (plan.error) return message.reply({ content: plan.error, allowedMentions: { parse: [] } });
      return startFamilyRemoval((payload) => message.reply(payload), message.guild, message.author, { id: plan.parentId });
    }
    if (sub === 'disown') {
      if (!target) return message.reply('Usage: `` `family disown @child ``');
      const problem = disownError(message.guild, message.author, target);
      if (problem) return message.reply({ content: problem, allowedMentions: { parse: [] } });
      return startFamilyRemoval((payload) => message.reply(payload), message.guild, message.author, target);
    }
    if (!['addchild', 'addparent', 'addsibling', 'remove', 'removesibling'].includes(sub) || !target) {
      return message.reply(
        'Usage: `` `family [tree] [@user] ``, `` `family manage ``, `` `family adopt @user ``, `` `family disown @user ``, `` `family runaway [@parent] ``, ' +
          '`` `family children|parent|siblings [@user] ``, `` `family relationship @user [@other] ``, `` `family addparent @user ``, `` `family addsibling @user ``, ' +
          '`` `family remove @user `` or `` `family removesibling @user ``'
      );
    }
    if (sub === 'removesibling') {
      const problem = siblingRemoveError(message.guild, message.author, target);
      if (problem) return message.reply({ content: problem, allowedMentions: { parse: [] } });
      return startSiblingRemoval((payload) => message.reply(payload), message.guild, message.author, target);
    }
    if (sub === 'remove') {
      const problem = familyRemoveError(message.guild, message.author, target);
      if (problem) return message.reply({ content: problem, allowedMentions: { parse: [] } });
      return startFamilyRemoval((payload) => message.reply(payload), message.guild, message.author, target);
    }

    const role = sub === 'addchild' ? 'child' : sub === 'addsibling' ? 'sibling' : 'parent';
    const problem = familyRequestError(message.guild, message.author, target, role);
    if (problem) return message.reply({ content: problem, allowedMentions: { parse: [] } });
    return startFamilyRequest((payload) => message.reply(payload), message.guild, message.author, target, role);
  }

  // !snipe
  if (command === '`snipe') {
    const payload = buildSnipePayload(message.channel.id);
    return message.reply(payload ?? '🫥 Nothing was deleted in this channel in the last minute.');
  }

  // !av [@user | user id]
  if (command === '`av') {
    const arg = message.content.trim().split(/\s+/)[1];
    let user = message.mentions.users.first();
    if (!user && arg && /^\d{17,20}$/.test(arg)) user = await message.client.users.fetch(arg).catch(() => null);
    if (!user && arg) return message.reply('❌ I could not find that member. Mention them or use their ID.');
    user ??= message.author;
    const member = message.mentions.members?.first() ?? (await message.guild.members.fetch(user.id).catch(() => null));
    return message.reply(buildAvatarPayload(user, member));
  }

  // !afk [reason]
  if (command === '`afk') {
    const reason = setAfk(message.guild.id, message.author.id, message.content.trim().replace(/^\S+\s*/, ''));
    return message.reply({
      embeds: [afkSetEmbed(message.author, message.member?.displayName ?? message.author.username, reason)],
      allowedMentions: { parse: [] }
    });
  }

  // !marriage [@user]
  if (command === '`marriage') {
    const user = message.mentions.users.first() ?? message.author;
    return message.reply({ embeds: [buildMarriageEmbed(message.guild, user)], allowedMentions: { parse: [] } });
  }

  // !ranks command (everyone)
  if (command === '`ranks') {
    // `ranks war -> the war log (newest war first, one war per page)
    const prefixParts = message.content.trim().toLowerCase().split(/\s+/);
    if (prefixParts[1] === 'war') {
      const page = prefixParts[2] === 'overall' ? buildWarOverview(message.guild.id, 0) : buildWarPage(message.guild.id, 0);
      if (!page) return message.reply('📭 There are no wars in the war log yet. An admin can add one with `/ranks addwar`.');
      return message.reply(page);
    }

    // !ranks @user -> rank card with profile picture, kills and rank number
    const target = message.mentions.users.first();
    if (target) {
      if (target.bot) return message.reply('❌ Bots are not on the ranking.');
      try {
        const member = message.mentions.members?.first();
        const card = await buildRankCard(message.guild, target, member?.displayName ?? target.username);
        return message.reply({ files: [card] });
      } catch (err) {
        console.error('❌ Failed to build rank card:', err);
        return message.reply('❌ I could not make the rank card. Check that I can attach files in this channel.');
      }
    }

    const embed = await buildRanksEmbed(message.guild);
    if (!embed) return message.reply('No one is on the ranking yet.');
    return message.reply({ embeds: [embed], components: [buildRankButtons()] });
  }

  // !akill @user [amount] (admin only)
  if (command === '`akill') {
    if (!isAdmin(message.member)) {
      return message.reply('❌ Only admins can use this command.');
    }

    const { target, amount } = parseKillArgs(message);
    if (!target || target.bot || isNaN(amount) || amount <= 0) {
      return message.reply('Usage: `` `akill @user [amount]` ``');
    }

    const total = addKills(message.guild.id, target.id, amount);
    logMod(message.guild, message.author, 'Kills added', `Added **${amount}** kills to ${userLabel(target)}. Total: **${total}**`);
    return message.reply(`✅ Added **${amount}** kills to ${target}. Total: **${total}**`);
  }

  // !rkill @user [amount] (admin only)
  if (command === '`rkill') {
    if (!isAdmin(message.member)) {
      return message.reply('❌ Only admins can use this command.');
    }

    const { target, amount } = parseKillArgs(message);
    if (!target || target.bot || isNaN(amount) || amount <= 0) {
      return message.reply('Usage: `` `rkill @user [amount]` ``');
    }

    const { removed, total } = removeKills(message.guild.id, target.id, amount);
    logMod(message.guild, message.author, 'Kills removed', `Removed **${removed}** kills from ${userLabel(target)}. Total: **${total}**`);
    return message.reply(`✅ Removed **${removed}** kills from ${target}. Total: **${total}**`);
  }

  // `set confess log [#channel|off]  and  `set mod log [#channel|off]  (admin only)
  if (command === '`set') {
    if (!isAdmin(message.member)) {
      return message.reply('❌ Only admins can use this command.');
    }

    const [kind, what, extra] = message.content
      .trim()
      .split(/\s+/)
      .slice(1)
      .map((a) => a.toLowerCase());
    if (kind === 'confess' && ['on', 'off', 'enable', 'disable'].includes(what)) {
      return message.reply(
        await setConfessEnabled(message.guild, ['on', 'enable'].includes(what), message.mentions.channels.first(), message.author)
      );
    }
    if (!['confess', 'mod'].includes(kind) || what !== 'log') {
      return message.reply(
        'Usage: `` `set confess on #channel `` , `` `set confess off `` , `` `set confess log [#channel|off] `` or `` `set mod log [#channel|off] ``'
      );
    }
    if (extra === 'off') return message.reply(await disableLog(message.guild, kind, message.author));

    const result = await setupLogThread(message.guild, message.mentions.channels.first() ?? message.channel, kind, message.author);
    return message.reply(result.text);
  }

  // !sethp [#channel] / !sethp off (admin only)
  if (command === '`sethp') {
    if (!isAdmin(message.member)) {
      return message.reply('❌ Only admins can use this command.');
    }

    const arg = message.content.trim().split(/\s+/)[1]?.toLowerCase();
    if (arg === 'off') {
      const off = disableHoneypot(message.guild.id);
      if (off.startsWith('✅')) logMod(message.guild, message.author, 'Honeypot disabled', 'The honeypot channel was turned off.');
      return message.reply(off);
    }

    const channel = message.mentions.channels.first() ?? message.channel;
    const on = await setupHoneypot(message.guild, channel);
    if (on.startsWith('✅')) logMod(message.guild, message.author, 'Honeypot enabled', `Honeypot set to <#${channel.id}>.`);
    return message.reply(on);
  }

  // !setscrim [clan] [clan] [formats] [banned] [rules] [private server] [time]
  if (command === '`setscrim') {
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
    logMod(
      message.guild,
      message.author,
      'Scrim posted',
      `Scrim **#${result.id}** (${getGuildScrims(message.guild.id).scrims[result.id]?.title ?? 'unknown'}) posted in <#${message.channel.id}>.`
    );

    // Keep the channel clean: remove the raw command (needs Manage Messages)
    message.delete().catch(() => {});

    return message.channel.send(
      `✅ Scrim posted. **Scrim ID: ${result.id}** — use \`\` \`cancelscrim ${result.id}\` \`\` to remove it.` +
        (result.reminderTooLate ? '\n⚠️ The scrim is less than 1 hour away, so no reminder will be sent.' : '')
    );
  }

  // !cancelscrim [scrimid]
  if (command === '`cancelscrim') {
    if (!canManageScrims(message.member)) {
      return message.reply('❌ You are not allowed to use this command.');
    }

    const arg = message.content.trim().split(/\s+/)[1] ?? '';
    const id = arg.replace(/\D/g, ''); // accepts "3", "#3" or "[3]"
    const scrim = await removeScrim(message.guild.id, id);

    if (!scrim) {
      return message.reply('❌ Scrim not found. Usage: `` `cancelscrim [scrimid]` ``');
    }
    logMod(message.guild, message.author, 'Scrim cancelled', `Scrim **#${id}** (${scrim.title}) was cancelled and its announcement removed.`);
    return message.reply(`✅ Scrim **#${id}** (${scrim.title}) cancelled and its announcement removed.`);
  }
});

client.login(process.env.DISCORD_TOKEN);