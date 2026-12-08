import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { initDb, getDb } from '../lib/db.mjs';
import { HUMAN } from '../lib/identity.mjs';
import { recordReadRanges, finishReading, personalFinishes } from '../lib/reader-state.mjs';
import { handleRequest } from '../lib/routes.mjs';

function makeRequest(url, body) {
  const req = Readable.from([JSON.stringify(body)]);
  req.method = 'POST';
  req.url = url;
  req.headers = {}; req.actor=HUMAN;
  return req;
}

function makeResponse() {
  return {
    status: null,
    body: null,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers = {}) {
      this.status = status;
      Object.assign(this.headers, headers);
    },
    end(body = '') { this.body = String(body); },
  };
}

test('finish route preserves the first completion date', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-finish-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initDb(path.join(dir, 'coread.db'));

  const db = getDb();
  const bookId = Number(db.prepare('INSERT INTO books (title) VALUES (?)').run('测试书').lastInsertRowid);
  db.prepare('INSERT INTO book_paragraphs(book_id,idx,content) VALUES(?,?,?),(?,?,?)')
    .run(bookId,0,'首段',bookId,1,'末段');
  db.prepare("INSERT INTO reading_finished(book_id,book_title,finished_at) VALUES(?,'旧共享','2026-01-01')").run(bookId);
  assert.equal(personalFinishes(db,'user').length,0);
  db.close();
  const coverage=paragraph_idx=>({paragraph_idx,start_offset:0,end_offset:2});
  recordReadRanges('user',bookId,[coverage(1)]);
  recordReadRanges('aion',bookId,[coverage(0),coverage(1)]);
  assert.equal(finishReading('aion',bookId,'2026-09-07').finished_at,'2026-09-07');
  assert.throws(()=>finishReading('connor',bookId),{status:409});
  const jump=makeResponse();
  await handleRequest(makeRequest(`/v1/books/${bookId}/finish`, { finished_date: '2026-09-06' }), jump);
  assert.equal(jump.status,409);
  recordReadRanges('user',bookId,[coverage(0)]);

  const first = makeResponse();
  await handleRequest(makeRequest(`/v1/books/${bookId}/finish`, { finished_date: '2026-09-06' }), first);
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.body).finished_at, '2026-09-06');

  const repeated = makeResponse();
  await handleRequest(makeRequest(`/v1/books/${bookId}/finish`, { finished_date: '2026-09-08' }), repeated);
  assert.equal(repeated.status, 200);
  assert.equal(JSON.parse(repeated.body).finished_at, '2026-09-06');

  const verify = getDb(true);
  assert.equal(
    personalFinishes(verify,'user',bookId)[0].finished_at,
    '2026-09-06',
  );
  assert.equal(personalFinishes(verify,'aion',bookId)[0].finished_at,'2026-09-07');
  assert.deepEqual(personalFinishes(verify,'connor',bookId),[]);
  assert.equal(verify.prepare('SELECT finished_at FROM reading_finished WHERE book_id=?').get(bookId).finished_at,'2026-01-01');
  assert.equal(verify.prepare("SELECT count(*) AS n FROM study_journal WHERE kind='finished'").get().n,2);
  verify.close();
});
