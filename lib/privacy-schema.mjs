import crypto from 'node:crypto';
import { READERS } from './identity.mjs';

export function migratePrivacy(db) {
  db.transaction(() => {
    for (const table of ['book_comments', 'reading_record_notes']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (!columns.includes('author_role')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN author_role TEXT NOT NULL DEFAULT 'human' CHECK(author_role IN ('human','ai'));
          ALTER TABLE ${table} ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','shared'));
          ALTER TABLE ${table} ADD COLUMN shared_at TEXT;
          ALTER TABLE ${table} ADD COLUMN updated_at TEXT;`);
        // Unknown historic names remain private; display labels never grant ownership.
        db.exec(`UPDATE ${table} SET author_role='ai', visibility='shared', shared_at=created_at
          WHERE lower(from_who) IN ('ai','assistant','claude');
          UPDATE ${table} SET updated_at=created_at;`);
      }
      if (!columns.includes('author_id')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN author_id TEXT CHECK(author_id IN ('user','aion','connor'));
          UPDATE ${table} SET author_id='user' WHERE author_role='human' AND lower(from_who) IN ('human','user');`);
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_comments_visibility ON book_comments(book_id, visibility, id);
      CREATE TABLE IF NOT EXISTS reading_activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        book_id INTEGER,
        comment_id INTEGER,
        author_role TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_activity_book ON reading_activity(book_id,id);`);
    db.prepare('INSERT OR IGNORE INTO config(key,value) VALUES (?,?)').run('human_display_name','知');
    db.prepare('INSERT OR IGNORE INTO config(key,value) VALUES (?,?)').run('ai_display_name','岚');
    db.prepare('INSERT OR IGNORE INTO config(key,value) VALUES (?,?)').run('activity_generation', crypto.randomUUID());
  })();
}

// Unassigned legacy connections have no audience identity. Never infer a principal from a display name.
export function installVisibleViews(db, identity, suffix='') {
  if(suffix && (!READERS.includes(identity.reader)||suffix!==identity.reader))throw new Error('Invalid readership view');
  const viewer = READERS.includes(identity.reader) ? "'"+identity.reader+"'" : 'NULL';
  const label = c => `CASE WHEN ${c}.author_id='connor' THEN 'Lumi'
    WHEN ${c}.author_id='user' THEN (SELECT value FROM main.config WHERE key='human_display_name')
    WHEN ${c}.author_id='aion' THEN (SELECT value FROM main.config WHERE key='ai_display_name')
    WHEN ${c}.author_role='ai' THEN '早期共读者' ELSE ${c}.from_who END AS display_name`;
  const shared = c => `${c}.visibility='shared' AND EXISTS (
    SELECT 1 FROM main.reader_shelf s WHERE s.book_id=${c}.book_id AND s.reader=${viewer} AND s.active=1)`;
  db.function('source_units', {deterministic:true}, text => text.length);
  const coverage = c => `EXISTS (SELECT 1 FROM main.book_paragraphs q WHERE q.book_id=${c}.book_id AND q.idx=${c}.paragraph_idx) AND NOT EXISTS (
    SELECT 1 FROM main.book_paragraphs p WHERE p.book_id=${c}.book_id
      AND p.idx BETWEEN ${c}.paragraph_idx AND COALESCE(${c}.sel_end_para_idx,${c}.paragraph_idx)
      AND NOT EXISTS (
        SELECT 1 FROM main.reader_read_ranges r WHERE r.reader=${viewer} AND r.book_id=p.book_id AND r.paragraph_idx=p.idx
          AND r.start_offset <= CASE WHEN p.idx=${c}.paragraph_idx THEN COALESCE(${c}.sel_start_idx,0) ELSE 0 END
          AND r.end_offset >= CASE
            WHEN ${c}.sel_end_idx IS NULL THEN min(1,source_units(p.content))
            WHEN p.idx=COALESCE(${c}.sel_end_para_idx,${c}.paragraph_idx) THEN ${c}.sel_end_idx
            ELSE source_units(p.content) END
      )
  )`;
  const normal = c => `(${c}.author_id=${viewer} OR ((${shared(c)}) AND (${coverage(c)})))`;
  const tree = (name, allowed) => `CREATE TEMP VIEW ${name} AS WITH RECURSIVE tree(id,book_id,root_id) AS (
    SELECT c.id,c.book_id,c.id FROM main.book_comments c WHERE c.reply_to IS NULL AND (${allowed('c')})
    UNION ALL SELECT c.id,c.book_id,t.root_id FROM main.book_comments c JOIN tree t ON t.id=c.reply_to AND t.book_id=c.book_id
      WHERE (${allowed('c')})
  ) SELECT c.*,${label('c')},t.root_id FROM main.book_comments c JOIN tree t ON t.id=c.id;`;
  db.exec(tree(suffix?'visible_comments_'+suffix:'visible_comments', normal));
  if(suffix){db.exec(tree('preview_comments_'+suffix,shared));return;}
  db.exec(tree('preview_comments', shared));
  // 日志笔记没有原文坐标，不通过共读页的解锁逻辑向别人暴露。
  db.exec(`CREATE TEMP VIEW visible_reading_notes AS SELECT n.*,${label('n')}
    FROM main.reading_record_notes n WHERE n.author_id=${viewer};`);
}
