const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatStats, formatAwards, duplicateMessage } = require('../messages');

const day = 86400000;
const chat = { id: -1001234567890, type: 'supergroup' };
const original = {
  chatId: chat.id, messageId: 32, timestamp: new Date('2025-01-02T18:00:00Z'), username: '<Ivan & Co>'
};

test('repost jokes change with age and use Russian number forms', () => {
  for (const [age, wording] of [
    [59999, 'Меньше минуты'], [60000, '1 минуту назад'], [120000, '2 минуты назад'],
    [3600000, '1 час назад'], [11 * 3600000, '11 часов назад'], [day, '1 день'],
    [7 * day, 'Археолога недели'], [21 * day, '21 день'], [22 * day, '22 дня'],
    [30 * day, 'кисточкой'], [112 * day, '112 дней'], [427 * day, '427 дней']
  ]) {
    const text = duplicateMessage(chat, original, new Date(+original.timestamp + age), 33);
    assert.ok(text.includes(wording), text);
    assert.match(text, /&lt;Ivan &amp; Co&gt; · 02\.01\.2025/);
    assert.match(text, /https:\/\/t.me\/c\/1234567890\/32"/);
  }
  const group = { ...chat, type: 'group' };
  const now = new Date(+original.timestamp + 427 * day);
  const variants = [33, 34, 35].map(id => duplicateMessage(group, original, now, id));
  assert.equal(new Set(variants).size, 3);
  assert.doesNotMatch(variants.join(''), /t.me|undefined/);
  assert.throws(() => duplicateMessage({ ...chat, id: -99 }, original, now, 33), /another chat/);
});

const zero = { photoCount: 0, videoCount: 0, documentCount: 0, duplicatesPosted: 0, totalMessages: 0 };

test('Russian reports mention legacy handles, display names and current handles by ID', () => {
  const users = [
    { ...zero, userId: 4567890123, username: 'old_handle', totalMessages: 102, photoCount: 12 },
    { ...zero, userId: 25, username: 'Артём <&>', totalMessages: 51, duplicatesPosted: 2 },
    { ...zero, userId: 26, username: '@known_handle', totalMessages: 25, duplicatesPosted: 11 },
    { ...zero, userId: 27, username: null, totalMessages: 11 }
  ];
  const report = formatStats(users);
  const legacy = '<a href="tg://user?id=4567890123">old_handle</a>';
  const display = '<a href="tg://user?id=25">Артём &lt;&amp;&gt;</a>';
  const current = '<a href="tg://user?id=26">@known_handle</a>';
  assert.ok(report.includes(`1. ${legacy} — 102 сообщения`));
  assert.ok(report.includes(`2. ${display} — 51 сообщение`));
  assert.ok(report.includes(`3. ${current} — 25 сообщений`));
  assert.ok(report.includes('<a href="tg://user?id=27">Участник</a> — 11 сообщений'));
  assert.ok(report.includes(`1. ${current} — 11 баянов`));
  assert.ok(report.includes(`2. ${display} — 2 баяна`));
  assert.ok(formatAwards(users).includes(`Мемный дилер — ${legacy}`));
  assert.ok(formatAwards(users).includes(`Баянист недели — ${current}`));
  assert.doesNotMatch(report, /@@|@old_handle|@Артём/);
});

test('empty reports stay in Russian and malformed IDs never become links', () => {
  const empty = formatStats([]);
  assert.match(empty, /Статистика чата за неделю/);
  assert.match(empty, /За неделю ни одного баяна!/);
  assert.doesNotMatch(empty.replace(/<\/?b>/g, ''), /[A-Za-z]/);
  for (const userId of [undefined, 0, -4, 1.1, '12" onclick="bad', Number.MAX_SAFE_INTEGER + 1]) {
    const report = formatStats([{ ...zero, userId, username: '<Ира>', totalMessages: 3 }]);
    assert.match(report, /&lt;Ира&gt; — 3 сообщения/);
    assert.doesNotMatch(report, /<a |onclick/);
  }
});

test('only qualifying categories are shown and every tie shares the title', () => {
  assert.equal(formatAwards([]), '');
  const talker = { ...zero, username: 'talker', totalMessages: 99 };
  assert.equal(formatAwards([talker]), '');
  const users = [
    talker,
    { ...zero, username: '<A>', photoCount: 1, documentCount: 1, totalMessages: 2 },
    { ...zero, username: 'B', videoCount: 2, totalMessages: 2 },
    { ...zero, username: 'C', duplicatesPosted: 12, oldestRepostMs: 7 * day - 1 },
    { ...zero, username: 'D', duplicatesPosted: 1, oldestRepostMs: 7 * day }
  ];
  const report = formatAwards(users);
  assert.match(report, /Мемный дилер — &lt;A&gt;, B · 2 свежих мема/);
  assert.match(report, /Баянист недели — C · 12 баянов/);
  assert.match(report, /Археолог недели — D · мему 7 дней/);
  assert.doesNotMatch(report, /talker/);
  assert.ok(formatStats(users).includes(report));
  assert.doesNotMatch(formatAwards(users.slice(0, -1)), /Археолог/);
  const tie = Array.from({ length: 10 }, (_, i) => ({ ...zero, username: 'u' + i, duplicatesPosted: 1 }));
  assert.match(formatAwards(tie), /u0, u1, u2 и ещё 7 · 1 баян/);
});
