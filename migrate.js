const { MongoClient } = require('mongodb');
const { ensureSchema } = require('./store');

const keys = ['chatId', 'messageId'];
const sources = {
  media: {
    target: 'chatMessages',
    project: { chatId: 1, messageId: '$originalMessageId', userId: 1, username: 1,
      timestamp: 1, kind: '$mediaType', hash: 1 }
  },
  textMessages: {
    target: 'chatMessages',
    project: { chatId: 1, messageId: 1, userId: 1, username: 1, timestamp: 1, kind: { $literal: 'text' } }
  },
  messageReactions: {
    target: 'chatReactions',
    project: {
      chatId: { $toLong: '$chatId' }, messageId: { $toLong: '$messageId' }, lastUpdated: 1,
      // Older individual updates only contain the last user's reactions.
      totalReactions: { $cond: [
        { $isNumber: { $arrayElemAt: ['$reactions.total_count', 0] } }, '$totalReactions', '$$REMOVE'
      ] }
    }
  }
};
const legacy = [...Object.keys(sources), 'userStats', 'duplicates', 'duplicateTracking'];

function pipeline(name) {
  const stages = [{ $project: { _id: 0, ...sources[name].project } }];
  if (name === 'textMessages') {
    // Collapse retries only for the same sender in the same chat and message.
    // Other collisions must fail verification before archival.
    stages.push(
      { $sort: { timestamp: 1 } },
      { $group: { _id: { chatId: '$chatId', messageId: '$messageId', userId: '$userId' },
        first: { $first: '$$ROOT' } } },
      { $replaceWith: '$first' }
    );
  }
  return stages;
}

async function verify(source, name) {
  const { target, project } = sources[name];
  const comparisons = Object.keys(project).map(field => {
    const op = field === 'lastUpdated' ? '$gte' : '$eq';
    return { [op]: [`$copy.${field}`, `$${field}`] };
  });
  const result = await source.aggregate([
    ...pipeline(name),
    { $lookup: {
      from: target, let: { chat: '$chatId', msg: '$messageId' },
      pipeline: [{ $match: { $expr: { $and: [
        { $eq: ['$chatId', '$$chat'] }, { $eq: ['$messageId', '$$msg'] }
      ] } } }], as: 'copy'
    } },
    { $set: { copy: { $arrayElemAt: ['$copy', 0] } } },
    { $match: { $expr: { $not: [name === 'messageReactions'
      ? { $gte: ['$copy.lastUpdated', '$lastUpdated'] }
      : { $and: comparisons }] } } },
    { $count: 'mismatches' }
  ]).next();
  if (result) throw new Error(`${name}: ${result.mismatches} mismatches, refusing to archive`);
}

async function migrate(db, mode = 'check') {
  if (!['check', 'apply', 'archive'].includes(mode)) throw new Error('Invalid migration mode');
  const present = new Set((await db.listCollections().toArray()).map(c => c.name));
  const names = legacy.filter(name => present.has(name));
  const report = {};
  for (const name of names) {
    if (present.has('legacy_' + name)) throw new Error(`Both live and archived copies of ${name} exist`);
    const source = db.collection(name);
    report[name] = { rows: await source.countDocuments() };
    if (sources[name]) {
      const row = await source.aggregate([...pipeline(name), { $count: 'count' }]).next();
      report[name].events = row?.count || 0;
    } else if (await source.findOne({ chatId: { $exists: true } }, { projection: { _id: 1 } })) {
      throw new Error(`${name} has scoped rows requiring review`);
    }
  }
  if (mode === 'check') return report;

  await ensureSchema(db);
  for (const name of names.filter(name => sources[name])) {
    const source = db.collection(name);
    const { target } = sources[name];
    const whenMatched = name === 'messageReactions'
      ? [{ $replaceWith: { $cond: [
        { $gt: ['$$new.lastUpdated', '$lastUpdated'] }, '$$new', '$$ROOT'
      ] } }]
      : 'keepExisting';
    await source.aggregate([...pipeline(name), {
      $merge: { into: target, on: keys, whenMatched, whenNotMatched: 'insert' }
    }]).toArray();
    await verify(source, name);
    report[name].verified = true;
  }
  // Run only once all old writers are gone. Never drop or replace a collection.
  if (mode === 'archive') {
    for (const name of names) {
      if (await db.collection(name).countDocuments() !== report[name].rows) {
        throw new Error(`${name} changed during migration, stop legacy writers first`);
      }
    }
    for (const name of names) {
      await db.collection(name).rename('legacy_' + name, { dropTarget: false });
      report[name].archived = true;
    }
  }
  return report;
}

async function main() {
  const uri = process.env.MONGO_PUBLIC_URL || process.env.MONGODB_URI || process.env.DATABASE_URL;
  if (!uri) throw new Error('Missing MongoDB URL');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  try {
    const mode = process.argv[2]?.replace(/^--/, '') || 'check';
    console.log(await migrate(client.db('duplicate_detector'), mode));
  } finally {
    await client.close();
  }
}

if (require.main === module) main().catch(error => {
  // MongoDB errors may contain documents, connection strings or key values.
  console.error('Migration failed:', error.name === 'Error' ? error.message : error.name, error.code || '');
  process.exitCode = 1;
});

module.exports = { migrate };
