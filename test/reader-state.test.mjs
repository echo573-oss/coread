import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HUMAN } from '../lib/identity.mjs';
import { Readable } from 'node:stream';
import { handleRequest } from '../lib/routes.mjs';
import { initDb, getDb } from '../lib/db.mjs';
import { getBookmark, updateBookmark, recordReadRanges, recordReadingTurn, hasReadPosition } from '../lib/reader-state.mjs';
import { exportBackup, previewBackup, restoreBackup, validateBackup } from '../lib/backup.mjs';

const text = '# 标题✨📚';
const position = (idx, offset) => ({ paragraph_idx: idx, paragraph_offset: offset });
const range = (idx, start, end) => ({ paragraph_idx: idx, start_offset: start, end_offset: end });

function library(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-read-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initDb(path.join(root, 'library.db'));
  const db = getDb();
  try {
    db.prepare("INSERT INTO books(id,title,total_paragraphs) VALUES(1,'隔离试读',4)").run();
    const add = db.prepare('INSERT INTO book_paragraphs(book_id,idx,content) VALUES(1,?,?)');
    for (const [idx, value] of [text, '', '没有读到的中间段', '读过的后文'].entries()) add.run(idx, value);
    db.prepare('INSERT INTO book_progress(book_id,page,paragraph_offset) VALUES(1,2,1)').run();
  } finally { db.close(); }
}

test('legacy anchor is not assigned; three bookmarks are independent and do not grant coverage', t => {
  library(t);
  for (const reader of ['user', 'aion', 'connor']) {
    assert.equal(getBookmark(reader, 1), null);
    assert.equal(hasReadPosition(reader, 1, 2, 1), false);
  }
  updateBookmark('user', 1, position(0, text.length));
  updateBookmark('aion', 1, position(1, 0));
  updateBookmark('connor', 1, position(3, 1));
  assert.deepEqual(['user', 'aion', 'connor'].map(reader => getBookmark(reader, 1).paragraph_idx), [0, 1, 3]);
  assert.equal(getBookmark('user', 1).paragraph_offset, text.length);
  assert.equal(hasReadPosition('connor', 1, 3, 1), false);
  assert.throws(() => updateBookmark('connor', 1, position(0, text.length + 1)), /coordinates/);
  assert.throws(() => updateBookmark('ai', 1, position(1, 0)), { status: 403 });
});

test('real read ranges keep gaps, merge re-reading, and do not move the bookmark', t => {
  library(t);
  updateBookmark('aion', 1, position(3, 0));
  recordReadRanges('aion', 1, [range(0, 0, 2), range(0, 4, text.length), range(1, 0, 0), range(3, 0, 2)]);
  assert.equal(hasReadPosition('aion', 1, 0, 2), false);
  assert.equal(hasReadPosition('aion', 1, 0, 3), false);
  assert.equal(hasReadPosition('aion', 1, 0, text.length), true);
  assert.equal(hasReadPosition('aion', 1, 1, 0), true);
  assert.equal(hasReadPosition('aion', 1, 2, 0), false);
  assert.equal(hasReadPosition('connor', 1, 3, 1), false);
  recordReadRanges('aion', 1, [range(0, 2, 4)]);
  assert.equal(hasReadPosition('aion', 1, 0, 2), true);
  assert.equal(getBookmark('aion', 1).paragraph_idx, 3);
  updateBookmark('aion', 1, position(0, 0));
  assert.equal(hasReadPosition('aion', 1, 3, 1), true);
  assert.throws(() => recordReadRanges('aion', 1, [range(2, 0, 1), range(99, 0, 1)]), { status: 404 });
  assert.equal(hasReadPosition('aion', 1, 2, 0), false, 'invalid batch must roll back');
});

test('v7 backup round-trips exact personal state; v2 retains its unassigned anchor', t => {
  library(t);
  const v2 = exportBackup();
  v2.schemaVersion = 2;
  delete v2.data.reader_shelf;delete v2.data.book_sources;delete v2.data.study_journal;delete v2.data.discussion_invites;delete v2.data.reader_finished;
    for(const k of ['book_editions','reader_threads','reader_stops','book_recaps'])delete v2.data[k];
  for (const table of ['book_comments','reading_record_notes']) for (const row of v2.data[table]) delete row.author_id;
  delete v2.data.legacy_reader_progress;
  delete v2.data.reader_bookmarks;
  delete v2.data.reader_read_ranges;
  const db = getDb();
  try {
    db.prepare('INSERT INTO legacy_reader_progress (book_id,reader,page,finished_at) VALUES (1,?,?,?)')
      .run('old-label', 1, '2026-10-05 16:20:59');
  } finally { db.close(); }
  updateBookmark('connor', 1, position(0, 2));
  recordReadRanges('connor', 1, [range(3, 0, 3)]);
  const v3 = exportBackup();
  assert.equal(v3.schemaVersion,7);
  const invalid = structuredClone(v3);
  invalid.data.reader_read_ranges[0].end_offset = 100;
  assert.throws(() => validateBackup(invalid), { status: 400 });
  restoreBackup(previewBackup(v2).token, true);
  assert.equal(getBookmark('connor', 1), null);
  assert.equal(exportBackup().data.book_progress[0].page, 2);
  restoreBackup(previewBackup(v3).token, true);
  assert.equal(getBookmark('connor', 1).paragraph_offset, 2);
  assert.equal(exportBackup().data.legacy_reader_progress[0].reader, 'old-label');
  assert.equal(hasReadPosition('connor', 1, 3, 1), true);
});

test('shared notes and replies do not call an unscoped notification hook', async t => {
  library(t);
  const fired = [];
  async function write(body) {
    const req = Readable.from([JSON.stringify({ paragraph_idx: 0, content: '隔离回复', ...body })]);
    Object.assign(req, { method: 'POST', url: '/v1/books/1/comment', headers: {}, actor:HUMAN });
    let status, result;
    const res = { setHeader() {}, writeHead(code) { status = code; }, end(text) { result = JSON.parse(text); } };
    await handleRequest(req, res, { onComment: data => fired.push(data) });
    assert.equal(status, 200);
    return result;
  }
  const note = await write({ visibility: 'shared' });
  const reply = await write({ reply_to: note.id });
  assert.equal(reply.visibility, 'shared');
  assert.equal(fired.length, 0);
});

test('reading turn is atomic across bookmark and source ranges', t => {
  library(t);
  updateBookmark('user',1,position(0,0));
  assert.throws(()=>recordReadingTurn('user',1,position(3,1),[range(1,0,0),range(2,0,999)]),{status:400});
  assert.equal(getBookmark('user',1).paragraph_idx,0);
  assert.equal(hasReadPosition('user',1,1,0),false);
  recordReadingTurn('user',1,position(3,1),[range(0,0,text.length)]);
  assert.equal(getBookmark('user',1).paragraph_idx,3);
  assert.equal(hasReadPosition('user',1,0,text.length-1),true);
  assert.equal(hasReadPosition('user',1,2,0),false);
});
