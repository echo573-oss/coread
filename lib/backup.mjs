import { continuityTables } from './continuity-schema.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDb, getDbPath } from './db.mjs';
import { JOURNAL_COLUMNS } from './study-journal.mjs';
import { SOURCE_COLUMNS } from './article-clips.mjs';
import { INVITE_COLUMNS } from './discussion-invites.mjs';
import { articleUrl } from './public-fetch.mjs';
import { SHELF_COLUMNS } from './shelves.mjs';
import { READERS, actor } from './identity.mjs';
import { PERSONAL_FINISH_COLUMNS, READING_STATE_TABLES, assertReadingOffsets } from './reader-state.mjs';
import { isValidDate } from './reading-stats.mjs';

export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
export const SETTINGS = ['coread-human-name', 'coread-ai-name', 'coread-font-size', 'coread-brightness', 'coread-night-mode'];
const V1_TABLES = {
  books: 'id title total_paragraphs created_at cover_image',
  book_paragraphs: 'id book_id idx content',
  book_comments: 'id book_id paragraph_idx sel_start_idx sel_end_idx sel_end_para_idx selected_text from_who content created_at reply_to',
  book_progress: 'book_id page paragraph_offset updated_at last_opened_at finished_at',
  reading_daily: 'book_id book_title reading_date seconds updated_at',
  reading_record_notes: 'id book_id book_title reading_date from_who content created_at',
  reading_finished: 'book_id book_title finished_at created_at',
  reading_checkpoints: 'session_id book_id reading_date elapsed_ms',
};
const V2_TABLES={...V1_TABLES,
  book_comments:V1_TABLES.book_comments+' author_role visibility shared_at updated_at',
  reading_record_notes:V1_TABLES.reading_record_notes+' author_role visibility shared_at updated_at',
  reading_checkpoints:V1_TABLES.reading_checkpoints+' start_min',
  reading_log:'id reader session_id book_id book_title reading_date start_min paragraphs chars seconds created_at',
  reading_activity:'id kind book_id comment_id author_role created_at',
};
const V3_TABLES = { ...V2_TABLES, ...READING_STATE_TABLES };
const V4_TABLES = {...V3_TABLES,book_comments:V3_TABLES.book_comments+' author_id',
  reading_record_notes:V3_TABLES.reading_record_notes+' author_id',reader_shelf:SHELF_COLUMNS};
const V5_TABLES={...V4_TABLES,book_sources:SOURCE_COLUMNS,study_journal:JOURNAL_COLUMNS,discussion_invites:INVITE_COLUMNS};
const V6_TABLES={...V5_TABLES,reader_finished:PERSONAL_FINISH_COLUMNS};
const TABLES={...V6_TABLES,...continuityTables};
const NUMBERS = new Set('external_ok id version_of book_id comment_id total_paragraphs idx paragraph_idx sel_start_idx sel_end_idx sel_end_para_idx reply_to page paragraph_offset active start_offset end_offset seconds elapsed_ms start_min paragraphs chars'.split(' '));
const previews = new Map();
function invalid(message) { throw Object.assign(new Error(message), { status: 400 }); }
export function safeAssetName(name) {
  return typeof name === 'string' && name.length <= 180 && !/[\\/:%\x00-\x1f]/.test(name) &&
    name !== '.' && name !== '..' && !name.endsWith('.') && !name.endsWith(' ') &&
    /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(name);
}
function settingsOnly(settings = {}) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) invalid('Invalid settings');
  if (Object.keys(settings).some(key => !SETTINGS.includes(key))) invalid('Unsupported setting');
  for (const [key, value] of Object.entries(settings)) {
    if (typeof value !== 'string' || value.length > 100) invalid('Invalid setting value');
    if (key === 'coread-night-mode' && !['true', 'false'].includes(value)) invalid('Invalid night mode');
    if (key === 'coread-font-size' && (!/^\d+$/.test(value) || +value < 12 || +value > 22)) invalid('Invalid font size');
    if (key === 'coread-brightness' && (!/^\d+$/.test(value) || +value < 20 || +value > 100)) invalid('Invalid brightness');
  }
  return settings;
}
function snapshot(db, portable=false) {
  return Object.fromEntries(Object.entries(TABLES).map(([table, columns]) => {
    const filter = portable ? {
      reader_threads:"WHERE reader='user'",
      reader_stops:"WHERE reader='user'",
      book_recaps:'WHERE 0',
      book_comments:'WHERE id IN (SELECT id FROM visible_comments)',
      reading_record_notes:'WHERE id IN (SELECT id FROM visible_reading_notes)',
      discussion_invites:"WHERE (sender='user' OR recipient='user') AND comment_id IN (SELECT id FROM visible_comments)",
      reading_activity:"WHERE comment_id IS NULL OR comment_id IN (SELECT id FROM visible_comments WHERE visibility='shared')",
    }[table] || '' : '';
    return [table,db.prepare(`SELECT ${columns.split(' ').join(',')} FROM ${table} ${filter} ORDER BY rowid`).all()];
  }));
}
function requirePortableRestore(db,data) {
  const blocked=db.prepare(`SELECT 1 FROM book_comments WHERE id NOT IN (SELECT id FROM visible_comments)
    UNION ALL SELECT 1 FROM reading_record_notes WHERE id NOT IN (SELECT id FROM visible_reading_notes)
    UNION ALL SELECT 1 FROM reader_threads WHERE reader!='user'
    UNION ALL SELECT 1 FROM reader_stops WHERE reader!='user'
    UNION ALL SELECT 1 FROM book_recaps
    UNION ALL SELECT 1 FROM discussion_invites WHERE sender!='user' AND recipient!='user' LIMIT 1`).get();
  const personal=actor().reader;
  if(blocked || data.book_recaps.length || [...data.reader_threads,...data.reader_stops].some(r=>r.reader!==personal) || [...data.book_comments,...data.reading_record_notes].some(row=>row.visibility==='private' && row.author_id!==personal))
    invalid('This library contains protected notes; use an operator-side backup for whole-library restore');
}
function revision(db) {
  return crypto.createHash('sha256').update(JSON.stringify(snapshot(db)))
    .update(JSON.stringify(db.prepare('SELECT book_id, name, hex(data) AS bytes FROM backup_assets ORDER BY book_id, name').all())).digest('hex');
}
function counts(data, assets) {
  return { books: data.books.length, paragraphs: data.book_paragraphs.length, comments: data.book_comments.length,
    readingDays: new Set(data.reading_daily.map(row => row.reading_date)).size,
    readingSeconds: data.reading_daily.reduce((sum, row) => sum + row.seconds, 0), coversAndImages: assets.length };
}
export function exportBackup(settings = {}, {portable=false}={}) {
  settingsOnly(settings);
  const db = getDb(true);
  try {
    settings={'coread-human-name':db.prepare("SELECT value FROM config WHERE key='human_display_name'").get()?.value||'知',
      'coread-ai-name':db.prepare("SELECT value FROM config WHERE key='ai_display_name'").get()?.value||'岚',...settings};
    return db.transaction(() => {
      const data = snapshot(db,portable);
      const assets = [];
      let bytes = Buffer.byteLength(JSON.stringify(data));
      for (const book of data.books) {
        const stored = db.prepare('SELECT name, data FROM backup_assets WHERE book_id = ?').all(book.id);
        const names = new Set(stored.map(asset => asset.name));
        const directory = path.join(path.dirname(getDbPath()), 'book-images', String(book.id));
        // Once a library is restored, only transactionally installed assets belong to it.
        const restoredIds = JSON.parse(db.prepare('SELECT value FROM config WHERE key = ?').get('backup_asset_mode')?.value || '[]');
        if (!restoredIds.includes(book.id) && fs.existsSync(directory)) {
          if (fs.lstatSync(directory).isSymbolicLink()) invalid('Image directory cannot be a link');
          for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (!entry.isFile() || !safeAssetName(entry.name) || names.has(entry.name)) continue;
            const file = path.join(directory, entry.name);
            if (fs.statSync(file).size > 8 * 1024 * 1024) invalid('Image exceeds 8 MiB');
            stored.push({ name: entry.name, data: fs.readFileSync(file) });
          }
        }
        for (const asset of stored) {
          bytes += Math.ceil(asset.data.length * 4 / 3);
          if (bytes > MAX_BACKUP_BYTES) invalid('Backup exceeds 64 MiB');
          assets.push({ book_id: book.id, name: asset.name, base64: asset.data.toString('base64') });
        }
      }
      const backup = { schemaVersion: 7, createdAt: new Date().toISOString(), counts: counts(data, assets), data, assets, settings };
      validateBackup(backup);
      return backup;
    })();
  } finally { db.close(); }
}

// Explicit migration boundary: never guess how a future/unknown version should map.
export function migrateBackup(input) {
  if(input?.schemaVersion===7)return input;
  const tables = {1:V1_TABLES,2:V2_TABLES,3:V3_TABLES,4:V4_TABLES,5:V5_TABLES,6:V6_TABLES}[input?.schemaVersion];
  if(!tables || ![1,2,3,4,5,6].includes(input.schemaVersion))invalid('Unsupported schemaVersion; a version migration is required');
  if(!input.data || Object.keys(input.data).length!==Object.keys(tables).length || Object.keys(tables).some(k=>!Array.isArray(input.data[k])))invalid('Invalid legacy tables');
  const b=structuredClone(input);b.schemaVersion=7;
  b.data.book_editions=b.data.books.map(r=>({book_id:r.id,edition:crypto.randomBytes(16).toString('hex'),external_ok:0}));
  b.data.reader_threads=[];b.data.reader_stops=[];b.data.book_recaps=[];
  if(input.schemaVersion===6)return b;
  b.data.reader_finished=[];
  if(input.schemaVersion===5)return b;
  b.data.book_sources=[];b.data.study_journal=[];b.data.discussion_invites=[];
  if(input.schemaVersion===4)return b;
  if(input.schemaVersion<3) for (const table of Object.keys(READING_STATE_TABLES)) b.data[table]=[];
  for(const table of ['book_comments','reading_record_notes'])b.data[table]=b.data[table].map(row=>{
    const ai=['ai','assistant','claude'].includes(String(row.from_who).toLowerCase());
    const legacy=input.schemaVersion===1?{author_role:ai?'ai':'human',visibility:ai?'shared':'private',
      shared_at:ai?row.created_at:null,updated_at:row.created_at}:{};
    const note={...row,...legacy};
    return {...note,author_id:note.author_role==='human' && ['human','user'].includes(String(note.from_who).toLowerCase())?'user':null};
  });
  if(input.schemaVersion===1) {
    b.data.reading_checkpoints=b.data.reading_checkpoints.map(row=>({...row,start_min:null}));
    b.data.reading_log=[];b.data.reading_activity=[];
  }
  b.data.reader_shelf=b.data.books.map(book=>({book_id:book.id,reader:'user',active:1,added_at:book.created_at}));
  return b;
}

export function validateBackup(input) {
  const b = migrateBackup(input);
  if (Buffer.byteLength(JSON.stringify(b)) > MAX_BACKUP_BYTES) invalid('Backup exceeds 64 MiB');
  if (Object.keys(b).some(k => !['schemaVersion', 'createdAt', 'counts', 'data', 'assets', 'settings'].includes(k))) invalid('Unexpected backup field');
  if (typeof b.createdAt !== 'string' || !Number.isFinite(Date.parse(b.createdAt))) invalid('Invalid creation date');
  settingsOnly(b.settings);
  if (!b.data || Object.keys(b.data).length !== Object.keys(TABLES).length) invalid('Invalid data tables');
  let rows = 0;
  for (const [table, columns] of Object.entries(TABLES)) {
    const allowed = columns.split(' ');
    if (!Array.isArray(b.data[table])) invalid(`Missing table: ${table}`);
    for (const row of b.data[table]) {
      if (++rows > 250000) invalid('Too many rows');
      if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== allowed.length || allowed.some(k => !(k in row))) invalid(`Invalid row: ${table}`);
      for (const [key, value] of Object.entries(row)) {
        if (!allowed.includes(key)) invalid('Unexpected column');
        if (value === null) continue;
        if (NUMBERS.has(key)) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER || (key !== 'seconds' && !Number.isInteger(value))) invalid(`Invalid number: ${key}`);
        } else if (typeof value !== 'string' || value.length > (table==='book_sources' && key==='snapshot' ? 2_700_000 : 2*1024*1024)) invalid(`Invalid text: ${key}`);
        if (table !== 'legacy_reader_progress' && ['reading_date', 'finished_at'].includes(key) && !isValidDate(value)) invalid('Invalid calendar date');
      }
      if('author_id' in row && row.author_id!==null && (!READERS.includes(row.author_id) || (row.author_id==='user')!==(row.author_role==='human'))) invalid('Invalid note author');
      if('visibility' in row && (!['private','shared'].includes(row.visibility)||!['human','ai'].includes(row.author_role)))invalid('Invalid privacy metadata');
    }
  }
  const books = new Set(b.data.books.map(row => row.id));
  if (books.size !== b.data.books.length || b.data.books.some(row => !Number.isSafeInteger(row.id) || row.id < 1 || typeof row.title !== 'string')) invalid('Invalid book identifiers');
  const paragraphs = new Map();
  for (const row of b.data.book_paragraphs) {
    if (!books.has(row.book_id) || row.idx === null || typeof row.content !== 'string') invalid('Invalid paragraph');
    const key = `${row.book_id}:${row.idx}`;
    if (paragraphs.has(key)) invalid('Duplicate paragraph index');
    paragraphs.set(key, row.content.length);
  }
  for (const row of [...b.data.book_comments, ...b.data.book_progress, ...b.data.legacy_reader_progress]) if (!books.has(row.book_id)) invalid('Orphan book data');
  if(b.data.book_editions.length!==books.size)invalid('Missing edition');
  for(const r of b.data.book_editions)if(!books.has(r.book_id)||!/^[a-f0-9]{32}$/.test(r.edition)||![0,1].includes(r.external_ok))invalid('Invalid edition');
  for(const r of b.data.reader_threads)if(!books.has(r.book_id)||!READERS.includes(r.reader)||typeof r.content!=='string'||r.content.length>6000)invalid('Invalid thread');
  for(const r of b.data.book_recaps){
    let span;
    try{span=JSON.parse(r.span);}catch{invalid('Invalid span');}
    if(!books.has(r.book_id)||!Array.isArray(span)||!span.length||![0,1].includes(r.active)||
       (r.editor!==null&&!READERS.includes(r.editor)))invalid('Invalid recap');
    for(const item of span){
      if(!Array.isArray(item)||item.length!==3||!Number.isSafeInteger(item[0])||item[1]>=item[2])invalid('Invalid range');
      assertReadingOffsets(paragraphs.get(r.book_id+':'+item[0]),item[1],item[2]);
    }
  }
  for (const row of [...b.data.reader_bookmarks,...b.data.reader_stops]) {
    if (!READERS.includes(row.reader)) invalid('Invalid reader');
    assertReadingOffsets(paragraphs.get(`${row.book_id}:${row.paragraph_idx}`), row.paragraph_offset);
  }
  for(const row of b.data.reader_shelf) {
    if(!books.has(row.book_id) || !READERS.includes(row.reader) || ![0,1].includes(row.active)) invalid('Invalid shelf entry');
  }
  for(const row of b.data.book_sources) {
    if(!books.has(row.book_id) || !READERS.includes(row.added_by) || !['article','text'].includes(row.kind) ||
      !['html-base64','text'].includes(row.snapshot_format) || !row.snapshot || !Number.isFinite(Date.parse(row.added_at)))
      invalid('Invalid archived source');
    if(row.snapshot_format==='html-base64' && (!/^[A-Za-z0-9+/]*={0,2}$/.test(row.snapshot)||row.snapshot.length%4))
      invalid('Invalid saved HTML snapshot');
    for(const url of [row.source_url,row.final_url])if(url) {
      try{articleUrl(url);}catch{invalid('Invalid saved source URL');}
    }
  }
  for(const row of b.data.study_journal) {
    if(!books.has(row.book_id)||!READERS.includes(row.reader)||!['read','saved','invited','finished'].includes(row.kind)
       ||(row.target!==null&&!READERS.includes(row.target))||!Number.isFinite(Date.parse(row.occurred_at)))invalid('Invalid journal event');
  }
  const commentBooks=new Map(b.data.book_comments.map(row=>[row.id,row.book_id]));
  for(const row of b.data.discussion_invites) {
    if(commentBooks.get(row.comment_id)!==row.book_id||!READERS.includes(row.sender)||!READERS.includes(row.recipient)||
      row.sender===row.recipient||!['pending','done'].includes(row.status))invalid('Invalid discussion invitation');
  }
  for(const row of b.data.reader_finished){
    if(!books.has(row.book_id)||!READERS.includes(row.reader)||!isValidDate(row.finished_at)||
       !Number.isFinite(Date.parse(row.confirmed_at)))invalid('Invalid completion record');
  }
  const ends = new Map();
  const ranges = [...b.data.reader_read_ranges].sort((a,b) => a.start_offset - b.start_offset);
  for (const row of ranges) {
    if (!READERS.includes(row.reader)) invalid('Invalid reader');
    const length = paragraphs.get(`${row.book_id}:${row.paragraph_idx}`);
    assertReadingOffsets(length, row.start_offset, row.end_offset);
    const key = `${row.book_id}:${row.reader}:${row.paragraph_idx}`;
    if ((length && row.start_offset === row.end_offset) || (ends.get(key) ?? -1) >= row.start_offset)
      invalid('Invalid or overlapping read ranges');
    ends.set(key, row.end_offset);
  }
  if (!Array.isArray(b.assets) || b.assets.length > 10000) invalid('Invalid assets');
  const assets = new Set();
  for (const asset of b.assets) {
    if (!asset || Object.keys(asset).sort().join(',') !== 'base64,book_id,name' || !books.has(asset.book_id) || !safeAssetName(asset.name)) invalid('Unsafe asset path');
    if (typeof asset.base64 !== 'string' || asset.base64.length > 12 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(asset.base64)) invalid('Invalid image encoding');
    const bytes = Buffer.from(asset.base64, 'base64');
    if (bytes.length > 8 * 1024 * 1024) invalid('Image exceeds 8 MiB');
    if (/\.svg$/i.test(asset.name) && /<\s*(script|foreignObject)|\bon\w+\s*=|(?:href|src)\s*=\s*['"]\s*(?:https?:|\/\/|data:|javascript:)|<!ENTITY/i.test(bytes.toString('utf8'))) invalid('Active SVG content is not allowed');
    const key = `${asset.book_id}:${asset.name}`;
    if (assets.has(key)) invalid('Duplicate image');
    assets.add(key);
  }
  for (const book of b.data.books) if (book.cover_image && (!safeAssetName(book.cover_image) || !assets.has(`${book.id}:${book.cover_image}`))) invalid('Missing or invalid cover');
  // Check constraints in memory before preview; the live DB is never a validation scratchpad.
  const db = getDb(true);
  try {
    for (const [table, list] of Object.entries(b.data)) {
      const schema = db.prepare(`PRAGMA table_info(${table})`).all();
      const primary = schema.filter(c => c.pk).map(c => c.name);
      const required = schema.filter(c => c.notnull).map(c => c.name);
      const seen = new Set();
      for (const row of list) {
        const key = JSON.stringify(primary.map(k => row[k]));
        if (primary.some(k => row[k] == null) || seen.has(key)) invalid('Missing or duplicate row key');
        if (required.some(k => row[k] == null)) invalid('Missing required value');
        seen.add(key);
      }
    }
  } finally { db.close(); }
  return { ...counts(b.data, b.assets), createdAt: b.createdAt, schemaVersion: b.schemaVersion };
}

export function previewBackup(backup,{portable=false}={}) {
  backup=migrateBackup(backup);
  const summary = validateBackup(backup);
  const now = Date.now();
  for (const [key, value] of previews) if (value.expires < now) previews.delete(key);
  if (previews.size >= 2) invalid('Close an existing preview or wait five minutes');
  const token = crypto.randomUUID();
  // Store exactly the validated bytes, detached from callers. Confirmation carries no new data.
  const db = getDb(true);
  try { if(portable)requirePortableRestore(db,backup.data); previews.set(token, { backup: JSON.stringify(backup), portable, revision: revision(db), expires: now + 5 * 60000 }); }
  finally { db.close(); }
  return { token, ...summary };
}
export function restoreBackup(token, confirmed, failpoint) {
  const preview = previews.get(token);
  if (confirmed !== true || !preview || preview.expires < Date.now()) invalid('A valid preview and explicit confirmation are required');
  const backup = JSON.parse(preview.backup);
  const db = getDb();
  try {
    db.transaction(() => {
      if(preview.portable)requirePortableRestore(db,backup.data);
      if (revision(db) !== preview.revision) invalid('Reading data changed after preview; close other readers and preview again');
      for (const table of Object.keys(TABLES)) db.prepare(`DELETE FROM ${table}`).run();
      for (const [table, columns] of Object.entries(TABLES)) {
        if(table==='book_editions')db.prepare('DELETE FROM book_editions').run();
        const keys = columns.split(' ');
        const insert = db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`);
        for (const row of backup.data[table]) insert.run(...keys.map(key => row[key]));
      }
      if(preview.portable)db.prepare('UPDATE book_editions SET external_ok=0,edition=lower(hex(randomblob(16)))').run();
      db.prepare('DELETE FROM recap_queue').run();
      db.prepare('DELETE FROM backup_assets').run();
      const insertAsset = db.prepare('INSERT INTO backup_assets (book_id, name, data) VALUES (?, ?, ?)');
      for (const asset of backup.assets) insertAsset.run(asset.book_id, asset.name, Buffer.from(asset.base64, 'base64'));
      // Keep unrelated runtime configuration private; discard only derived browser page tables.
      db.prepare("DELETE FROM config WHERE key LIKE 'browser_pagination_v1:%'").run();
      const set = db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)');
      set.run('backup_asset_mode', JSON.stringify(backup.data.books.map(book => book.id)));
      set.run('portable_settings', JSON.stringify(backup.settings));
      set.run('library_generation', crypto.randomUUID());
      set.run('activity_generation',crypto.randomUUID());
      set.run('human_display_name',backup.settings['coread-human-name']||'知');
      set.run('ai_display_name',backup.settings['coread-ai-name']||'岚');
      if (failpoint) failpoint();
    }).immediate();
    previews.delete(token);
    return { ok: true, settings: backup.settings, generation: db.prepare('SELECT value FROM config WHERE key = ?').get('library_generation').value };
  } finally { db.close(); }
}
