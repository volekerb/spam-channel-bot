const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { Api } = require('node-telegram-bot-api');
const { MongoClient } = require('mongodb');
const { createHandlers, createApp, hashMedia, registerWebhook } = require('../bot');
const { forChat, ensureSchema } = require('../store');
const { migrate } = require('../migrate');

const a = { id: -1001234567890, type: 'supergroup' };
const b = { id: -1009876543210, type: 'supergroup' };
const shared = { id: 4000001234, username: 'shared' };

function setup(db) {
  const sent = [];
  const bot = {
    sendMessage: async ({ chat_id: id, text }) => sent.push({ id, text }),
    getChatMember: async ({ user_id: user }) => ({ status: user === shared.id ? 'administrator' : 'member' }),
    getChat: async ({ chat_id: id }) => ({ id, type: 'supergroup' })
  };
  const handlers = createHandlers({
    db, bot, me: { id: 1, username: 'testbot' }, getHash: async (_, fileId) => fileId
  });
  const send = (chat, message_id, body, from = shared) =>
    handlers.message({ chat, from, message_id, ...(typeof body === 'string' ? { text: body } : body) });
  return { ...handlers, sent, send };
}

test('invalid chat scopes fail before touching MongoDB', () => {
  for (const id of [null, undefined, 0, 100, '123', String(a.id), -1.5, -Infinity, { $ne: null }]) {
    assert.throws(() => forChat(null, id), /numeric group/);
  }
});

test('private commands, messages and reactions cannot read or write group data', async () => {
  const { send, reaction, sent } = setup(null);
  const chat = { id: shared.id, type: 'private' };
  await send(chat, 1, '/stats');
  await send(chat, 2, '/debug_reactions');
  await send(chat, 3, 'hello');
  await send(a, 4, '/stats@OtherBot');
  await send(chat, 5, '/awards');
  await send(a, 6, '/awards@OtherBot');
  await reaction({ chat, message_id: 1, reactions: [] });
  assert.equal(sent.length, 3);
  assert.ok(sent.every(m => m.text.includes('inside the group')));
});

test('reports, reaction queries and media searches always carry the same chat ID', async () => {
  const queries = [];
  const collection = {
    aggregate: ([{ $match }]) => { queries.push($match); return { toArray: () => [] }; },
    findOne: query => queries.push(query),
    countDocuments: query => queries.push(query),
    find: query => {
      queries.push(query);
      return { sort() { return this; }, limit() { return this; }, toArray: () => [], async *[Symbol.asyncIterator]() {} };
    }
  };
  const store = forChat({ collection: () => collection }, a.id);
  await store.weeklyStats();
  await store.findSimilarMedia('image', 'photo', 123);
  await store.findSimilarMedia('video', 'video', 123);
  await store.reactionSummary();
  assert.equal(queries.length, 5);
  assert.ok(queries.every(q => q.chatId === a.id));
});

test('video and unsupported image hashes are deterministic', async () => {
  const file = Buffer.from('test data');
  assert.equal(await hashMedia(file, 'video'), await hashMedia(file, 'document'));
});

test('webhook rejects missing and invalid secrets before dispatching updates', async t => {
  const updates = [];
  const server = createApp({ message: msg => updates.push(msg) }, 's3cret').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const post = secret => fetch(url + '/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ message: { chat: a } })
  });
  assert.equal((await post('')).status, 403);
  assert.equal((await post('badkey')).status, 403);
  assert.equal((await post('s3cret')).status, 200);
  assert.deepEqual(updates, [{ chat: a }]);
  assert.equal((await fetch(url + '/webhook-info')).status, 404);
});

function integration(title, run) {
  test(title, { skip: !process.env.TEST_MONGO_URI && 'Set TEST_MONGO_URI for MongoDB tests' }, async t => {
    const client = new MongoClient(process.env.TEST_MONGO_URI, { serverSelectionTimeoutMS: 3000 });
    const db = client.db('bot_test_' + randomUUID().replaceAll('-', ''));
    t.after(async () => {
      try { await db.dropDatabase(); } finally { await client.close(); }
    });
    await run(db);
  });
}

integration('migration is repeatable, rebuilds scoped totals, preserves originals and catches late events', async db => {
  const timestamp = new Date();
  const base = { userId: shared.id, username: 'A', chatId: a.id, timestamp };
  await db.collection('media').insertOne({ ...base, originalMessageId: 1, hash: 'aa', mediaType: 'photo' });
  await db.collection('textMessages').insertMany([
    { ...base, messageId: 2 },
    { ...base, messageId: 2, timestamp: new Date(+timestamp + 1000) },
    { ...base, chatId: b.id, messageId: 1, username: 'B' }
  ]);
  await db.collection('messageReactions').insertOne({
    chatId: String(a.id), messageId: '1', lastUpdated: timestamp, totalReactions: 1, reactions: [{ emoji: '👍' }]
  });
  await db.collection('userStats').insertOne({ userId: shared.id, totalMessages: 500 });
  for (const name of ['duplicates', 'duplicateTracking']) {
    await db.collection(name).insertOne({ userId: shared.id, timestamp });
  }
  const check = await migrate(db);
  assert.deepEqual(check.textMessages, { rows: 3, events: 2 });
  assert.equal(await db.collection('chatMessages').countDocuments(), 0);
  await migrate(db, 'apply');
  await migrate(db, 'apply');
  assert.equal(await db.collection('chatMessages').countDocuments(), 3);
  const [user] = await forChat(db, a.id).weeklyStats();
  assert.equal(user.totalMessages, 2);
  assert.equal(user.photoCount, 1);
  assert.equal(user.duplicatesPosted, 0);
  assert.equal((await forChat(db, b.id).weeklyStats())[0].username, 'B');
  assert.equal((await forChat(db, a.id).reactionSummary()).recent[0].totalReactions, undefined);
  await db.collection('textMessages').insertOne({ ...base, messageId: 3 });
  await db.collection('messageReactions').updateOne({}, { $set: {
    lastUpdated: new Date(+timestamp + 2000), totalReactions: 5, reactions: [{ total_count: 5 }]
  } });
  await migrate(db, 'archive');
  assert.deepEqual(await migrate(db, 'archive'), {});
  assert.equal((await forChat(db, a.id).reactionSummary()).recent[0].totalReactions, 5);
  assert.equal(await db.collection('legacy_textMessages').countDocuments(), 4);
  assert.equal(await db.collection('legacy_duplicates').countDocuments(), 1);
  assert.equal(await db.collection('legacy_duplicateTracking').countDocuments(), 1);
  assert.equal(await db.collection('legacy_userStats').countDocuments(), 1);
  assert.equal(await db.collection('chatUserStats').countDocuments({ userId: shared.id }), 2);
  assert.equal((await db.collection('chatUserStats').findOne({ chatId: a.id })).totalMessages, 3);
});

integration('missing chat IDs and conflicting histories cannot silently enter the archive', async db => {
  await ensureSchema(db);
  const row = { userId: shared.id, username: 'someone', timestamp: new Date(), messageId: 42 };
  await assert.rejects(db.collection('chatMessages').insertOne({ ...row, kind: 'text' }), { code: 121 });
  await db.collection('textMessages').insertMany([
    { ...row, chatId: a.id }, { ...row, chatId: a.id, userId: 42 }
  ]);
  await assert.rejects(migrate(db, 'archive'), /mismatches/);
  assert.equal(await db.collection('textMessages').countDocuments(), 2);
});

integration('manual and scheduled reports stay local for shared senders and message IDs', async db => {
  await ensureSchema(db);
  const { sent, send, postWeeklyStats } = setup(db);
  await send(a, 1, { photo: [{ file_id: 'photo' }] }, { id: 2, first_name: '<A & Co>' });
  await send(b, 1, { photo: [{ file_id: 'photo' }] }, { id: 3, username: 'B_only' });
  await Promise.all([send(a, 2, 'hello'), send(a, 2, 'hello'), send(b, 2, 'hi')]);
  await send(b, 3, { photo: [{ file_id: 'photo' }] });
  await send(b, 3, { photo: [{ file_id: 'photo' }] });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, b.id);
  assert.match(sent[0].text, /@B_only.*\n\n.*t.me\/c\/9876543210\/1/);
  await db.collection('chatMessages').insertOne({
    chatId: a.id, messageId: 4, userId: 4, username: 'too_old', kind: 'text', timestamp: new Date(0)
  });
  sent.length = 0;
  await send(a, 5, '/stats@testbot');
  await send(b, 5, '/stats');
  await postWeeklyStats(a.id);
  assert.equal(sent.length, 4);
  for (const { id, text } of sent) {
    assert.match(text, /Текстовые сообщения — 1/);
    assert.doesNotMatch(text, /too_old/);
    if (id === a.id) {
      assert.ok(text.includes('<a href="tg://user?id=2">&lt;A &amp; Co&gt;</a>'));
      assert.doesNotMatch(text, /B_only|id=3"|1 баян/);
    } else {
      assert.equal(id, b.id);
      assert.ok(text.includes('<a href="tg://user?id=3">@B_only</a>'));
      assert.ok(text.includes(`<a href="tg://user?id=${shared.id}">@shared</a> — 1 баян`));
      assert.doesNotMatch(text, /&lt;A|id=2"/);
    }
  }
});

integration('exact video and near image matches respect chat boundaries and the five-minute rule', async db => {
  await ensureSchema(db);
  const first = forChat(db, a.id);
  const second = forChat(db, b.id);
  await first.record({ messageId: 1, userId: 1, username: 'A', kind: 'document', hash: 'abcdefg' });
  await first.record({ messageId: 2, userId: 1, username: 'A', kind: 'video', hash: 'video' });
  assert.equal(await second.findSimilarMedia('abcdefh', 'photo', 2), null);
  assert.equal(await second.findSimilarMedia('video', 'video', 2), null);
  assert.equal(await first.findSimilarMedia('abcdefh', 'photo', 1), null);
  assert.equal((await first.findSimilarMedia('abcdefh', 'photo', 2)).messageId, 1);
  assert.equal(await first.findSimilarMedia('video', 'video', 1), null);
  const later = new Date(Date.now() + 301000);
  assert.equal((await first.findSimilarMedia('video', 'video', 1, later)).messageId, 2);
});

integration('reaction diagnostics are restricted to admins and current-chat updates', async db => {
  await ensureSchema(db);
  const { reaction, send, sent } = setup(db);
  await reaction({ chat: a, message_id: 5, reactions: [{ total_count: 7 }] });
  await reaction({ chat: b, message_id: 5, reactions: [{ total_count: 4 }] });
  await reaction({ chat: b, message_id: 6, new_reaction: [] });
  await send(a, 1, '/debug_reactions', { id: 2 });
  assert.equal(sent.length, 0);
  await send(a, 2, '/debug_reactions');
  assert.match(sent[0].text, /group: 1\nMessage 5: 7$/);
});

integration('Telegram client serializes a scoped webhook, replies and reports using a simulated transport', async db => {
  await ensureSchema(db);
  const calls = [];
  const bot = new Api('test-token', {
    fetch: async (url, init) => {
      const form = await new Request(url, init).formData();
      calls.push({ method: url.split('/').at(-1), ...Object.fromEntries(form) });
      return Response.json({ ok: true, result: true });
    }
  });
  const secret = await registerWebhook(bot, 'https://example.org/', 'test-token');
  assert.equal(calls[0].method, 'setWebhook');
  assert.equal(calls[0].url, 'https://example.org/webhook');
  assert.equal(calls[0].secret_token, secret);
  assert.deepEqual(JSON.parse(calls[0].allowed_updates), ['message', 'message_reaction', 'message_reaction_count']);
  const handlers = createHandlers({ bot, db, me: { id: 1, username: 'testbot' } });
  await handlers.message({ chat: a, from: shared, message_id: 23, text: '300' });
  assert.equal(calls[1].method, 'sendMessage');
  assert.equal(calls[1].chat_id, String(a.id));
  assert.deepEqual(JSON.parse(calls[1].reply_parameters), { message_id: 23 });
  await handlers.message({ chat: b, from: shared, message_id: 23, text: '/stats' });
  assert.equal(calls[2].chat_id, String(b.id));
  assert.match(calls[2].text, /За неделю новых сообщений не было/);
  assert.doesNotMatch(calls[2].text, /shared/);
  await handlers.message({ chat: a, from: shared, message_id: 24, text: '/stats' });
  assert.equal(calls[3].parse_mode, 'HTML');
  assert.ok(calls[3].text.includes(`<a href="tg://user?id=${shared.id}">@shared</a> — 1 сообщение`));
});

integration('archaeology joins only local media and freezes the age when reposted', async db => {
  await ensureSchema(db);
  const day = 86400000;
  const now = new Date();
  const post = (chat, messageId, username, daysAgo, originalMessageId) => ({
    chatId: chat.id, messageId, username, userId: messageId,
    kind: originalMessageId ? 'duplicate' : 'photo', originalMessageId,
    timestamp: new Date(now - daysAgo * day)
  });
  await db.collection('chatMessages').insertMany([
    post(a, 1, 'aOriginal', 429),
    post(a, 2, 'aExplorer', 2, 1),
    post(a, 3, 'aPreviousWeek', 8, 1),
    post(a, 4, 'aOther', 800),
    post(b, 1, 'bOriginal', 6),
    post(b, 2, 'bExplorer', 2, 1),
    post(b, 5, 'bMissingOriginal', 1, 4)
  ]);
  const [explorer] = await forChat(db, a.id).weeklyStats(now);
  assert.equal(explorer.oldestRepostMs, 427 * day);
  const { send, sent, postWeeklyStats } = setup(db);
  await send(a, 6, '/awards@testbot');
  await send(a, 7, '/stats');
  await send(b, 6, '/awards');
  await postWeeklyStats();
  assert.equal(sent.length, 5);
  assert.doesNotMatch(sent[0].text, /Самые активные участники/);
  for (const { id, text } of sent) {
    if (id === a.id) {
      assert.ok(text.includes('Археолог недели — <a href="tg://user?id=2">aExplorer</a> · мему 427 дней'));
      assert.doesNotMatch(text, /aPreviousWeek|aOriginal|bExplorer|bOriginal|bMissing/);
    } else {
      assert.ok(text.includes('Баянист недели — <a href="tg://user?id=2">bExplorer</a>, <a href="tg://user?id=5">bMissingOriginal</a>'));
      assert.doesNotMatch(text, /Археолог|aExplorer|aOther/);
    }
  }
});

integration('rediscovering an old meme earns a single award even after delivery retries', async db => {
  await ensureSchema(db);
  const { send, sent } = setup(db);
  await send(a, 1, '/awards');
  assert.match(sent.pop().text, /Ждём первый мем/);
  await forChat(db, a.id).record({
    messageId: 7, userId: 2, username: 'First', kind: 'photo', hash: 'original'
  }, new Date(Date.now() - 427 * 86400000));
  const media = { photo: [{ file_id: 'original' }] };
  await send(a, 8, media);
  await send(a, 8, media);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /427 дней.*Хорошо сохранился/);
  assert.ok(sent[0].text.includes('<a href="tg://user?id=2">First</a>'));
  assert.match(sent[0].text, /t.me\/c\/1234567890\/7/);
  await send(a, 9, '/awards');
  const winner = `<a href="tg://user?id=${shared.id}">@shared</a>`;
  assert.ok(sent[1].text.includes(`Баянист недели — ${winner} · 1 баян`));
  assert.ok(sent[1].text.includes(`Археолог недели — ${winner} · мему 427 дней`));
  assert.doesNotMatch(sent[1].text, /Мемный дилер|First/);
});
