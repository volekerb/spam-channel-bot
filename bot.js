const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { Api, longPoll } = require('node-telegram-bot-api');
const { MongoClient } = require('mongodb');
const cron = require('node-cron');
const express = require('express');
const fetch = require('node-fetch');
const imageHash = promisify(require('image-hash').imageHash);
const { ensureSchema, forChat, isGroup, isChatId, reportDestinations } = require('./store');
const { replyToBot, replyToText } = require('./jokes');

const allowedUpdates = ['message', 'message_reaction', 'message_reaction_count'];
const help = [
  'Duplicate Detector Bot',
  '/stats – This group’s last seven days',
  '/group_info – Group and bot permissions',
  '/debug_reactions – Recent reaction activity in this group (admins)',
  '/help – Show this message'
].join('\n');

function logError(action, error) {
  // Telegram errors can include the token, chat data and the request body.
  console.error(action, error.name, error.code || '', error.response?.statusCode || '');
}

function escapeHtml(text) {
  return String(text || 'Anonymous').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatStats(users) {
  const contributors = users.filter(u => u.totalMessages > 0).slice(0, 5);
  const offenders = users.filter(u => u.duplicatesPosted > 0)
    .sort((a, b) => b.duplicatesPosted - a.duplicatesPosted).slice(0, 3);
  const sum = key => users.reduce((total, u) => total + u[key], 0);
  const label = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return [
    '📊 <b>Weekly Channel Statistics</b> 📊', '',
    '<b>Top Contributors:</b>',
    ...contributors.map((u, i) => `${i + 1}. ${escapeHtml(u.username)}: ${label(u.totalMessages, 'message')}`),
    ...(contributors.length ? [] : ['No posts this week.']),
    '', '<b>Media Breakdown:</b>',
    `📷 Photos: ${sum('photoCount')}`,
    `🎬 Videos: ${sum('videoCount')}`,
    `📎 Image documents: ${sum('documentCount')}`,
    `💬 Text Messages: ${sum('textCount')}`,
    '', '<b>Duplicate Offenders:</b>',
    ...offenders.map((u, i) => `${i + 1}. ${escapeHtml(u.username)}: ${label(u.duplicatesPosted, 'duplicate')}`),
    ...(offenders.length ? [] : ['No duplicates posted this week! 🎉'])
  ].join('\n');
}

async function hashMedia(buffer, kind) {
  if (kind !== 'video') {
    try {
      // No shared temporary files, even for simultaneous uploads.
      return await imageHash({ data: buffer }, 16, true);
    } catch {
      // Unsupported image formats still get exact duplicate detection.
    }
  }
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function downloadHash(bot, fileId, kind) {
  const { file_path } = await bot.getFile({ file_id: fileId });
  if (!file_path) throw new Error('Telegram file unavailable');
  const url = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file_path}`;
  const response = await fetch(url, { timeout: 30000, size: 20 * 1024 * 1024 });
  if (!response.ok) throw new Error('Telegram download failed');
  return hashMedia(await response.buffer(), kind);
}

function duplicateMessage(chat, original, kind) {
  const date = original.timestamp.toISOString().slice(0, 10).split('-').reverse().join('.');
  const poster = escapeHtml(original.username);
  let text = `⚠️ <b>Duplicate Content Detected</b> ⚠️\n\nThis ${kind} has already been posted by ${poster} on ${date}.`;
  const internalId = /^-100(\d+)$/.exec(String(chat.id))?.[1];
  if (chat.type === 'supergroup' && internalId) {
    text += `\n\n📎 <a href="https://t.me/c/${internalId}/${original.messageId}">View original message</a>`;
  }
  return text;
}

function createHandlers({ bot, db, me, getHash = downloadHash }) {
  const textStreaks = new Map();
  const sendMessage = (chat_id, text, options) => bot.sendMessage({ chat_id, text, ...options });

  async function sendStats(chatId) {
    const users = await forChat(db, chatId).weeklyStats();
    await sendMessage(chatId, formatStats(users), { parse_mode: 'HTML' });
  }

  async function postWeeklyStats(configuredGroup) {
    const destinations = new Set(await reportDestinations(db));
    if (isChatId(configuredGroup)) destinations.add(configuredGroup);
    for (const chatId of destinations) {
      try {
        const chat = await bot.getChat({ chat_id: chatId });
        if (isGroup(chat) && chat.id === chatId) await sendStats(chatId);
      } catch (error) {
        logError('Weekly report failed', error);
      }
    }
  }

  async function message(msg) {
    const chat = msg.chat;
    if (!msg.from || !chat) return;
    const chatId = chat.id;
    const command = msg.text?.match(/^\/(\w+)(?:@(\w+))?(?:\s|$)/);
    if (command?.[2] && command[2].toLowerCase() !== me.username.toLowerCase()) return;
    if (command?.[1] === 'help') return sendMessage(chatId, help);
    if (!isGroup(chat)) {
      if (chat.type === 'private' && command) {
        return sendMessage(chatId, 'Use this command inside the group you want to check.');
      }
      return;
    }

    const store = forChat(db, chatId);
    const userId = msg.from.id;
    if (command) {
      switch (command[1]) {
        case 'stats':
          return sendStats(chatId);
        case 'debug_reactions': {
          const member = await bot.getChatMember({ chat_id: chatId, user_id: userId });
          if (!['creator', 'administrator'].includes(member.status)) return;
          const { total, recent } = await store.reactionSummary();
          return sendMessage(chatId, [
            `Messages with reaction updates in this group: ${total}`,
            ...recent.map(r => `Message ${r.messageId}: ${r.totalReactions ?? 'individual update'}`)
          ].join('\n'));
        }
        case 'group_info': {
          const member = await bot.getChatMember({ chat_id: chatId, user_id: me.id });
          return sendMessage(chatId, [
            `Group: ${chat.title} (${chat.type})`,
            `Bot status: ${member.status}`,
            `Can delete messages: ${member.can_delete_messages ? 'yes' : 'no'}`
          ].join('\n'));
        }
        default:
          return;
      }
    }

    const reply = (text, options) => sendMessage(chatId, text, {
      reply_parameters: { message_id: msg.message_id }, ...options
    });
    const comeback = replyToBot(msg, me.id);
    if (comeback) return reply(comeback);

    const username = msg.from.username ? '@' + msg.from.username
      : [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ');
    const event = { messageId: msg.message_id, userId, username };
    const photo = msg.photo?.at(-1);
    const document = msg.document?.mime_type?.startsWith('image/') && msg.document;
    const file = photo || msg.video || document;
    if (file) {
      const kind = photo ? 'photo' : msg.video ? 'video' : 'document';
      const hash = await getHash(bot, file.file_id, kind);
      const original = await store.findSimilarMedia(hash, kind, userId);
      const inserted = await store.record(original
        ? { ...event, kind: 'duplicate', originalMessageId: original.messageId }
        : { ...event, kind, hash });
      if (!inserted) return;
      textStreaks.delete(chatId);
      if (original) {
        await reply(duplicateMessage(chat, original, kind), {
          parse_mode: 'HTML', link_preview_options: { is_disabled: true }
        });
      }
    } else if (msg.text && !msg.text.startsWith('/')) {
      if (!await store.record({ ...event, kind: 'text' })) return;
      const count = (textStreaks.get(chatId) || 0) + 1;
      textStreaks.set(chatId, count % 50);
      if (count === 50) await sendMessage(chatId, 'Что-то вы раскудахтались, где мемасы, петушки?');
      await replyToText(reply, msg);
    }
  }

  async function reaction(update) {
    if (!isGroup(update.chat)) return;
    await forChat(db, update.chat.id).updateReaction(update.message_id, update.reactions);
  }

  return { message, reaction, postWeeklyStats };
}

async function dispatch(handlers, { message, message_reaction, message_reaction_count }) {
  if (message) return handlers.message(message);
  const reaction = message_reaction || message_reaction_count;
  if (reaction) return handlers.reaction(reaction);
}

function createApp(handlers, secret) {
  const app = express();
  app.get('/health', (req, res) => res.json({ status: 'OK' }));
  if (secret) {
    app.post('/webhook', (req, res, next) => {
      const header = Buffer.from(req.get('X-Telegram-Bot-Api-Secret-Token') || '');
      if (header.length !== secret.length || !crypto.timingSafeEqual(header, Buffer.from(secret))) {
        return res.sendStatus(403);
      }
      next();
    }, express.json(), async (req, res) => {
      try {
        await dispatch(handlers, req.body);
        res.sendStatus(200);
      } catch (error) {
        logError('Update failed', error);
        // Retry database outages, but avoid repeated Telegram replies on API errors.
        res.sendStatus(error.name.startsWith('Mongo') ? 503 : 200);
      }
    });
  }
  return app;
}

async function registerWebhook(bot, url, token) {
  const secret = crypto.createHmac('sha256', token).update('telegram-webhook-v1').digest('hex');
  await bot.setWebhook({
    url: url.replace(/\/$/, '') + '/webhook',
    allowed_updates: allowedUpdates,
    secret_token: secret
  });
  return secret;
}

async function poll(bot, handlers) {
  const updates = longPoll(bot, { allowedUpdates, onError: error => logError('Polling failed', error) });
  for await (const update of updates) {
    await dispatch(handlers, update).catch(error => logError('Update failed', error));
  }
}

async function start() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const uri = process.env.MONGODB_URI || process.env.DATABASE_URL;
  const useWebhook = process.env.NODE_ENV === 'production' || process.env.USE_WEBHOOK === 'true';
  const url = process.env.WEBHOOK_URL;
  if (!token || !uri || (useWebhook && !url)) throw new Error('Missing bot configuration');

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db('duplicate_detector');
  await ensureSchema(db);
  const bot = new Api(token, { timeoutMs: 30000 });
  const handlers = createHandlers({ bot, db, me: await bot.getMe() });
  const secret = useWebhook && await registerWebhook(bot, url, token);
  if (!useWebhook) {
    poll(bot, handlers).catch(error => {
      logError('Polling stopped', error);
      process.exit(1);
    });
  }

  cron.schedule('0 12 * * 0', () => {
    handlers.postWeeklyStats(Number(process.env.TELEGRAM_GROUP_ID))
      .catch(error => logError('Scheduling reports failed', error));
  }, { timezone: 'UTC' });

  createApp(handlers, secret).listen(process.env.PORT || 3000, () => {
    console.log('Bot ready with per-chat statistics', useWebhook ? 'webhook' : 'polling');
  });
}

if (require.main === module) start().catch(error => {
  logError('Bot startup failed', error);
  process.exit(1);
});

module.exports = { createApp, createHandlers, formatStats, hashMedia, registerWebhook };
