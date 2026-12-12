import { addStudyEvent } from './study-journal.mjs';
import { READERS } from './identity.mjs';
import { isValidDate } from './reading-stats.mjs';
import { readableParagraphs } from './reading-structure.mjs';
import { getDb } from './db.mjs';

// 书签是当前落点；已读是同一本不可变正文内实际读过的离散区间，不用书签推算。

export const READING_STATE_TABLES = Object.freeze({
  legacy_reader_progress: 'book_id reader page paragraph_offset updated_at last_opened_at finished_at',
  reader_bookmarks: 'book_id reader paragraph_idx paragraph_offset updated_at',
  reader_read_ranges: 'book_id reader paragraph_idx start_offset end_offset',
});
export const PERSONAL_FINISH_COLUMNS='book_id reader finished_at confirmed_at';
export const READING_STATE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS legacy_reader_progress (
    book_id INTEGER NOT NULL,
    reader TEXT NOT NULL,
    page INTEGER,
    paragraph_offset INTEGER,
    updated_at TEXT,
    last_opened_at TEXT,
    finished_at TEXT,
    PRIMARY KEY (book_id, reader)
  );
  CREATE TABLE IF NOT EXISTS reader_finished (
    book_id INTEGER NOT NULL,
    reader TEXT NOT NULL CHECK(reader IN ('user','aion','connor')),
    finished_at TEXT NOT NULL,
    confirmed_at TEXT NOT NULL,
    PRIMARY KEY (book_id,reader)
  );
  CREATE TABLE IF NOT EXISTS reader_bookmarks (
    book_id INTEGER NOT NULL,
    reader TEXT NOT NULL CHECK(reader IN ('user','aion','connor')),
    paragraph_idx INTEGER NOT NULL,
    paragraph_offset INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (book_id, reader)
  );
  CREATE TABLE IF NOT EXISTS reader_read_ranges (
    book_id INTEGER NOT NULL,
    reader TEXT NOT NULL CHECK(reader IN ('user','aion','connor')),
    paragraph_idx INTEGER NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    PRIMARY KEY (book_id, reader, paragraph_idx, start_offset)
  );
`;

const uint = n => Number.isSafeInteger(n) && n >= 0;
function bad(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function readerBook(reader, bookId) {
  // 调用者必须传入身份层已经绑定的人物，不能从请求体取人物。
  if (!READERS.includes(reader)) bad('Reader identity required', 403);
  if (!uint(bookId) || bookId === 0) bad('Invalid book identifier');
}

export function assertReadingOffsets(length, start, end = start) {
  if (!uint(length) || !uint(start) || !uint(end) || start > end || end > length)
    bad('Invalid original paragraph coordinates');
}

function paragraphLength(db, bookId, idx, ...offsets) {
  if (!uint(idx)) bad('Invalid paragraph index');
  const row = db.prepare('SELECT p.content FROM book_paragraphs p JOIN books b ON b.id=p.book_id WHERE p.book_id=? AND p.idx=?').get(bookId, idx);
  if (!row) bad('Original paragraph not found', 404);
  // JS UTF-16，和浏览器文本选择及现有 COREAD 批注坐标一致。
  if(offsets.some(i=>i>0&&i<row.content.length&&/[\uD800-\uDBFF]/.test(row.content[i-1])&&/[\uDC00-\uDFFF]/.test(row.content[i])))bad('Invalid UTF-16 boundary');
  return row.content.length;
}

export function getBookmark(reader, bookId) {
  readerBook(reader, bookId);
  const db = getDb(true);
  try {
    if (!db.prepare('SELECT 1 FROM books WHERE id=?').get(bookId)) bad('Book not found', 404);
    return db.prepare('SELECT paragraph_idx, paragraph_offset, updated_at FROM reader_bookmarks WHERE book_id=? AND reader=?')
      .get(bookId, reader) ?? null;
  } finally { db.close(); }
}

function putBookmark(db, reader, bookId, position) {
  if (!position || typeof position!=='object') bad('Invalid bookmark');
  const { paragraph_idx, paragraph_offset }=position;
  assertReadingOffsets(paragraphLength(db,bookId,paragraph_idx,paragraph_offset),paragraph_offset);
  db.prepare(`INSERT INTO reader_stops(book_id,reader,paragraph_idx,paragraph_offset)
    SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM reader_bookmarks WHERE book_id=? AND reader=? AND paragraph_idx=? AND paragraph_offset=?)`)
    .run(bookId,reader,paragraph_idx,paragraph_offset,bookId,reader,paragraph_idx,paragraph_offset);
  db.prepare(`
    INSERT INTO reader_bookmarks (book_id,reader,paragraph_idx,paragraph_offset) VALUES (?,?,?,?)
    ON CONFLICT(book_id,reader) DO UPDATE SET paragraph_idx=excluded.paragraph_idx,
      paragraph_offset=excluded.paragraph_offset,updated_at=datetime('now')
  `).run(bookId,reader,paragraph_idx,paragraph_offset);
}
export function updateBookmark(reader, bookId, position) {
  readerBook(reader,bookId);
  const db=getDb();
  try{db.transaction(()=>putBookmark(db,reader,bookId,position)).immediate();}finally{db.close();}
}
function mergeRanges(db,reader,bookId,ranges) {
  if(!Array.isArray(ranges) || ranges.length>500) bad('Invalid read ranges');
  if(ranges.length) db.prepare('INSERT OR IGNORE INTO recap_queue(book_id,reader) SELECT book_id,? FROM book_editions WHERE book_id=? AND external_ok=1').run(reader,bookId);
  const overlap=db.prepare(`SELECT min(start_offset) AS start,max(end_offset) AS end FROM reader_read_ranges
    WHERE book_id=? AND reader=? AND paragraph_idx=? AND start_offset<=? AND end_offset>=?`);
  const remove=db.prepare(`DELETE FROM reader_read_ranges WHERE book_id=? AND reader=? AND paragraph_idx=?
    AND start_offset<=? AND end_offset>=?`);
  const insert=db.prepare('INSERT INTO reader_read_ranges VALUES (?,?,?,?,?)');
  for(const range of ranges) {
    if(!range || typeof range!=='object') bad('Invalid read range');
    const {paragraph_idx,start_offset,end_offset}=range;
    const length=paragraphLength(db,bookId,paragraph_idx,start_offset,end_offset);
    assertReadingOffsets(length,start_offset,end_offset);
    if(length && start_offset===end_offset) bad('Read range is empty');
    const args=[bookId,reader,paragraph_idx,end_offset,start_offset];
    const prior=overlap.get(...args);
    remove.run(...args);
    insert.run(bookId,reader,paragraph_idx,Math.min(start_offset,prior.start??start_offset),Math.max(end_offset,prior.end??end_offset));
  }
}
export function recordReadRanges(reader,bookId,ranges,occurredAt) {
  readerBook(reader,bookId);
  if(!Array.isArray(ranges) || !ranges.length) bad('Invalid read ranges');
  const db=getDb();
  try{db.transaction(()=>{
    mergeRanges(db,reader,bookId,ranges);
    addStudyEvent(db,bookId,reader,'read',{occurredAt});
  }).immediate();}finally{db.close();}
}
export function recordReadingTurn(reader,bookId,booking,ranges,occurredAt) {
  readerBook(reader,bookId);
  const db=getDb();
  try{db.transaction(()=>{
    putBookmark(db,reader,bookId,booking);
    mergeRanges(db,reader,bookId,ranges);
    if(ranges.length) addStudyEvent(db,bookId,reader,'read',{occurredAt});
  }).immediate();}finally{db.close();}
}

export function hasReadPosition(reader, bookId, paragraphIdx, offset) {
  readerBook(reader, bookId);
  const db = getDb(true);
  try {
    const length = paragraphLength(db, bookId, paragraphIdx);
    assertReadingOffsets(length, offset);
    return !!db.prepare(`
      SELECT 1 FROM reader_read_ranges WHERE book_id=? AND reader=? AND paragraph_idx=?
        AND start_offset<=? AND (end_offset>? OR (end_offset=? AND end_offset=?))
    `).get(bookId, reader, paragraphIdx, offset, offset, length, offset);
  } finally { db.close(); }
}

export function personalFinishes(db,reader,bookId=null) {
  if(!READERS.includes(reader))return [];
  return db.prepare(`SELECT f.book_id AS id,b.title,f.finished_at FROM reader_finished f JOIN books b ON b.id=f.book_id
    WHERE f.reader=? AND (? IS NULL OR f.book_id=?)`).all(reader,bookId,bookId);
}

export function finishReading(reader,bookId,date) {
  readerBook(reader,bookId);
  const finishedAt=date ?? new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
  if(!isValidDate(finishedAt))bad('完成日期无效');
  const db=getDb();
  try{return db.transaction(()=>{
    const old=personalFinishes(db,reader,bookId)[0];
    if(old)return {ok:true,finished_at:old.finished_at};
    if(!db.prepare('SELECT id FROM books WHERE id=?').get(bookId))bad('找不到这本书',404);
    const paras=readableParagraphs(db.prepare('SELECT idx,content FROM book_paragraphs WHERE book_id=? ORDER BY idx').all(bookId))
      .filter(p=>p.content.trim());
    const rows=db.prepare('SELECT paragraph_idx,end_offset FROM reader_read_ranges WHERE book_id=? AND reader=? AND start_offset=0')
      .all(bookId,reader);
    const coverage=new Map(rows.map(row=>[row.paragraph_idx,row.end_offset]));
    if(!paras.length||paras.some(p=>(coverage.get(p.idx)??0)<p.content.length))
      bad('还有书页没确认读过，已读区间会保留',409);
    db.prepare('INSERT INTO reader_finished VALUES (?,?,?,?)').run(bookId,reader,finishedAt,new Date().toISOString());
    addStudyEvent(db,bookId,reader,'finished');
    return {ok:true,finished_at:finishedAt};
  }).immediate();}finally{db.close();}
}
