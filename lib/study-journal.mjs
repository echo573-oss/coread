import { getDb } from './db.mjs';
import { actor, READERS } from './identity.mjs';

export const JOURNAL_COLUMNS='id book_id reader kind target reason occurred_at';
export const JOURNAL_SCHEMA=`
  CREATE TABLE IF NOT EXISTS study_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL,
    reader TEXT NOT NULL CHECK(reader IN ('user','aion','connor')),
    kind TEXT NOT NULL CHECK(kind IN ('read','saved','invited','finished')),
    target TEXT,
    reason TEXT,
    occurred_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_study_journal_reader_time ON study_journal(reader,occurred_at);
  CREATE INDEX IF NOT EXISTS idx_study_journal_book ON study_journal(book_id);
`;

export function addStudyEvent(db,bookId,reader,kind,{target=null,reason=null,occurredAt}={}) {
  if(!READERS.includes(reader)) return;
  const now=Date.now();
  const supplied=typeof occurredAt==='string'?Date.parse(occurredAt):NaN;
  const date=Number.isFinite(supplied)&&supplied>=Date.UTC(2020,0,1)&&supplied<=now+60_000?supplied:now;
  const at=new Date(date).toISOString();
  if(kind==='read') {
    // 补交沿用当时的时间；同一本书接着读不铺满一串逐页事件。
    const prior=db.prepare(`SELECT id FROM study_journal WHERE kind='read' AND book_id=? AND reader=?
      AND occurred_at BETWEEN ? AND ? ORDER BY occurred_at DESC LIMIT 1`)
      .get(bookId,reader,new Date(date-12*60000).toISOString(),new Date(date+12*60000).toISOString());
    if(prior) {
      db.prepare('UPDATE study_journal SET occurred_at=max(occurred_at,?) WHERE id=?').run(at,prior.id);
      return;
    }
  }
  if(kind==='finished' && db.prepare("SELECT 1 FROM study_journal WHERE book_id=? AND reader=? AND kind='finished'").get(bookId,reader)) return;
  db.prepare('INSERT INTO study_journal(book_id,reader,kind,target,reason,occurred_at) VALUES(?,?,?,?,?,?)')
    .run(bookId,reader,kind,target,reason,at);
}

export function readingJournal({reader,limit=40}={}) {
  if(!READERS.includes(actor().reader)) throw Object.assign(new Error('没有独立阅读身份'),{status:403});
  if((reader!==undefined&&!READERS.includes(reader))||!Number.isSafeInteger(limit)||limit<1||limit>60)
    throw Object.assign(new Error('阅读手记筛选无效'),{status:400});
  const db=getDb(true);
  try {
    const rows=db.prepare(`SELECT * FROM (SELECT j.id AS id,j.reader AS reader,j.kind AS kind,j.target AS target,j.reason AS reason,j.occurred_at AS occurred_at,b.id AS book_id,b.title,NULL AS comment_id,NULL AS root_id
      FROM study_journal j JOIN books b ON b.id=j.book_id WHERE (? IS NULL OR j.reader=?)
      UNION ALL
      SELECT e.id,c.author_id,CASE WHEN c.reply_to IS NULL THEN 'annotation' ELSE 'discussion' END,NULL,NULL,e.created_at,b.id,b.title,c.id,c.root_id
      FROM (SELECT comment_id,max(id) id,max(created_at) created_at FROM reading_activity
        WHERE kind IN ('annotation','reply','shared') GROUP BY comment_id) e
      JOIN visible_comments c ON c.id=e.comment_id AND c.visibility='shared' AND trim(c.content)<>''
      JOIN books b ON b.id=c.book_id
      WHERE c.author_id IS NOT NULL AND (? IS NULL OR c.author_id=?)
      ) ORDER BY occurred_at DESC,id DESC LIMIT ?`).all(reader??null,reader??null,reader??null,reader??null,limit);
    return {entries:rows};
  }finally{db.close();}
}
