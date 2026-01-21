#!/usr/bin/env node
import sequelize from '../config/db.js';
import { User } from '../models/user.model.js';
import { Op } from 'sequelize';

// Generate a safe base from first name
const safeBase = (name) => String(name || 'user')
  .toLowerCase()
  .trim()
  .replace(/\s+/g, '_')
  .replace(/[^\w\-]/g, '');

async function generateUniqueUsername(base, id) {
  let candidate = `${base}_${id}`;
  let suffix = 0;
  while (true) {
    const exists = await User.findOne({ where: { username: candidate } });
    if (!exists) return candidate;
    suffix += 1;
    candidate = `${base}_${id}_${suffix}`;
  }
}

async function main() {
  try {
    await sequelize.authenticate();
    console.log('DB connected');

    // Find users missing username (NULL or empty)
    const users = await User.findAll({
      where: {
        [Op.or]: [
          { username: null },
          { username: '' }
        ]
      }
    });

    console.log(`Found ${users.length} users without username`);

    let updated = 0;
    for (const u of users) {
      const base = safeBase(u.first_name || u.email?.split('@')[0] || 'user');
      const username = await generateUniqueUsername(base, u.id);
      await u.update({ username });
      console.log(`Updated user id=${u.id} -> username='${username}'`);
      updated += 1;
    }

    console.log(`Backfill complete. Updated ${updated} users.`);
    process.exit(0);
  } catch (err) {
    console.error('Backfill failed:', err.message || err);
    process.exit(1);
  }
}

main();
