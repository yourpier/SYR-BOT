require('dotenv').config();
const { Client, Events, GatewayIntentBits } = require('discord.js');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

client.once(Events.ClientReady, (readyClient) => {
  console.log(`✅ Bot is online! Logged in as ${readyClient.user.tag}`);
});

client.on(Events.MessageCreate, (message) => {
  if (message.author.bot) return;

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
});

client.login(process.env.DISCORD_TOKEN);