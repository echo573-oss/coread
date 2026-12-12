import { continuity, recapWorker } from './reading-continuity.mjs';
import { shelves, shelfAction, setShelf } from './shelves.mjs';
import { prepareClip, saveClip } from './article-clips.mjs';
import { inviteDiscussion, discussionInvites, dismissInvite } from './discussion-invites.mjs';
import { addStudyEvent, readingJournal } from './study-journal.mjs';
import { actor } from './identity.mjs';
import { getBookmark, updateBookmark, recordReadRanges, finishReading, personalFinishes } from './reader-state.mjs';
import { readRoomLock } from './room.mjs';
import { createComment, deleteComment, names, activity, shareThread, pendingNotes, revealNote, shelfNotes, writeHighlightNote } from './comments.mjs';
import { recentActivity } from './recent-activity.mjs';
import { getDb, getImageDir } from './db.mjs';
import { aiReadingSeconds } from './reading-stats.mjs';
import { parseEpub, extractImages, extractCover, smartSplit } from './epub.mjs';
import {
  displayPageForParagraph,
  getPageFragments,
  positionForDisplayPage,
  resolvePagination,
} from './pagination.mjs';
import { isValidDate, calculateStreaks, mergeReadingBooks } from './reading-stats.mjs';
import fs from 'fs';
import path from 'path';

// 只在明确确认后统计本次阅读。翻看页表、搜索和取原文都不算阅读时间。
function logAiReading(bookId, ranges) {
  const db = getDb();
  try {
    const {title}=db.prepare('SELECT title FROM books WHERE id=?').get(bookId);
    const paragraphs=ranges.length,chars=ranges.reduce((n,r)=>n+r.end_offset-r.start_offset,0);
    const reader=actor().reader||'ai';
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const last = db.prepare(`SELECT session_id, (julianday('now') - julianday(created_at)) * 86400 AS gap FROM reading_log
      WHERE reader = ? AND book_id = ? AND reading_date = ?
      AND created_at >= datetime('now', '-10 minutes') ORDER BY id DESC LIMIT 1`).get(reader,bookId,date);
    db.prepare(`INSERT INTO reading_log (reader, session_id, book_id, book_title, reading_date, start_min, paragraphs, chars, seconds)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(reader,last?.session_id || `${reader}-${now.getTime()}`, bookId, title, date,
      now.getHours() * 60 + now.getMinutes(), paragraphs, chars, aiReadingSeconds(chars, last ? last.gap : null));
  } catch (e) { console.error('logAiReading failed:', e.message); }
  finally { db.close(); }
}

const CHAPTER_RE = /^第[\d一二三四五六七八九十百千万]+[章节回]|^#|^Chapter\s+\d/i;

const roomLocked=()=>readRoomLock().locked;
const DOOR_CLOSED = { error: 'door_locked', message: '🔒 The reading room is locked by its owner. Ask the owner to unlock it; do not try to bypass the lock.' };

const natural={type:'number',minimum:0}, positive={type:'number'}, string={type:'string'}, flag={type:'boolean'};
const book={book_id:positive,edition:string};
const tool=(name,description,properties,required=['book_id'])=>({name,description,inputSchema:{type:'object',properties,required}});
export const readingTools=[
  tool('open_book','从本人书签、短前情和私人脉络接续。不改已读。',book),
  tool('continue_reading','从书签或指定段落 UTF-16 偏移取原文，chars 1–8000。只获取，不登记。',{...book,paragraph_idx:natural,paragraph_offset:natural,chars:positive}),
  tool('confirm_reading','仅确认实际读过的片段，默认书签移到末段末尾；move=false 只登记。',{...book,move:flag,ranges:{type:'array',minItems:1,maxItems:500,items:{type:'object',properties:{paragraph_idx:natural,start_offset:natural,end_offset:natural},required:['paragraph_idx','start_offset','end_offset'],additionalProperties:false}}},['book_id','edition','ranges']),
  tool('review_book','回顾本人已读篇章，deep=true 主动申请或读取深度回顾，request=true 补缺。',{...book,offset:natural,request:flag,deep:flag}),
  tool('deep_worker','仅供宿主领取本人的深度整理任务',{mode:string,chars:positive,lease:string,edition:string,failed:flag,content:string},[]),
  tool('recap','history 查看原文和修订；correct 提交事实修正，需 detail、brief、evidence 连续短引；regenerate 申请重新生成。',{...book,recap_id:positive,action:{type:'string',enum:['history','correct','regenerate']},detail:string,brief:string,evidence:string},['book_id','edition','recap_id','action']),
  tool('thread','私人脉络。save/restore/share 需当前 base；share 只将选定短摘送到指定段落。delete 仅删旧版。',{...book,action:{type:'string',enum:['get','save','history','restore','delete','share']},content:string,version:positive,before:positive,base:natural,paragraph_idx:natural,reply_to:positive},['book_id','edition','action']),
  tool('search_study','按关键词回查本人书房，或以 source 重查原件。',{book_id:positive,query:string,source:string,personal:flag,mine:flag,offset:natural,limit:positive},[]),
];
export const tools = [
  ...readingTools,
  {name:'get_shelf_notes',description:'Read substantive top-level notes by a chosen author, using only your own visibility. Default 5.',inputSchema:{type:'object',properties:{author:{type:'string',enum:['user','aion','connor']},limit:{type:'number'},offset:{type:'number',minimum:0}},required:['author']}},
  {name:'add_highlight',description:'Save a selection without writing a note. This never invites or notifies anyone.',inputSchema:{type:'object',properties:{
    book_id:{type:'number'},paragraph_idx:{type:'number',minimum:0},selected_text:{type:'string'},
    sel_start_idx:{type:'number',minimum:0},sel_end_idx:{type:'number',minimum:0},sel_end_para_idx:{type:'number',minimum:0},
    visibility:{type:'string',enum:['shared','private']}
  },required:['book_id','paragraph_idx']}},
  {name:'write_highlight_note',description:'Add substantive text to your own existing plain highlight, keeping its exact original coordinates.',inputSchema:{type:'object',properties:{comment_id:{type:'number'},content:{type:'string'}},required:['comment_id','content']}},
  {name:'finish_reading',description:'Confirm a book you finished. All original reading ranges must have been recorded; the end page alone is not enough.',inputSchema:{type:'object',properties:{book_id:{type:'number'}},required:['book_id']}},
  {name:'record_read_ranges',description:'Confirm only the original fragments you actually read. Does not move the bookmark.',inputSchema:{type:'object',properties:{
    book_id:{type:'number'},ranges:{type:'array',items:{type:'object',properties:{paragraph_idx:{type:'number',minimum:0},start_offset:{type:'number',minimum:0},end_offset:{type:'number',minimum:0}},required:['paragraph_idx','start_offset','end_offset'],additionalProperties:false},minItems:1,maxItems:500}
  },required:['book_id','ranges']}},
  {name:'prepare_clip',description:'Preview an article from a public URL or a pasted original text. Does not save until save_clip. Use kind=text if the page cannot be fetched completely.',inputSchema:{type:'object',properties:{kind:{type:'string',enum:['article','text']},source_url:{type:'string',maxLength:3000},title:{type:'string',maxLength:200},author:{type:'string',maxLength:120},reason:{type:'string',maxLength:300},content:{type:'string',maxLength:800000}},required:['kind']}},
  {name:'save_clip',description:'Save your confirmed clip preview as an immutable new book. Returns book_id.',inputSchema:{type:'object',properties:{token:{type:'string',maxLength:64}},required:['token']}},
  {name:'discussion_invites',description:'List invitations to you without spoilers. You may read the visible thread or decide whether to peek explicitly.',inputSchema:{type:'object',properties:{}}},
  {name:'invite_discussion',description:'Ask an existing co-reader to look at your shared note. They decide whether to read early.',inputSchema:{type:'object',properties:{book_id:{type:'number'},comment_id:{type:'number'},target:{type:'string',enum:['user','aion','connor']}},required:['book_id','comment_id','target']}},
  {name:'dismiss_invite',description:'Archive an invitation after you have handled it or decide not to participate.',inputSchema:{type:'object',properties:{invite_id:{type:'number'}},required:['invite_id']}},
  {name:'reading_journal',description:'Read real recent reading and shelf activity. Protected notes are not included.',inputSchema:{type:'object',properties:{reader:{type:'string',enum:['user','aion','connor']},limit:{type:'number'}}}},
  {name:'get_thread',description:'Read a thread currently visible to you, identified by any visible comment in it.',inputSchema:{type:'object',properties:{book_id:{type:'number'},comment_id:{type:'number'}},required:['book_id','comment_id']}},
  {name:'get_shelves',description:'Browse all three shelves; only your own reading position is included.',inputSchema:{type:'object',properties:{}}},
  {name:'pending_notes',description:'Count locked co-reading threads and return only reveal IDs, not quotes or notes.',inputSchema:{type:'object',properties:{book_id:{type:'number'}},required:['book_id']}},
  {name:'peek_note',description:'Explicitly reveal a shared thread for your own use without saving reading progress.',inputSchema:{type:'object',properties:{book_id:{type:'number'},comment_id:{type:'number'}},required:['book_id','comment_id']}},
  {name:'set_note_visibility',description:'Change visibility of a note you authored.',inputSchema:{type:'object',properties:{comment_id:{type:'number'},visibility:{type:'string',enum:['private','shared']}},required:['comment_id','visibility']}},
  {name:'shelf_action',description:'Save or remove a book on your own shelf, or invite someone to a book on your shelf.',inputSchema:{type:'object',properties:{book_id:{type:'number'},action:{type:'string',enum:['save','remove','invite']},reason:{type:'string'},target:{type:'string',enum:['user','aion','connor']}},required:['book_id','action']}},
  {
    name: 'list_books',
    description: 'List all books in the co-reading library',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'read_book',
    description: '旧版显示页兼容入口，不记阅读时长。按原文续读请用 continue_reading。',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
        page: { type: 'number', description: 'Display page number from the reader browser (default 1)' },
        per_page: { type: 'number', description: 'Deprecated/ignored: the browser page table is used when available' },
      },
      required: ['book_id'],
    },
  },
  {
    name: 'add_comment',
    description: 'Add a comment/annotation to a paragraph in a book',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
        paragraph_idx: { type: 'number', description: 'Paragraph index to comment on' },
        content: { type: 'string', description: 'Comment text' },
        from_who: { type: 'string', description: 'Legacy compatibility only; server always records the AI identity' },
        selected_text: { type: 'string', description: 'Optional: text to highlight, copied verbatim from the paragraph (keep the original quote marks and punctuation)' },
        visibility: {type:'string',enum:['shared','private']},
        revealed: {type:'boolean',description:'Explicitly participate in a shared thread you just revealed, without marking it read'},
        reply_to: { type: 'number', description: 'Optional: comment ID to reply to' },
      },
      required: ['book_id', 'paragraph_idx', 'content'],
    },
  },
  {
    name: 'list_comments',
    description: 'List all comments for a book',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
        limit:{type:'number',description:'Maximum 100 comments'},after_id:{type:'number',description:'Continue after this comment ID'},
      },
      required: ['book_id'],
    },
  },
  {
    name: 'get_toc',
    description: 'Get the table of contents for a book',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
      },
      required: ['book_id'],
    },
  },
  {
    name: 'import_book',
    description: 'Import a book from text content or epub (base64)',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Book title' },
        content: { type: 'string', description: 'Plain text content (for text import)' },
        format: { type: 'string', description: '"epub" for epub import' },
        data: { type: 'string', description: 'Base64-encoded epub file data' },
      },
      required: ['title'],
    },
  },
  {
    name: 'delete_comment',
    description: 'Delete a comment by ID',
    inputSchema: {
      type: 'object',
      properties: { comment_id: { type: 'number', description: 'Comment ID to delete' } },
      required: ['comment_id'],
    },
  },
  {
    name: 'get_bookmark',
    description: 'Get your own original paragraph bookmark. Requires an assigned reading identity.',
    inputSchema: { type:'object', properties:{ book_id:{type:'number'} }, required:['book_id'] },
  },
  {
    name: 'record_read_range',
    description: 'Record an original paragraph range you actually read. Does not move the bookmark. Offsets use UTF-16.',
    inputSchema: { type:'object', properties:{
      book_id:{type:'number'}, paragraph_idx:{type:'number',minimum:0},
      start_offset:{type:'number',minimum:0}, end_offset:{type:'number',minimum:0},
    }, required:['book_id','paragraph_idx','start_offset','end_offset'] },
  },
  {
    name: 'update_progress',
    description: 'Set your bookmark with original paragraph index and UTF-16 offset. Legacy unassigned connections use page instead. Does not mark skipped content as read.',
    inputSchema: { type:'object', properties:{
      book_id:{type:'number'}, page:{type:'number',description:'Display page, only for legacy connections'},
      paragraph_idx:{type:'number',minimum:0}, paragraph_offset:{type:'number',minimum:0},
    }, required:['book_id'] },
  },
  {
    name: 'get_reading_stats',
    description: 'Read your own reading time, streaks, completed books, and visible notes',
    inputSchema: {
      type: 'object',
      properties: {
        today: { type: 'string', description: 'Reader local date in YYYY-MM-DD format; used to calculate the current streak' },
        book_id: { type: 'number', description: 'Optional book ID to limit book totals and notes' },
      },
      required: ['today'],
    },
  },
  {
    name: 'add_reading_note',
    description: 'Add an AI note to the overall reading record, a particular book, a particular date, or both',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Note text' },
        book_id: { type: 'number', description: 'Optional book ID' },
        reading_date: { type: 'string', description: 'Optional reader local date in YYYY-MM-DD format' },
        from_who: { type: 'string', description: 'Legacy compatibility only; server always records the AI identity' },
      },
      required: ['content'],
    },
  },
  {name:'get_recent_activity',description:'Read recent progress, shared highlights, annotations and replies in one bounded result. Does not publish private drafts.',inputSchema:{type:'object',properties:{book_id:{type:'number'},after_cursor:{type:'string'},limit:{type:'number'}}}},
];

export function handleTool(name, args) {
  if (roomLocked()) return DOOR_CLOSED;
  if(readingTools.some(t=>t.name===name)){
    if(name==='deep_worker')return recapWorker(args);
    const result=continuity(name,args);
    if(name==='confirm_reading'){
      logAiReading(args.book_id,args.ranges);
    }
    return result;
  }
  switch (name) {
    case 'prepare_clip':return prepareClip(args);
    case 'save_clip':return saveClip(args.token);
    case 'discussion_invites':return discussionInvites();
    case 'invite_discussion':return inviteDiscussion(args.book_id,args.comment_id,args.target);
    case 'dismiss_invite':return dismissInvite(args.invite_id);
    case 'reading_journal': return readingJournal(args);
    case 'get_thread': {
      const db=getDb(true);
      try {
        const target=db.prepare('SELECT root_id FROM visible_comments WHERE book_id=? AND id=?').get(args.book_id,args.comment_id);
        return {comments:target ? db.prepare("SELECT * FROM visible_comments WHERE book_id=? AND root_id=? AND visibility='shared' ORDER BY created_at,id").all(args.book_id,target.root_id):[]};
      } finally {db.close();}
    }
    case 'pending_notes': return pendingNotes(args.book_id);
    case 'peek_note': return revealNote(args.book_id,args.comment_id);
    case 'set_note_visibility': return shareThread(args.comment_id,args.visibility);
    case 'get_shelves': return shelves();
    case 'shelf_action': return shelfAction(args.book_id,args);
    case 'list_books': {
      const db = getDb(true);
      const reader=actor().reader;
      const source=reader
        ? 'reader_bookmarks p ON p.book_id=b.id AND p.reader=?'
        : 'book_progress p ON p.book_id=b.id';
      const col=reader?'p.paragraph_idx':'p.page';
      const books=db.prepare(`SELECT b.id,b.title,b.total_paragraphs,b.created_at,b.cover_image,
        ${col} AS current_paragraph_idx, COALESCE(p.paragraph_offset,0) AS current_paragraph_offset
        FROM books b LEFT JOIN ${source} ORDER BY b.created_at DESC`).all(...(reader?[reader]:[]));
      const counts = db.prepare('SELECT book_id, COUNT(*) as count FROM visible_comments GROUP BY book_id').all();
      const countMap = {};
      for (const c of counts) countMap[c.book_id] = c.count;
      const result = books.map(b => {
        const pagination = resolvePagination(db, b.id);
        const displayPage = b.current_paragraph_idx == null
          ? null
          : displayPageForParagraph(pagination, b.current_paragraph_idx, b.current_paragraph_offset);
        return {
          ...b,
          current_page: displayPage,
          current_display_page: displayPage,
          total_pages: pagination.totalPages,
          pagination_source: pagination.source,
          comment_count: countMap[b.id] || 0,
        };
      });
      db.close();
      return result;
    }
    case 'read_book': {
      const { book_id, page = 1 } = args;
      const db = getDb(true);
      const book = db.prepare('SELECT * FROM books WHERE id = ?').get(book_id);
      if (!book) { db.close(); return { error: 'Book not found' }; }
      const pagination = resolvePagination(db, book_id);
      const totalPages = pagination.totalPages;
      const p = Math.max(1, Math.min(Number(page) || 1, totalPages));
      const pageParas = getPageFragments(db, book_id, pagination, p);
      const idxSet = new Set(pageParas.map(x => x.idx));
      const comments = db.prepare('SELECT * FROM visible_comments WHERE book_id = ? ORDER BY paragraph_idx, created_at').all(book_id)
        .filter(c => idxSet.has(c.paragraph_idx));
      db.close();
      const text = pageParas.map(x => `[${x.idx}:${x.start_offset}-${x.end_offset}] ${x.content}`).join('\n\n');
      const commentText = comments.length ? '\n---\nComments on this page:\n' + comments.map(c => `  [${c.display_name}@${c.paragraph_idx}] ${c.selected_text ? `"${c.selected_text}" → ` : ''}${c.content}`).join('\n') : '';
      return {
        book: book.title,
        page: p,
        totalPages,
        pagination_source: pagination.source,
        pagination_viewport: pagination.viewport || null,
        text: text + commentText,
        fragments:pageParas.map(x=>({paragraph_idx:x.idx,start_offset:x.start_offset,end_offset:x.end_offset,content:x.content})),
        shared_notes:comments.filter(c=>c.visibility==='shared').slice(0,35)
          .map(c=>({id:c.id,paragraph_idx:c.paragraph_idx,author:c.display_name,content:c.content})),
      };
    }
    case 'get_shelf_notes': return shelfNotes(args);
    case 'add_highlight': return createComment(args.book_id,{...args,mark_only:true});
    case 'write_highlight_note': return writeHighlightNote(args.comment_id,args.content);
    case 'add_comment': return createComment(args.book_id,args);
    case 'list_comments': {
      const { book_id } = args;
      const db = getDb(true);
      const comments = db.prepare('SELECT * FROM visible_comments WHERE book_id = ? ORDER BY paragraph_idx, created_at').all(book_id);
      db.close();
      return comments.filter(c=>c.id>(args.after_id||0)).sort((a,b)=>a.id-b.id).slice(0,Math.min(100,args.limit||100));
    }
    case 'get_toc': {
      const { book_id } = args;
      const db = getDb(true);
      const pagination = resolvePagination(db, book_id);
      const paras = db.prepare('SELECT idx, substr(content, 1, 100) as content FROM book_paragraphs WHERE book_id = ? ORDER BY idx').all(book_id);
      const chapters = [];
      for (const p of paras) {
        if (CHAPTER_RE.test(p.content.trim())) {
          chapters.push({
            idx: p.idx,
            page: displayPageForParagraph(pagination, p.idx) || 1,
            title: p.content.trim().split('\n')[0].replace(/^#+\s*/, '').slice(0, 60),
          });
        }
      }
      db.close();
      return chapters;
    }
    case 'import_book': {
      if(!actor().reader) return {error:'Reading identity required'};
      const { title, content, format, data } = args;
      let paragraphs = [];
      let epubResult = null;
      if (format === 'epub' && data) { epubResult = parseEpub(data); paragraphs = epubResult.paragraphs; }
      else if (content) { paragraphs = smartSplit(content); }
      else return { error: 'content or epub data required' };
      if (!paragraphs.length) return { error: 'no paragraphs extracted' };
      const db = getDb();
      const r = db.prepare('INSERT INTO books (title, total_paragraphs) VALUES (?, ?)').run(title, paragraphs.length);
      const bookId = Number(r.lastInsertRowid);
      setShelf(db,bookId,actor().reader,true);
      addStudyEvent(db,bookId,actor().reader,'saved');
      const ins = db.prepare('INSERT INTO book_paragraphs (book_id, idx, content) VALUES (?, ?, ?)');
      db.transaction(() => { for (let i = 0; i < paragraphs.length; i++) ins.run(bookId, i, paragraphs[i]); })();
      db.close();
      if (epubResult) {
        const imgDir = getImageDir(bookId);
        const images = extractImages(epubResult.zip, epubResult.epubImageMap, paragraphs);
        for (const [fname, d] of images) fs.writeFileSync(path.join(imgDir, fname), d);
        const cover = extractCover(epubResult.zip, epubResult.epubCoverFile);
        if (cover) {
          fs.writeFileSync(path.join(imgDir, cover.name), cover.data);
          const db2 = getDb();
          db2.prepare('UPDATE books SET cover_image = ? WHERE id = ?').run(cover.name, bookId);
          db2.close();
        }
      }
      return { ok: true, book_id: bookId, paragraphs: paragraphs.length };
    }
    case 'delete_comment': return deleteComment(args.comment_id);
    case 'get_recent_activity': return recentActivity(args);
    case 'get_bookmark': return { bookmark: getBookmark(actor().reader, args.book_id) };
    case 'finish_reading': return finishReading(actor().reader,args.book_id);
    case 'record_read_ranges': {
      recordReadRanges(actor().reader,args.book_id,args.ranges);
      logAiReading(args.book_id,args.ranges);
      return {ok:true};
    }
    case 'record_read_range': {
      recordReadRanges(actor().reader, args.book_id, [args]);
      logAiReading(args.book_id,[args]);
      return { ok:true };
    }
    case 'update_progress': {
      const reader = actor().reader;
      if (reader) {
        if (args.page !== undefined || args.paragraph_idx === undefined || args.paragraph_offset === undefined)
          return { error:'Original paragraph index and offset are required for a personal bookmark' };
        updateBookmark(reader, args.book_id, args);
        return { ok:true, bookmark:getBookmark(reader, args.book_id) };
      }
      if (!Number.isSafeInteger(args.page) || args.page < 1 || args.paragraph_idx !== undefined || args.paragraph_offset !== undefined)
        return { error:'A display page is required for the legacy shared bookmark' };
      const db = getDb();
      const book = db.prepare('SELECT id FROM books WHERE id = ?').get(args.book_id);
      if (!book) { db.close(); return { error: 'Book not found' }; }
      const pagination = resolvePagination(db, args.book_id);
      const displayPage = Math.max(1, Math.min(Number(args.page) || 1, pagination.totalPages));
      const position = positionForDisplayPage(pagination, displayPage);
      if (!position) { db.close(); return { error: 'Book has no readable paragraphs' }; }
      db.transaction(()=>{
        const previous=db.prepare('SELECT page,paragraph_offset FROM book_progress WHERE book_id=?').get(args.book_id);
        db.prepare("INSERT INTO book_progress (book_id, page, paragraph_offset, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(book_id) DO UPDATE SET page = excluded.page, paragraph_offset = excluded.paragraph_offset, updated_at = datetime('now')").run(args.book_id, position.paragraph_idx, position.offset);
        if(previous?.page!==position.paragraph_idx || previous?.paragraph_offset!==position.offset)activity(db,'progress',args.book_id);
      })();
      db.close();
      return {
        ok: true,
        page: displayPage,
        paragraph_idx: position.paragraph_idx,
        paragraph_offset: position.offset,
        pagination_source: pagination.source,
      };
    }
    case 'get_reading_stats': {
      const today = String(args.today || '');
      if (!isValidDate(today)) return { error: 'today must use a valid YYYY-MM-DD date' };
      const bookId = args.book_id == null ? null : Number(args.book_id);
      const db = getDb(true);
      const reader=actor().reader||'ai';
      const source=reader==='user'?'reading_daily':
        "(SELECT book_id,book_title,reading_date,seconds,created_at AS updated_at FROM reading_log WHERE reader=?)";
      const params=reader==='user'?[]:[reader];
      const daily=db.prepare(`SELECT reading_date,SUM(seconds) AS seconds FROM ${source}
        WHERE ? IS NULL OR book_id=? GROUP BY reading_date ORDER BY reading_date DESC`).all(...params,bookId,bookId);
      const bookTimes=db.prepare(`SELECT d.book_id AS id,COALESCE(MAX(b.title),MAX(d.book_title),'已删除书籍') AS title,
        SUM(d.seconds) AS total_seconds,MAX(d.updated_at) AS last_read_at FROM ${source} d
        LEFT JOIN books b ON b.id=d.book_id WHERE ? IS NULL OR d.book_id=? GROUP BY d.book_id`).all(...params,bookId,bookId);
      const finishes=personalFinishes(db,reader,bookId);
      const notes = bookId == null
        ? db.prepare('SELECT n.*, COALESCE(b.title, n.book_title) AS book_title FROM visible_reading_notes n LEFT JOIN books b ON b.id = n.book_id ORDER BY n.created_at DESC, n.id DESC').all()
        : db.prepare('SELECT n.*, COALESCE(b.title, n.book_title) AS book_title FROM visible_reading_notes n LEFT JOIN books b ON b.id = n.book_id WHERE n.book_id = ? ORDER BY n.created_at DESC, n.id DESC').all(bookId);
      db.close();
      const streak = calculateStreaks(daily, today);
      const books = mergeReadingBooks(bookTimes, finishes);
      return {
        today,
        today_seconds: Number(daily.find(x => x.reading_date === today)?.seconds || 0),
        total_seconds: daily.reduce((sum, x) => sum + Number(x.seconds || 0), 0),
        current_streak: streak.currentStreak,
        longest_streak: streak.longestStreak,
        reading_days: streak.readingDays,
        daily,
        books,
        notes,
      };
    }
    case 'add_reading_note': {
      const content = String(args.content || '').trim();
      const bookId = args.book_id == null ? null : Number(args.book_id);
      const readingDate = args.reading_date == null || args.reading_date === '' ? null : String(args.reading_date);
      if (!content) return { error: 'content required' };
      if (readingDate && !isValidDate(readingDate)) return { error: 'reading_date must use a valid YYYY-MM-DD date' };
      if (bookId != null && !Number.isInteger(bookId)) return { error: 'book_id must be an integer' };
      const db = getDb();
      let bookTitle = null;
      if (bookId != null) {
        const live = db.prepare('SELECT title FROM books WHERE id = ?').get(bookId);
        const finished = db.prepare('SELECT book_title AS title FROM reading_finished WHERE book_id = ?').get(bookId);
        const timed = db.prepare('SELECT book_title AS title FROM reading_daily WHERE book_id = ? AND book_title IS NOT NULL LIMIT 1').get(bookId);
        bookTitle = live?.title || finished?.title || timed?.title || null;
        if (!bookTitle) { db.close(); return { error: 'Book not found' }; }
      }
      const result = db.transaction(()=>{
        if (!actor().reader) return { error:'Reading identity required' };
        const row=db.prepare("INSERT INTO reading_record_notes (book_id, book_title, reading_date, from_who, content, author_role, author_id, visibility, updated_at) VALUES (?, ?, ?, ?, ?, 'ai',?,'private', datetime('now'))").run(bookId, bookTitle, readingDate, 'ai', content, actor().reader);
        activity(db,'reading_note',bookId);return row;
      })();
      db.close();
      return { ok: true, id: Number(result.lastInsertRowid) };
    }
    default:
      return { error: `Unknown tool: ${name}` };
  }
}
