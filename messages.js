const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const plural = new Intl.PluralRules('ru');

function quantity(n, one, few, many) {
  const form = plural.select(n);
  return `${n} ${form === 'one' ? one : form === 'few' ? few : many}`;
}

const days = n => quantity(n, 'день', 'дня', 'дней');

function escapeHtml(text) {
  return String(text || 'Anonymous').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatAwards(users) {
  const awards = [];
  function award(title, score, describe, minimum = 1) {
    const best = users.reduce((max, user) => Math.max(max, score(user)), 0);
    if (best < minimum) return;
    const winners = users.filter(user => score(user) === best);
    const names = winners.slice(0, 3).map(user => escapeHtml(user.username)).join(', ');
    const others = winners.length > 3 ? ` и ещё ${winners.length - 3}` : '';
    awards.push(`${title} — ${names}${others} · ${describe(best)}`);
  }

  award('📦 Мемный дилер', u => u.photoCount + u.videoCount + u.documentCount,
    n => quantity(n, 'свежий мем', 'свежих мема', 'свежих мемов'));
  award('🪗 Баянист недели', u => u.duplicatesPosted, n => quantity(n, 'баян', 'баяна', 'баянов'));
  award('🦴 Археолог недели', u => Math.floor((u.oldestRepostMs || 0) / DAY),
    n => `мему ${days(n)}`, 7);
  return awards.length ? ['🏆 <b>Награды недели</b>', ...awards].join('\n') : '';
}

function formatStats(users) {
  const awards = formatAwards(users);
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
    ...(offenders.length ? [] : ['No duplicates posted this week! 🎉']),
    ...(awards ? ['', awards] : [])
  ].join('\n');
}

function archaeology(age, messageId) {
  // Vary the punchline across reposts but keep it stable on delivery retries.
  const pick = (...lines) => lines[messageId % lines.length];
  if (age < MINUTE) return '⚡ Меньше минуты между постами. Вы это хором отправили?';
  if (age < HOUR) {
    const minutes = quantity(Math.floor(age / MINUTE), 'минуту', 'минуты', 'минут');
    return `⚡ Этот мем был здесь <b>${minutes} назад</b>. У меня ещё первый открыт.`;
  }
  if (age < DAY) {
    const hours = quantity(Math.floor(age / HOUR), 'час', 'часа', 'часов');
    return `🎬 Премьера была <b>${hours} назад</b>. Кто опоздал, рассаживайтесь.`;
  }
  const ageInDays = Math.floor(age / DAY);
  const ageText = `Этому мему в нашем чате <b>${days(ageInDays)}</b>.`;
  if (ageInDays >= 365) return `🦖 ${ageText} ${pick(
    'Когда его сюда принесли, у него ещё был хвост.',
    'Палеонтологи просят больше не трогать экспонат.',
    'Хорошо сохранился. Даже пиксели родные.'
  )}`;
  if (ageInDays >= 30) return `🏺 ${ageText} ${pick(
    'Аккуратнее с кисточкой, там ещё подпись внизу.',
    'Судя по слою пыли, раскопки шли в папке «Загрузки».',
    'Табличку «Руками не трогать» кто снял?'
  )}`;
  if (ageInDays >= 7) return `🦴 ${ageText} ${pick(
    'Заявка на «Археолога недели» принята.',
    'Лопату можно сдать на выходе.',
    'Экспедиция в историю чата вернулась с находкой.'
  )}`;
  return `🪗 ${ageText} Уже играем на бис?`;
}

function duplicateMessage(chat, original, now, messageId) {
  if (original.chatId !== chat.id) throw new Error('Original belongs to another chat');
  const date = original.timestamp.toISOString().slice(0, 10).split('-').reverse().join('.');
  const poster = escapeHtml(original.username);
  let text = `${archaeology(now - original.timestamp, messageId)}\n\n📜 В архиве чата — ${poster} · ${date}`;
  const internalId = /^-100(\d+)$/.exec(String(chat.id))?.[1];
  if (chat.type === 'supergroup' && internalId) {
    text += `\n\n📎 <a href="https://t.me/c/${internalId}/${original.messageId}">Открыть оригинал</a>`;
  }
  return text;
}

module.exports = { formatStats, formatAwards, duplicateMessage };
