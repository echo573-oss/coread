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
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const integer = number => Number.isSafeInteger(number) && number>=0;

// 纯划线是有原文坐标、没有批注正文的原有记录；不新建表或另存一份原文。
export function isHighlight(row) {
  return !row.reply_to && !String(row.content||'').trim() &&
    integer(row.sel_start_idx) && integer(row.sel_end_idx) && !!row.selected_text;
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
      const markOnly=input.mark_only===true;
      const content=markOnly?'':input.content;
      const parentId=input.reply_to??null;
      if (!integer(paragraph_idx)||typeof content!=='string'||content.length>20000||
          (!markOnly&&!content.trim())||(markOnly&&(parentId!==null||typeof input.content==='string'&&input.content.trim())))
        fail('Invalid comment');
      const getParagraph=db.prepare('SELECT content FROM book_paragraphs WHERE book_id=? AND idx=?');
      if(!getParagraph.get(bookId,paragraph_idx))fail('Paragraph not found',404);
      let visibility=input.visibility??'shared';
      if(parentId!==null) {
        const table=input.revealed===true?'preview_comments':'visible_comments';
        const parent=db.prepare(`SELECT id,paragraph_idx,visibility FROM ${table}
          WHERE id=? AND book_id=? AND trim(content)<>''`).get(parentId,bookId);
        if(!parent)fail('Parent comment not found',404);
        paragraph_idx=parent.paragraph_idx;
        if(parent.visibility==='private')visibility='private';
      }
      let start=input.sel_start_idx??null,end=input.sel_end_idx??null,lastPara=null,note;
      if(selected_text!=null && (typeof selected_text!=='string'||selected_text.length>20000))fail('Invalid quote');
      if(start!==null||end!==null||input.sel_end_para_idx!=null) {
        let last=input.sel_end_para_idx??paragraph_idx;
        if(parentId!==null||!integer(start)||!integer(end)||!integer(last)||last<paragraph_idx||last-paragraph_idx>200)
          fail('Invalid selection');
        const rows=db.prepare('SELECT idx,content FROM book_paragraphs WHERE book_id=? AND idx BETWEEN ? AND ? ORDER BY idx')
          .all(bookId,paragraph_idx,last);
        if(!rows.length||rows.at(-1).idx!==last||start>rows[0].content.length||end>rows.at(-1).content.length)
          fail('Invalid selection');
        if(rows.length>1&&start===rows[0].content.length){rows.shift();paragraph_idx=rows[0].idx;start=0;}
        if(rows.length>1&&end===0){rows.pop();last=rows.at(-1).idx;end=rows.at(-1).content.length;}
        const splitsPair=(text,i)=>i>0&&i<text.length&&(/[\uD800-\uDBFF]/.test(text[i-1])&&/[\uDC00-\uDFFF]/.test(text[i]));
        if((last===paragraph_idx&&end<=start)||splitsPair(rows[0].content,start)||splitsPair(rows.at(-1).content,end))
          fail('Invalid selection');
        let units=0;
        const pieces=[];
        for(const row of rows) {
          const text=row.content.slice(row.idx===paragraph_idx?start:0,row.idx===last?end:undefined);
          units+=text.length+2;
          if(units>20002)fail('Selection too long');
          pieces.push(text);
        }
        selected_text=pieces.join('\n\n');
        lastPara=last===paragraph_idx?null:last;
      } else if(selected_text) {
        if(parentId!==null)fail('Invalid reply selection');
        const match=matchQuote(db,bookId,paragraph_idx,selected_text);
        if(!match.ok)return {ok:false,error:match.reason,...(match.paragraph?{paragraph:match.paragraph.slice(0,800)}:{})};
        ({paragraph_idx,text:selected_text,start,end,note}=match);
      }
      if(markOnly&&!selected_text?.trim())fail('A highlight requires an original selection');
      if(markOnly) {
        const own=db.prepare(`SELECT id FROM book_comments WHERE book_id=? AND author_id=? AND paragraph_idx=?
          AND sel_start_idx=? AND sel_end_idx=? AND sel_end_para_idx IS ? AND visibility=? AND trim(content)='' AND reply_to IS NULL`)
          .get(bookId,who.reader,paragraph_idx,start,end,lastPara,visibility);
        if(own)return {ok:true,id:own.id,visibility,author_id:who.reader,mark_only:true};
      }
      const result=db.prepare(`INSERT INTO book_comments(book_id,paragraph_idx,sel_start_idx,sel_end_idx,sel_end_para_idx,
        selected_text,from_who,content,reply_to,author_role,author_id,visibility,shared_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,CASE WHEN ?='shared' THEN datetime('now') END,datetime('now'))`)
        .run(bookId,paragraph_idx,start,end,lastPara,selected_text||null,actor().role,content.trim(),parentId,who.role,who.reader,visibility,visibility);
      const id=Number(result.lastInsertRowid);
      if(parentId!==null) db.prepare("UPDATE discussion_invites SET status='done' WHERE comment_id=? AND recipient=?")
        .run(parentId,who.reader);
      if(visibility==='shared'&&!markOnly) activity(db,parentId===null ? 'annotation':'reply',bookId,id);
      return {ok:true,id,visibility,author_role:who.role,author_id:who.reader,mark_only:markOnly,...(note?{note}:{})};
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
    if(row.visibility==='shared'&&!isHighlight(row)) activity(db,'deleted',row.book_id,id);
    return {ok:true};
  }).immediate();}finally{db.close();}
}

export function shareThread(id, visibility) {
  const reader=actor().reader;
  if(!READERS.includes(reader)) throw Object.assign(new Error('Reading identity required'),{status:403});
  if(!['shared','private'].includes(visibility)) throw Object.assign(new Error('Invalid visibility'),{status:400});
  const db=getDb();
  try{return db.transaction(()=>{
    const note=db.prepare('SELECT * FROM book_comments WHERE id=? AND author_id=?').get(id,reader);
    if(!note) throw Object.assign(new Error('Note not found'),{status:404});
    if(note.visibility===visibility) return {ok:true,visibility};
    // 只改这一条的作者意愿；祖先变私密时，派生回复通过可见树一起撤下。
    db.prepare('DELETE FROM reading_activity WHERE comment_id=?').run(id);
    db.prepare("UPDATE book_comments SET visibility=?,shared_at=CASE WHEN ?='shared' THEN datetime('now') ELSE NULL END,updated_at=datetime('now') WHERE id=?")
      .run(visibility,visibility,id);
    if(visibility==='shared'&&!isHighlight(note)) activity(db,'shared',note.book_id,id);
    return {ok:true,visibility};
  }).immediate();}finally{db.close();}
}

export function pendingNotes(bookId) {
  const db=getDb(true);
  try {
    const pending=`SELECT DISTINCT p.root_id FROM preview_comments p
      WHERE p.book_id=? AND trim(p.content)<>\x27\x27 AND NOT EXISTS (SELECT 1 FROM visible_comments v WHERE v.id=p.id)`;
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
        WHERE c.book_id=? AND c.id=? AND trim(c.content)<>'' ${permission}`).get(bookId,note_id);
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

export function writeHighlightNote(id,content) {
  const reader=actor().reader;
  if(!READERS.includes(reader))fail('Reading identity required',403);
  if(!integer(id)||id<1||typeof content!=='string'||!content.trim()||content.length>20000)fail('Invalid comment');
  const db=getDb();
  try{return db.transaction(()=>{
    const row=db.prepare('SELECT * FROM book_comments WHERE id=? AND author_id=?').get(id,reader);
    if(!row)fail('Highlight not found',404);
    if(!isHighlight(row))fail('This highlight already has a note',409);
    const now=new Date().toISOString();
    db.prepare("UPDATE book_comments SET content=?,created_at=?,updated_at=?,shared_at=CASE WHEN visibility='shared' THEN ? END WHERE id=?")
      .run(content.trim(),now,now,now,id);
    if(row.visibility==='shared')activity(db,'annotation',row.book_id,id);
    return {ok:true,id,visibility:row.visibility,author_id:reader};
  }).immediate();}finally{db.close();}
}

export function shelfNotes({author,limit=5,offset=0}={}) {
  if(!READERS.includes(actor().reader))fail('Reading identity required',403);
  if(!READERS.includes(author)||!integer(limit)||limit<1||limit>30||!integer(offset)||offset>50000)fail('Invalid notes query');
  const db=getDb(true);
  try{
    // 作者仅用于筛选。权限判断始终留在当前访问者的 visible_comments。
    db.function('substantive_note',{deterministic:true},(body,selection,paragraph)=>{
      const plain=value=>String(value||'').normalize('NFC').trim().replace(/^\s*[>“”"'「『]+|[“”"'」』]+\s*$/gu,'').replace(/\s+/gu,'');
      const text=plain(body);
      return text&&text!==plain(selection)&&text!==plain(paragraph)?1:0;
    });
    const notes=db.prepare(`SELECT c.id,c.book_id,c.paragraph_idx,c.content,c.created_at,c.visibility,b.title
      FROM visible_comments c JOIN books b ON b.id=c.book_id
      LEFT JOIN book_paragraphs p ON p.book_id=c.book_id AND p.idx=c.paragraph_idx
      WHERE c.author_id=? AND c.reply_to IS NULL AND substantive_note(c.content,c.selected_text,p.content)
      ORDER BY julianday(c.created_at) DESC,c.id DESC LIMIT ? OFFSET ?`).all(author,limit+1,offset);
    return {notes:notes.slice(0,limit),has_more:notes.length>limit};
  }finally{db.close();}
}
