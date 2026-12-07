require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client,
  Events,
  GatewayIntentBits,
  PermissionsBitField,
  EmbedBuilder
} = require('discord.js');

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

function isAdmin(message) {
  return message.member?.permissions.has(PermissionsBitField.Flags.Administrator);
}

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

client.once(Events.ClientReady, (readyClient) => {
  console.log(`✅ Bot is online! Logged in as ${readyClient.user.tag}`);
});

client.on(Events.MessageCreate, (message) => {
  if (message.author.bot) return;
  if (!message.guild) return; // ranking commands only work in servers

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
    const embed = new EmbedBuilder()
      .setTitle('📖 Syr Commands')
      .setColor(0x3498db)
      .addFields(
        {
          name: 'General',
          value: [
            '`!ping` — Check if the bot is online.',
            '`!hello` — The bot greets you.',
            '`!info` — Shows info about the bot.',
            '`!help` — Shows this list of commands.'
          ].join('\n')
        },
        {
          name: 'Ranking',
          value: [
            '`!ranks` — Shows the top 10 members by kills, highest first.'
          ].join('\n')
        },
        {
          name: 'Admin only',
          value: [
            '`!akill @user [amount]` — Adds kills to a member.',
            '`!rkill @user [amount]` — Removes kills from a member.'
          ].join('\n')
        }
      );

    return message.reply({ embeds: [embed] });
  }

  // !ranks command (everyone)
  if (command === '!ranks') {
    const guildRanks = getGuildRanks(message.guild.id);
    const sorted = Object.entries(guildRanks)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10);

    if (sorted.length === 0) {
      return message.reply('No one is on the ranking yet.');
    }

    const medals = ['🥇', '🥈', '🥉'];
    const lines = sorted.map(([userId, kills], i) => {
      const place = medals[i] || `**${i + 1}.**`;
      return `${place} <@${userId}> — **${kills}** kills`;
    });

    const embed = new EmbedBuilder()
      .setTitle('🏆 Ranking Standing')
      .setDescription(lines.join('\n'))
      .setColor(0xf1c40f)
      .setFooter({ text: 'Top 10 by kills' });

    return message.reply({ embeds: [embed] });
  }

  // !akill @user [amount] (admin only)
  if (command === '!akill') {
    if (!isAdmin(message)) {
      return message.reply('❌ Only admins can use this command.');
    }

    const { target, amount } = parseKillArgs(message);
    if (!target || target.bot || isNaN(amount) || amount <= 0) {
      return message.reply('Usage: `!akill @user [amount]`');
    }

    const guildRanks = getGuildRanks(message.guild.id);
    guildRanks[target.id] = (guildRanks[target.id] || 0) + amount;
    saveRanks();

    return message.reply(
      `✅ Added **${amount}** kills to ${target}. Total: **${guildRanks[target.id]}**`
    );
  }

  // !rkill @user [amount] (admin only)
  if (command === '!rkill') {
    if (!isAdmin(message)) {
      return message.reply('❌ Only admins can use this command.');
    }

    const { target, amount } = parseKillArgs(message);
    if (!target || target.bot || isNaN(amount) || amount <= 0) {
      return message.reply('Usage: `!rkill @user [amount]`');
    }

    const guildRanks = getGuildRanks(message.guild.id);
    const current = guildRanks[target.id] || 0;
    const updated = Math.max(0, current - amount);

    if (updated === 0) {
      delete guildRanks[target.id]; // remove from the board at 0
    } else {
      guildRanks[target.id] = updated;
    }
    saveRanks();

    return message.reply(
      `✅ Removed **${current - updated}** kills from ${target}. Total: **${updated}**`
    );
  }
});

client.login(process.env.DISCORD_TOKEN);
