const WEEK = 7 * 24 * 60 * 60 * 1000;
const MEDIA = ['photo', 'document', 'video'];

function isChatId(id) {
  return Number.isSafeInteger(id) && id < 0;
}

function isGroup(chat) {
  return isChatId(chat?.id) && ['group', 'supergroup'].includes(chat.type);
}

// Both the lifetime view and the weekly report use the same event definitions.
// A repost is counted separately, as in the original bot.
function userTotals() {
  const count = kind => ({ $sum: { $cond: [{ $eq: ['$kind', kind] }, 1, 0] } });
  return [
    { $group: {
      _id: { chatId: '$chatId', userId: '$userId' },
      username: { $top: { sortBy: { timestamp: -1, messageId: -1 }, output: '$username' } },
      firstSeen: { $min: '$timestamp' },
      lastActive: { $max: '$timestamp' },
      photoCount: count('photo'),
      videoCount: count('video'),
      documentCount: count('document'),
      textCount: count('text'),
      duplicatesPosted: count('duplicate'),
      totalMessages: { $sum: { $cond: [{ $eq: ['$kind', 'duplicate'] }, 0, 1] } }
    } },
    { $set: { chatId: '$_id.chatId', userId: '$_id.userId' } }
  ];
}

async function ensureSchema(db) {
  const positiveId = { bsonType: ['int', 'long', 'double'], minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 };
  const keys = {
    chatId: { ...positiveId, minimum: Number.MIN_SAFE_INTEGER, maximum: -1 },
    messageId: positiveId
  };
  async function create(name, options) {
    try {
      await db.createCollection(name, options);
    } catch (error) {
      if (error.code !== 48) throw error; // NamespaceExists on concurrent startup
    }
  }

  for (const [name, properties] of Object.entries({
    chatMessages: { ...keys, userId: positiveId, timestamp: { bsonType: 'date' },
      kind: { enum: [...MEDIA, 'text', 'duplicate'] } },
    chatReactions: { ...keys, lastUpdated: { bsonType: 'date' } }
  })) {
    await create(name, { validator: { $jsonSchema: {
      bsonType: 'object', required: Object.keys(properties), properties
    } } });
    await db.collection(name).createIndex({ chatId: 1, messageId: 1 }, { unique: true });
  }
  await db.collection('chatMessages').createIndex({ chatId: 1, timestamp: -1 });
  await db.collection('chatMessages').createIndex({ chatId: 1, kind: 1, hash: 1 });
  await db.collection('chatReactions').createIndex({ chatId: 1, lastUpdated: -1 });
  await create('chatUserStats', { viewOn: 'chatMessages', pipeline: userTotals() });
}

function hashDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) distance++;
  }
  return distance;
}

// Only the scheduler enumerates destinations. All content access requires a chat.
async function reportDestinations(db) {
  const ids = await db.collection('chatMessages').distinct('chatId', { kind: { $in: MEDIA } });
  return ids.filter(isChatId);
}

function forChat(db, chatId) {
  if (!isChatId(chatId)) throw new TypeError('Expected a numeric group ID');
  const messages = db.collection('chatMessages');
  const reactions = db.collection('chatReactions');

  async function findSimilarMedia(hash, kind, userId, now = new Date()) {
    const filter = {
      chatId,
      $or: [{ userId: { $ne: userId } }, { timestamp: { $lt: new Date(now - 300000) } }]
    };
    if (kind === 'video') {
      return messages.findOne({ ...filter, kind, hash }, { sort: { timestamp: 1 } });
    }

    // Stream only this chat's images. Prefer the earliest post on a tie.
    const cursor = messages.find({ ...filter, kind: { $in: ['photo', 'document'] } })
      .sort({ timestamp: 1 });
    let best = null;
    let distance = 6;
    for await (const post of cursor) {
      const differences = hashDistance(hash, post.hash);
      if (differences < distance) {
        best = post;
        distance = differences;
        if (!distance) break;
      }
    }
    return best;
  }

  async function record({ messageId, userId, username, kind, hash, originalMessageId }, timestamp = new Date()) {
    const event = { userId, username, kind, timestamp };
    if (hash) event.hash = hash;
    if (originalMessageId) event.originalMessageId = originalMessageId;
    const result = await messages.updateOne(
      { chatId, messageId }, { $setOnInsert: event }, { upsert: true }
    );
    return result.upsertedCount === 1;
  }

  async function weeklyStats(now = new Date()) {
    const week = { chatId, timestamp: { $gte: new Date(now - WEEK), $lte: now } };
    const users = await messages.aggregate([
      { $match: week },
      ...userTotals(),
      { $sort: { totalMessages: -1, userId: 1 } }
    ]).toArray();
    if (!users.some(user => user.duplicatesPosted)) return users;

    // Only the repost must be this week. Message IDs repeat across chats, so
    // scope the original independently and measure age at the time of repost.
    const ages = await messages.aggregate([
      { $match: { ...week, kind: 'duplicate' } },
      { $lookup: {
        from: 'chatMessages',
        localField: 'originalMessageId',
        foreignField: 'messageId',
        pipeline: [
          { $match: { chatId, kind: { $in: MEDIA } } },
          { $project: { _id: 0, timestamp: 1 } }
        ],
        as: 'original'
      } },
      { $unwind: '$original' },
      { $group: {
        _id: '$userId',
        oldestRepostMs: { $max: { $subtract: ['$timestamp', '$original.timestamp'] } }
      } }
    ]).toArray();
    const oldest = new Map(ages.map(age => [age._id, age.oldestRepostMs]));
    return users.map(user => ({ ...user, oldestRepostMs: oldest.get(user.userId) || 0 }));
  }

  async function updateReaction(messageId, counts) {
    // An individual user's change is not the total for the whole message.
    const update = { $set: { lastUpdated: new Date() } };
    if (counts) update.$set.totalReactions = counts.reduce((sum, r) => sum + r.total_count, 0);
    else update.$unset = { totalReactions: '' };
    await reactions.updateOne({ chatId, messageId }, update, { upsert: true });
  }

  async function reactionSummary() {
    const total = await reactions.countDocuments({ chatId });
    const recent = await reactions.find({ chatId }).sort({ lastUpdated: -1 }).limit(5).toArray();
    return { total, recent };
  }

  return { findSimilarMedia, record, weeklyStats, updateReaction, reactionSummary };
}

module.exports = { ensureSchema, forChat, isGroup, isChatId, reportDestinations };
