import { getDb } from './db.mjs';
import { addStudyEvent } from './study-journal.mjs';
import { actor, READERS } from './identity.mjs';

export const SHELF_COLUMNS = 'book_id reader active added_at';
export const SHELF_SCHEMA = `
  CREATE TABLE IF NOT EXISTS reader_shelf (
    book_id INTEGER NOT NULL,
    reader TEXT NOT NULL CHECK(reader IN ('user','aion','connor')),
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (book_id,reader)
  );
`;
const fail = (message, status=400) => { throw Object.assign(new Error(message), {status}); };
export const onShelf = (db, bookId, reader) => Boolean(db.prepare(
  'SELECT 1 FROM reader_shelf WHERE book_id=? AND reader=? AND active=1'
).get(bookId, reader ?? ''));
export function setShelf(db, bookId, reader, active) {
  if (!READERS.includes(reader)) fail('Reading identity required',403);
  db.prepare(`
    INSERT INTO reader_shelf (book_id,reader,active) VALUES (?,?,?)
    ON CONFLICT(book_id,reader) DO UPDATE SET active=excluded.active,
      added_at=CASE WHEN excluded.active=1 AND reader_shelf.active=0 THEN excluded.added_at ELSE reader_shelf.added_at END
  `).run(bookId,reader,Number(active));
}
export function migrateShelf(db) {
  db.transaction(()=>{
    db.exec(SHELF_SCHEMA);
    if (!db.prepare("SELECT 1 FROM config WHERE key='reader_shelf_v1'").get()) {
      // 旧小家书房把没有显式归属的书放在知的书架。只迁移收藏，不生成开始阅读或邀请。
      db.exec("INSERT OR IGNORE INTO reader_shelf (book_id,reader,active,added_at) SELECT id,'user',1,created_at FROM books");
      db.exec("INSERT INTO config (key,value) VALUES ('reader_shelf_v1','1')");
    }
  })();
}
export function shelves() {
  const viewer = actor().reader;
  if (!READERS.includes(viewer)) fail('Reading identity required',403);
  const db=getDb(true);
  try {
    const items=db.prepare(`
      SELECT s.reader, s.added_at, b.id, b.title, b.cover_image, b.total_paragraphs,
        CASE WHEN s.reader=? THEN p.paragraph_idx END AS paragraph_idx,
        CASE WHEN s.reader=? THEN p.paragraph_offset END AS paragraph_offset,p.updated_at AS last_read_at, f.finished_at, COALESCE(src.kind,'book') AS source_kind,src.source_url,src.author AS source_author,src.site AS source_site,
        src.added_by AS source_added_by,src.added_at AS source_added_at
      FROM reader_shelf s JOIN books b ON b.id=s.book_id
      LEFT JOIN reader_bookmarks p ON p.book_id=b.id AND p.reader=s.reader
      LEFT JOIN reader_finished f ON f.book_id=b.id AND f.reader=s.reader
      LEFT JOIN book_sources src ON src.book_id=b.id
      WHERE s.active=1 ORDER BY s.added_at DESC,b.id DESC
    `).all(viewer,viewer);
    const result=Object.fromEntries(READERS.map(reader=>[reader,[]]));
    const membership = new Map();
    for(const {id,reader} of items) {
      if(!membership.has(id)) membership.set(id,[]);
      membership.get(id).push(reader);
    }
    for(const {reader,...book} of items) result[reader].push({...book,members:membership.get(book.id)});
    return {viewer,shelves:result};
  } finally{db.close();}
}
export function shelfAction(bookId, {action, target, reason}={}) {
  const reader=actor().reader;
  if(!READERS.includes(reader)) fail('Reading identity required',403);
  if(!Number.isSafeInteger(bookId) || bookId<1 ||
     !['save','remove','invite'].includes(action) ||
     (action==='invite' ? !READERS.includes(target)||target===reader : target!==undefined)) fail('Invalid shelf action');
  if(reason!==undefined && (action!=='save' || typeof reason!=='string' || reason.length>300)) fail('收藏理由不能超过 300 字');
  const db=getDb();
  try{return db.transaction(()=>{
    if(!db.prepare('SELECT 1 FROM books WHERE id=?').get(bookId)) fail('Book not found',404);
    if(action==='invite' && !onShelf(db,bookId,reader)) fail('Save the book to your shelf before inviting',409);
    const shelfReader=action==='invite'?target:reader;
    if (action!=='remove' && !onShelf(db,bookId,shelfReader)) {
      addStudyEvent(db,bookId,reader,action==='invite'?'invited':'saved',{target:target??null,reason:reason?.trim()||null});
    }
    setShelf(db,bookId,shelfReader,action!=='remove');
    return {ok:true};
  }).immediate();}finally{db.close();}
}
