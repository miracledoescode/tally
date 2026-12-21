import { connect } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { TEST_DATABASE_URL } from './global-setup.js';

/** An empty, migrated database of its own, for tests that count rows. */
export async function freshDatabase(name: string) {
  const admin = connect(TEST_DATABASE_URL);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  await admin.end();
  const sql = connect(TEST_DATABASE_URL.replace(/tally_test$/, name));
  await migrate(sql);
  return sql;
}
