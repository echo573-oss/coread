// 正文不可变。版本号随整库备份迁移，与浏览器页表、模型及宿主无关。
export const continuityTables = {
  book_editions:'book_id edition external_ok',
  reader_stops:'id book_id reader paragraph_idx paragraph_offset created_at',
  reader_threads:'id book_id reader content created_at',
  book_recaps:'id book_id span detail brief evidence model editor active created_at',
};
export const continuitySchema = `
  CREATE INDEX IF NOT EXISTS original_coordinates ON book_paragraphs(book_id,idx);
  CREATE TABLE IF NOT EXISTS book_editions (
    book_id INTEGER PRIMARY KEY, edition TEXT NOT NULL UNIQUE, external_ok INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO book_editions(book_id,edition) SELECT id,lower(hex(randomblob(16))) FROM books;
  CREATE TRIGGER IF NOT EXISTS new_book_edition AFTER INSERT ON books BEGIN
    INSERT INTO book_editions(book_id,edition) VALUES(new.id,lower(hex(randomblob(16))));
  END;
  CREATE TABLE IF NOT EXISTS reader_stops (
    id INTEGER PRIMARY KEY AUTOINCREMENT, book_id INTEGER NOT NULL, reader TEXT NOT NULL,
    paragraph_idx INTEGER NOT NULL, paragraph_offset INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS reader_threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT, book_id INTEGER NOT NULL, reader TEXT NOT NULL,
    content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS thread_owner ON reader_threads(book_id,reader,id);
  CREATE TABLE IF NOT EXISTS book_recaps (
    id INTEGER PRIMARY KEY AUTOINCREMENT, book_id INTEGER NOT NULL, span TEXT NOT NULL,
    detail TEXT NOT NULL, brief TEXT NOT NULL, evidence TEXT NOT NULL, model TEXT, editor TEXT,
    active INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE UNIQUE INDEX IF NOT EXISTS current_recap ON book_recaps(book_id,span) WHERE active=1;
  CREATE TABLE IF NOT EXISTS deep_cache (
    book_id INTEGER NOT NULL, reader TEXT NOT NULL, signature TEXT NOT NULL, content TEXT NOT NULL,
    PRIMARY KEY(book_id,reader)
  );
  CREATE TRIGGER IF NOT EXISTS drop_deep_cache AFTER DELETE ON books BEGIN
    DELETE FROM deep_cache WHERE book_id=old.id;
  END;
  CREATE TABLE IF NOT EXISTS recap_queue (
    book_id INTEGER NOT NULL, reader TEXT NOT NULL, request INTEGER NOT NULL DEFAULT 0,
    lease TEXT, span TEXT, retry_at INTEGER DEFAULT 0, PRIMARY KEY(book_id,reader,request)
  );
  CREATE TRIGGER IF NOT EXISTS forget_edition AFTER DELETE ON books BEGIN
    DELETE FROM book_editions WHERE book_id=old.id;
    DELETE FROM reader_stops WHERE book_id=old.id;
    DELETE FROM reader_threads WHERE book_id=old.id;
    DELETE FROM book_recaps WHERE book_id=old.id;
    DELETE FROM recap_queue WHERE book_id=old.id;
  END;
`;
