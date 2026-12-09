import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { initDb,getDb } from '../lib/db.mjs';
import { runAs,HUMAN } from '../lib/identity.mjs';
import { handleRequest } from '../lib/routes.mjs';
import { createComment,deleteComment,writeHighlightNote,shelfNotes,pendingNotes,shareThread } from '../lib/comments.mjs';
import { inviteDiscussion,discussionInvites } from '../lib/discussion-invites.mjs';
import { setShelf } from '../lib/shelves.mjs';
import { recordReadRanges } from '../lib/reader-state.mjs';
import { handleTool } from '../lib/mcp-tools.mjs';
import { validateTool } from '../lib/mcp-server.mjs';
import { splitMarkRanges } from '../web/markRanges.mjs';

const lan={reader:'aion',role:'ai'};
const lumi={reader:'connor',role:'ai'};
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'coread-marks-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  initDb(path.join(dir,'library.db'));
  const db=getDb();
  try {
    for(const id of [1,2]){
      db.prepare('INSERT INTO books(id,title,total_paragraphs) VALUES(?,?,2)').run(id,'隔离试读 '+id);
      db.prepare('INSERT INTO book_paragraphs(book_id,idx,content) VALUES(?,?,?),(?,?,?)')
        .run(id,0,'花瓣和书📚挨在一起。',id,1,'窗户后是海。');
      for(const reader of ['user','aion','connor'])setShelf(db,id,reader,true);
    }
  } finally{db.close();}
}
async function http(url,method='GET',body){
  const req=Readable.from(body?[JSON.stringify(body)]:[]);
  Object.assign(req,{url,method,headers:{},actor:HUMAN});
  const res={setHeader(){},writeHead(code){this.status=code;},end(value){this.value=JSON.parse(value);}};
  await handleRequest(req,res);return res;
}
const seen=reader=>recordReadRanges(reader,1,[{paragraph_idx:0,start_offset:0,end_offset:'花瓣和书📚挨在一起。'.length}]);

test('book deletion removes only unprotected books and leaves other readers’ records intact',async t=>{
  fixture(t);
  const db=getDb();
  try {
    for (const id of [1,2]) for (const reader of ['aion','connor']) setShelf(db,id,reader,false);
  } finally {db.close();}
  seen('aion');
  assert.equal((await http('/v1/books/1','DELETE')).status,409);
  assert.equal((await http('/v1/books/2','DELETE')).value.deleted,2);
  assert.deepEqual((await http('/v1/books')).value.books.map(book=>book.id),[1]);
  const kept=getDb(true);
  try {
    assert.equal(kept.prepare("SELECT COUNT(*) n FROM reader_read_ranges WHERE book_id=1 AND reader='aion'").get().n,1);
    assert.equal(kept.prepare('SELECT COUNT(*) n FROM book_paragraphs WHERE book_id=1').get().n,2);
  } finally {kept.close();}
});

test('clear owner identity controls plain marks, invitations, copying and note conversion',async t=>{
  fixture(t);
  const at={paragraph_idx:0,sel_start_idx:4,sel_end_idx:6};
  const broken=await http('/v1/books/1/comment','POST',{...at,sel_end_idx:5,mark_only:true});
  assert.equal(broken.status,400);
  const own=(await http('/v1/books/1/comment','POST',{...at,mark_only:true})).value;
  assert.equal(own.mark_only,true);
  assert.equal((await http('/v1/books/1/comment','POST',{...at,mark_only:true})).value.id,own.id);
  const other=runAs(lan,()=>handleTool('add_highlight',validateTool('add_highlight',{book_id:1,...at})));
  const hidden=runAs(lumi,()=>handleTool('add_highlight',{book_id:1,...at,visibility:'private'}));
  assert.equal(new Set([own.id,other.id,hidden.id]).size,3);
  assert.deepEqual(runAs(lan,()=>shelfNotes({author:'aion'})).notes,[]);
  assert.equal(runAs(lan,()=>pendingNotes(1)).count,0);
  assert.deepEqual((await http('/v1/books/1/new-replies?since=0')).value.replies,[]);
  const db=getDb(true);
  assert.deepEqual(db.prepare('SELECT DISTINCT selected_text FROM book_comments').all(),[{selected_text:'📚'}]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reading_activity').get().n,0);
  db.close();
  assert.throws(()=>runAs(lan,()=>writeHighlightNote(own.id,'非本人修改')),{status:404});
  assert.throws(()=>runAs(HUMAN,()=>inviteDiscussion(1,own.id,'aion')),{status:404});
  assert.throws(()=>runAs(HUMAN,()=>createComment(1,{paragraph_idx:0,reply_to:own.id,content:'不把空划线组为讨论'})),{status:404});

  await http('/v1/books/comment/'+own.id+'/content','PATCH',{content:'从一本书里长出来的印象'});
  const expanded=(await http('/v1/shelf-notes?author=user')).value.notes[0];
  assert.equal(expanded.id,own.id);
  assert.deepEqual(runAs(lan,()=>shelfNotes({author:'user'})).notes,[]);
  seen('aion');seen('user');
  assert.equal(runAs(lan,()=>shelfNotes({author:'user'})).notes[0].id,own.id);
  assert.equal((await http('/v1/books/1/notes')).value.comments.some(c=>c.id===other.id),true);
  assert.equal((await http('/v1/books/1/notes')).value.comments.some(c=>c.id===hidden.id),false);
  runAs(lan,()=>deleteComment(other.id));
  assert.deepEqual((await http('/v1/books/1/notes')).value.comments.filter(c=>c.id===own.id).map(c=>c.selected_text),['📚']);
  assert.doesNotMatch(JSON.stringify((await http('/v1/books/1/new-replies?since=0')).value),new RegExp('"id":'+hidden.id+'[,}]'));
});

test('shelf notes never elevate the viewer and omit quotation-only records and replies',async t=>{
  fixture(t);
  const root=runAs(lan,()=>createComment(1,{paragraph_idx:0,content:'真实想法：纸上的花有自己的静。'}));
  runAs(lan,()=>createComment(1,{paragraph_idx:0,content:'「花瓣和书📚挨在一起。」'}));
  runAs(lan,()=>createComment(1,{paragraph_idx:0,selected_text:'花瓣',content:'花瓣'}));
  const priv=runAs(lan,()=>createComment(2,{paragraph_idx:1,content:'不对读者开放的私人正文',visibility:'private'}));
  runAs(lan,()=>createComment(1,{paragraph_idx:0,content:'普通回复',reply_to:root.id}));
  assert.deepEqual((await http('/v1/shelf-notes?author=aion')).value.notes,[]);
  seen('user');
  const web=(await http('/v1/shelf-notes?author=aion')).value;
  assert.deepEqual(web.notes.map(row=>row.id),[root.id]);
  assert.doesNotMatch(JSON.stringify(web),/私人正文|普通回复/);
  assert.deepEqual(runAs(lan,()=>handleTool('get_shelf_notes',{author:'aion'})).notes.map(row=>row.id).sort(),[root.id,priv.id].sort());
  assert.deepEqual(runAs(lumi,()=>handleTool('get_shelf_notes',{author:'aion'})).notes,[]);
  runAs(lan,()=>shareThread(root.id,'private'));
  assert.deepEqual((await http('/v1/shelf-notes?author=aion')).value.notes,[]);
});

test('reply is passive; a second explicit operation creates one scoped invitation',async t=>{
  fixture(t);
  const root=runAs(HUMAN,()=>createComment(1,{paragraph_idx:0,content:'一条共享笔记'}));
  const ordinary=(await http('/v1/books/1/comment','POST',{paragraph_idx:0,content:'只是留下回复',reply_to:root.id})).value;
  assert.deepEqual(runAs(lan,discussionInvites).invites,[]);
  const r=await http('/v1/discussion-invites','POST',{book_id:1,comment_id:ordinary.id,target:'aion'});
  assert.equal(r.status,200);
  assert.deepEqual(runAs(lan,discussionInvites).invites.map(i=>[i.comment_id,i.unlocked]),[[ordinary.id,0]]);
  assert.deepEqual(runAs(lumi,discussionInvites).invites,[]);
});

test('shared ranges never drop any reader even with nested and partially overlapping marks',()=>{
  const found=splitMarkRanges(12,[{id:1,sel_start_idx:1,sel_end_idx:8},{id:2,sel_start_idx:3,sel_end_idx:10},
    {id:3,sel_start_idx:4,sel_end_idx:7}]);
  assert.deepEqual(found.map(x=>[x.from,x.to,x.marks.map(row=>row.id)]),
    [[1,3,[1]],[3,4,[1,2]],[4,7,[1,2,3]],[7,8,[1,2]],[8,10,[2]]]);
});
