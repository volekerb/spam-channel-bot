// List of common rude Russian words/phrases
const RUDE_WORDS = [
  'нахер', 'нахуй', 'пнх', 'жопу', 'жопа', 'сука', 'бля', 'блядь',
  'ебать', 'ебу', 'еби', 'хуй', 'хуя', 'хую', 'пиздец', 'пизда',
  'хуево', 'хренова', 'говно', 'мразь'
];

// The infamous quote response split into sentences
const RUDE_RESPONSE_SENTENCES = [
  'Ублюдок, мать твою, а ну, иди сюда, говно собачье, а?',
  'Что, сдуру решил ко мне лезть?',
  'Ты, засранец вонючий, мать твою, а?',
  'Ну, иди сюда, попробуй меня трахнуть – я тебя сам трахну, ублюдок, онанист чертов, будь ты проклят!',
  'Иди, идиот, трахать тебя и всю твою семью!',
  'Говно собачье, жлоб вонючий, дерьмо, сука, падла!',
  'Иди сюда, мерзавец, негодяй, гад!',
  'Иди сюда, ты, говно, жопа!'
];

// Check if text contains rude words
function containsRudeWords(text) {
  if (!text) return false;
  const lowerText = text.toLowerCase();
  return RUDE_WORDS.some(word => lowerText.includes(word));
}

function replyToBot(msg, botId) {
  if (msg.reply_to_message?.from?.id !== botId || !containsRudeWords(msg.text)) return;
  return RUDE_RESPONSE_SENTENCES[Math.floor(Math.random() * RUDE_RESPONSE_SENTENCES.length)];
}

async function replyToText(bot, msg) {
  const chatId = msg.chat.id;
  // Check if message ends with "нет" (with optional punctuation) and respond
  // Handles homoglyphs: е(Cyrillic) = e(Latin), н can be written as h visually
  if (/(?:^|\s)[нn][еeё][тt][?!.,]*$/i.test(msg.text)) {
    await bot.sendMessage(chatId, 'Пидора ответ', { reply_to_message_id: msg.message_id });
  }

  // Check if message contains "сука" and respond
  if (/сука/i.test(msg.text)) {
    await bot.sendMessage(chatId, 'Внимание, обнаружена сучара', { reply_to_message_id: msg.message_id });
  }

  // Check if message ends with "да" (with optional punctuation) and respond
  if (/(?:^|\s)да[?!.,]*$/i.test(msg.text)) {
    await bot.sendMessage(chatId, 'Пизда', { reply_to_message_id: msg.message_id });
  }

  // Check if message contains "300" as a complete number (not part of a longer number) and respond
  if (/(?<!\d)300(?!\d)/.test(msg.text)) {
    await bot.sendMessage(chatId, 'Отсоси у тракториста', { reply_to_message_id: msg.message_id });
  }

  // Check if message contains "точно" (with homoglyph variants) as a complete word and respond
  if (/(?:^|\s)[тt][оo]ч[нnh][оo](?:\s|[?!.,]|$)/i.test(msg.text)) {
    await bot.sendMessage(chatId, 'соси сочно', { reply_to_message_id: msg.message_id });
  }

  // 1% chance to reply to @brekelov
  if (msg.from.username === 'brekelov' && Math.random() < 0.01) {
    await bot.sendMessage(chatId, 'люблю тебя, папочка', { reply_to_message_id: msg.message_id });
  }
}

module.exports = { replyToBot, replyToText };
