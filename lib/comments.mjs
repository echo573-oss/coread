import { getDb } from './db.mjs';
import { actor, isHuman, READERS } from './identity.mjs';
import { installVisibleViews } from './privacy-schema.mjs';
import { matchQuote } from './quote-match.mjs';

export function names(db) {
  const get = key => db.prepare('SELECT value FROM config WHERE key=?').get(key)?.value;
  return { human: get('human_display_name') || '知', ai: get('ai_display_name') || '岚' };
}
export function activity(db, kind, bookId, commentId = null) {
  db.prepare('INSERT INTO reading_activity(kind,book_id,comment_id,author_role) VALUES (?,?,?,?)')
    .run(kind, bookId, commentId, actor().role);
}
export function createComment(bookId, input) {
  const db = getDb();
  try {
    return db.transaction(() => {
      const who=actor();
      if (!READERS.includes(who.reader)) throw Object.assign(new Error('Reading identity required'),{status:403});
      if (input.visibility!==undefined && !['shared','private'].includes(input.visibility))
        throw Object.assign(new Error('Invalid visibility'),{status:400});
      let { paragraph_idx, selected_text } = input;
      if (!Number.isSafeInteger(paragraph_idx) || paragraph_idx < 0 || typeof input.content !== 'string' ||
          !input.content.trim() || input.content.length > 20000) throw Object.assign(new Error('Invalid comment'), { status: 400 });
      if (!db.prepare('SELECT 1 FROM book_paragraphs WHERE book_id=? AND idx=?').get(bookId, paragraph_idx))
        throw Object.assign(new Error('Paragraph not found'), { status: 404 });
      let visibility = input.visibility ?? 'shared';
      const parentId = input.reply_to ?? null;
      if (parentId !== null) {
        const table = input.revealed === true ? 'preview_comments' : 'visible_comments';
        const parent = db.prepare(`SELECT id,paragraph_idx,visibility FROM ${table} WHERE id=? AND book_id=?`).get(parentId, bookId);
        if (!parent) throw Object.assign(new Error('Parent comment not found'), { status: 404 });
        // 回复不能给私人祖先添一条公开的引用；根批注的原文位置定义回复解锁点。
        paragraph_idx = parent.paragraph_idx;
        if (parent.visibility==='private') visibility='private';
      }
      let start = input.sel_start_idx ?? null, end = input.sel_end_idx ?? null, note;
      if (selected_text) {
        if (typeof selected_text !== 'string' || selected_text.length > 20000) throw Object.assign(new Error('Invalid quote'), {status:400});
        const lastPara = input.sel_end_para_idx ?? paragraph_idx;
        if (lastPara !== paragraph_idx && start !== null) {
          if (!Number.isSafeInteger(lastPara) || lastPara < paragraph_idx || lastPara - paragraph_idx > 200)
            throw Object.assign(new Error('Invalid selection'), {status:400});
          const rows=db.prepare('SELECT idx,content FROM book_paragraphs WHERE book_id=? AND idx BETWEEN ? AND ? ORDER BY idx').all(bookId,paragraph_idx,lastPara);
          if (!rows.length || rows.at(-1).idx !== lastPara || !Number.isSafeInteger(start) || start<0 || start>rows[0].content.length ||
              !Number.isSafeInteger(end) || end<0 || end>rows.at(-1).content.length) throw Object.assign(new Error('Invalid selection'),{status:400});
        } else if(start!==null && end!==null && isHuman()) {
          const paragraph=db.prepare('SELECT content FROM book_paragraphs WHERE book_id=? AND idx=?').get(bookId,paragraph_idx).content;
          if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>paragraph.length)
            throw Object.assign(new Error('Invalid selection'),{status:400});
          selected_text=paragraph.slice(start,end);
        } else {
          const m = matchQuote(db,bookId,paragraph_idx,selected_text);
          if (!m.ok) return { ok:false,error:m.reason,...(m.paragraph ? {paragraph:m.paragraph.slice(0,800)} : {}) };
          ({paragraph_idx,text:selected_text,start,end,note}=m);
        }
      }
      const result=db.prepare(`INSERT INTO book_comments(book_id,paragraph_idx,sel_start_idx,sel_end_idx,sel_end_para_idx,
        selected_text,from_who,content,reply_to,author_role,author_id,visibility,shared_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,CASE WHEN ?='shared' THEN datetime('now') END,datetime('now'))`)
        .run(bookId,paragraph_idx,start,end,input.sel_end_para_idx??null,selected_text||null,actor().role,input.content.trim(),parentId,who.role,who.reader,visibility,visibility);
      const id=Number(result.lastInsertRowid);
      if(parentId!==null) db.prepare("UPDATE discussion_invites SET status='done' WHERE comment_id=? AND recipient=?")
        .run(parentId,who.reader);
      if(visibility==='shared') activity(db,parentId===null ? 'annotation':'reply',bookId,id);
      return {ok:true,id,visibility,author_role:who.role,author_id:who.reader,...(note?{note}:{})};
    }).immediate();
  } finally {db.close();}
}

export function deleteComment(id) {
  const db=getDb();
  try {return db.transaction(()=>{
    const row=db.prepare('SELECT * FROM visible_comments WHERE id=?').get(id);
    if(!row) throw Object.assign(new Error('Comment not found'),{status:404});
    if (row.author_id!==actor().reader) throw Object.assign(new Error('Only the author can delete this note'),{status:403});
    const descendants=db.prepare(`WITH RECURSIVE thread(id,author_id) AS (
      SELECT id,author_id FROM book_comments WHERE id=?
      UNION SELECT c.id,c.author_id FROM book_comments c JOIN thread t ON c.reply_to=t.id WHERE c.book_id=?
      ) SELECT * FROM thread`).all(id,row.book_id);
    if (descendants.some(x=>x.author_id!==actor().reader))
      throw Object.assign(new Error('Other readers have replied; make the note private instead'),{status:409});
    for(const x of descendants) {
      db.prepare('DELETE FROM reading_activity WHERE comment_id=?').run(x.id);
      db.prepare('DELETE FROM discussion_invites WHERE comment_id=?').run(x.id);
      db.prepare('DELETE FROM book_comments WHERE id=?').run(x.id);
    }
    if(row.visibility==='shared') activity(db,'deleted',row.book_id,id);
    return {ok:true};
  }).immediate();}finally{db.close();}
}

export function shareThread(id, visibility) {
  const reader=actor().reader;
  if(!READERS.includes(reader)) throw Object.assign(new Error('Reading identity required'),{status:403});
  if(!['shared','private'].includes(visibility)) throw Object.assign(new Error('Invalid visibility'),{status:400});
  const db=getDb();
  try{return db.transaction(()=>{
    const note=db.prepare('SELECT id,book_id,visibility FROM book_comments WHERE id=? AND author_id=?').get(id,reader);
    if(!note) throw Object.assign(new Error('Note not found'),{status:404});
    if(note.visibility===visibility) return {ok:true,visibility};
    // 只改这一条的作者意愿；祖先变私密时，派生回复通过可见树一起撤下。
    db.prepare('DELETE FROM reading_activity WHERE comment_id=?').run(id);
    db.prepare("UPDATE book_comments SET visibility=?,shared_at=CASE WHEN ?='shared' THEN datetime('now') ELSE NULL END,updated_at=datetime('now') WHERE id=?")
      .run(visibility,visibility,id);
    if(visibility==='shared') activity(db,'shared',note.book_id,id);
    return {ok:true,visibility};
  }).immediate();}finally{db.close();}
}

export function pendingNotes(bookId) {
  const db=getDb(true);
  try {
    const pending=`SELECT DISTINCT p.root_id FROM preview_comments p
      WHERE p.book_id=? AND NOT EXISTS (SELECT 1 FROM visible_comments v WHERE v.id=p.id)`;
    return {
      count:db.prepare(`SELECT COUNT(*) AS n FROM (${pending})`).get(bookId).n,
      hints:db.prepare(`${pending} ORDER BY p.root_id LIMIT 100`).all(bookId).map(row=>({id:row.root_id})),
    };
  } finally {db.close();}
}

export function revealNote(bookId,id) {
  const db=getDb(true);
  try {
    const comments=db.prepare('SELECT * FROM preview_comments WHERE book_id=? AND root_id=? ORDER BY created_at,id').all(bookId,id);
    if(!comments.length) throw Object.assign(new Error('Note not found'),{status:404});
    return {comments};
  } finally {db.close();}
}

// 同一数据库快照中计算所有实际收件人的权限交集。偷看状态不参与。
export function studyReference(bookId,{note_id,readers,generation}={},dbSource=getDb) {
  if(!isHuman() || !Number.isSafeInteger(bookId) || !Number.isSafeInteger(note_id) ||
     !Array.isArray(readers) || readers.length>2 ||
     readers.some(r=>!['aion','connor'].includes(r)) ||
     (generation!==undefined&&typeof generation!=='string'))
    throw Object.assign(new Error('Invalid discussion reference'),{status:400});
  const viewers=[...new Set(readers)];
  const db=dbSource(true);
  try {
    for(const reader of viewers)installVisibleViews(db,{reader},reader);
    return db.transaction(()=>{
      const now=db.prepare("SELECT value FROM config WHERE key='library_generation'").get()?.value || 'initial';
      if(generation!==undefined&&generation!==now)return {available:false};
      const book=db.prepare('SELECT title FROM books WHERE id=?').get(bookId);
      if(!book)return {available:false};
      const permission=viewers.map(reader=>`
        AND EXISTS(SELECT 1 FROM visible_comments_${reader} a
          JOIN preview_comments_${reader} p ON p.id=a.id WHERE a.id=c.id)`).join('');
      const target=db.prepare(`SELECT c.* FROM visible_comments c JOIN preview_comments p ON p.id=c.id
        WHERE c.book_id=? AND c.id=? ${permission}`).get(bookId,note_id);
      if(!target)return {available:false,title:book.title};
      const notes=db.prepare(`SELECT c.id,c.reply_to,c.paragraph_idx,c.display_name,c.content
        FROM visible_comments c JOIN preview_comments p ON p.id=c.id
        WHERE c.book_id=? AND c.root_id=? ${permission}
        ORDER BY CASE WHEN c.id=c.root_id THEN 0 WHEN c.id=? THEN 1 ELSE 2 END,c.id DESC LIMIT 8
      `).all(bookId,target.root_id,note_id).sort((a,b)=>a.id-b.id)
        .map(row=>({...row,content:row.content.slice(0,420)}));
      const anchor=db.prepare('SELECT * FROM visible_comments WHERE book_id=? AND id=?').get(bookId,target.root_id);
      // 已读许可只覆盖划线片段时，不把同段尚未读过的后半段一并带走。
      const parts=[];
      let left=1300;
      const line=db.prepare('SELECT idx,content FROM book_paragraphs WHERE book_id=? AND idx BETWEEN ? AND ? ORDER BY idx LIMIT 18')
        .all(bookId,anchor.paragraph_idx,anchor.sel_end_para_idx??anchor.paragraph_idx);
      const getRange=db.prepare(`SELECT start_offset,end_offset FROM reader_read_ranges
        WHERE reader=? AND book_id=? AND paragraph_idx=? AND start_offset<=? AND end_offset>=?
        ORDER BY end_offset DESC LIMIT 1`);
      for(const p of line){
        let start=p.idx===anchor.paragraph_idx?(anchor.sel_start_idx??0):0;
        let end=p.idx===(anchor.sel_end_para_idx??anchor.paragraph_idx)?(anchor.sel_end_idx??p.content.length):p.content.length;
        for(const reader of ['user',...viewers]){
          if(reader===anchor.author_id)continue;
          const r=getRange.get(reader,bookId,p.idx,start,start);
          if(!r){end=start;break;}end=Math.min(end,r.end_offset);
        }
        if(end>start&&left>0){const content=p.content.slice(start,Math.min(end,start+left));parts.push(content);left-=content.length;}
      }
      return {available:true,generation:now,title:book.title,root_id:target.root_id,
        paragraph_idx:anchor.paragraph_idx,selected_id:note_id,original:parts.join('\n\n'),notes};
    })();
  }finally{db.close();}
}
