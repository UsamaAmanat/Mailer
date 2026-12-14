#!/usr/bin/env node
'use strict';
/** Run database migrations: node bin/migrate.js [latest|rollback|status] */
const { db } = require('../src/db');

(async () => {
  const cmd = process.argv[2] || 'latest';
  try {
    if (cmd === 'latest') {
      const [batch, files] = await db.migrate.latest();
      console.log(files.length ? `Batch ${batch}: ran ${files.length} migration(s)\n  ${files.join('\n  ')}` : 'Already up to date.');
    } else if (cmd === 'rollback') {
      const [batch, files] = await db.migrate.rollback();
      console.log(`Rolled back batch ${batch}: ${files.join(', ') || 'nothing'}`);
    } else if (cmd === 'status') {
      const [done, pending] = await db.migrate.list();
      console.log('Completed:', done.map((f) => f.name || f).join(', ') || '-');
      console.log('Pending:', pending.map((f) => f.file || f).join(', ') || '-');
    } else {
      console.error('Usage: node bin/migrate.js [latest|rollback|status]');
      process.exitCode = 2;
    }
  } catch (err) {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
})();
