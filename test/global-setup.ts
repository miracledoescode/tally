import { connect, DEFAULT_DATABASE_URL } from '../src/db.js';

export const TEST_DATABASE_URL = DEFAULT_DATABASE_URL.replace(/tally$/, 'tally_test');

// Tests get a fresh database each run: events cannot be deleted, so we drop instead.
export default async function setup() {
  const admin = connect(DEFAULT_DATABASE_URL);
  await admin`DROP DATABASE IF EXISTS tally_test WITH (FORCE)`;
  await admin`CREATE DATABASE tally_test`;
  await admin.end();
}
