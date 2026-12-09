import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initDb,getDb } from '../lib/db.mjs';
import { runAs,HUMAN } from '../lib/identity.mjs';
import { prepareClip,saveClip } from '../lib/article-clips.mjs';
import { articleUrl,publicAddress } from '../lib/public-fetch.mjs';
import { createComment, pendingNotes, revealNote, shareThread, studyReference } from '../lib/comments.mjs';
import { recordReadingTurn,recordReadRanges,updateBookmark,getBookmark } from '../lib/reader-state.mjs';
import { setShelf,shelfAction } from '../lib/shelves.mjs';
import { readingJournal } from '../lib/study-journal.mjs';
import { inviteDiscussion,discussionInvites,dismissInvite } from '../lib/discussion-invites.mjs';
import { exportBackup,restoreBackup,previewBackup } from '../lib/backup.mjs';
import { makeReadQueue } from '../web/readQueue.mjs';

const lan={role:'ai',reader:'aion'},lumi={role:'ai',reader:'connor'};
function library(t){
  const dir=mkdtempSync(path.join(tmpdir(),'study-journal-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  initDb(path.join(dir,'library.db'));
}
function book(){
  const db=getDb();
  try{
    const id=Number(db.prepare("INSERT INTO books(title,total_paragraphs) VALUES('书页',2)").run().lastInsertRowid);
    const put=db.prepare('INSERT INTO book_paragraphs(book_id,idx,content) VALUES(?,?,?)');
    put.run(id,0,'这是第一段');put.run(id,1,'这是第二段');
    setShelf(db,id,'user',true);
    return id;
  }finally{db.close();}
}
const pos=(paragraph_idx,paragraph_offset=0)=>({paragraph_idx,paragraph_offset});
const range=(paragraph_idx,start_offset=0,end_offset=5)=>({paragraph_idx,start_offset,end_offset});

test('journal never counts a bookmark as reading and merges actual adjacent activity',t=>{
  library(t);const id=book();
  updateBookmark('aion',id,pos(1));
  assert.deepEqual(runAs(HUMAN,()=>readingJournal()).entries,[]);
  runAs(HUMAN,()=>shelfAction(id,{action:'invite',target:'aion'}));
  runAs(HUMAN,()=>shelfAction(id,{action:'invite',target:'aion'}));
  assert.equal(runAs(HUMAN,()=>readingJournal()).entries.length,1);
  const at=new Date().toISOString();
  recordReadRanges('aion',id,[range(0)],at);
  recordReadingTurn('aion',id,pos(0),[range(1)],at);
  recordReadRanges('aion',id,[range(0)],at);
  runAs(lan,()=>createComment(id,{paragraph_idx:1,content:'PRIVATE',visibility:'private'}));
  runAs(lan,()=>createComment(id,{paragraph_idx:1,content:'LATE',visibility:'shared'}));
  const items=runAs(HUMAN,()=>readingJournal()).entries;
  assert.equal(items.filter(x=>x.kind==='read').length,1);
  assert.deepEqual(items.map(x=>x.kind).sort(),['invited','read']);
  assert.doesNotMatch(JSON.stringify(items),/PRIVATE|LATE/);
  recordReadRanges('user',id,[range(1)]);
  assert.equal(runAs(HUMAN,()=>readingJournal({reader:'aion'})).entries[0].reader,'aion');
  assert.equal(runAs(HUMAN,()=>readingJournal({reader:'aion'})).entries.filter(x=>x.kind==='annotation').length,1);
});

test('invitation is spoiler-free and revokes access when its note is withdrawn',t=>{
  library(t);const id=book();
  runAs(HUMAN,()=>shelfAction(id,{action:'invite',target:'aion'}));
  const note=runAs(HUMAN,()=>createComment(id,{paragraph_idx:1,content:'SECRET_BEFORE_READ',visibility:'shared'}));
  runAs(HUMAN,()=>inviteDiscussion(id,note.id,'aion'));
  runAs(HUMAN,()=>inviteDiscussion(id,note.id,'aion'));
  const info=runAs(lan,discussionInvites).invites;
  assert.equal(info.length,1);
  assert.equal(info[0].unlocked,0);
  assert.doesNotMatch(JSON.stringify(info),/SECRET_BEFORE_READ/);
  assert.deepEqual(runAs(lumi,discussionInvites).invites,[]);
  assert.throws(()=>runAs(lumi,()=>dismissInvite(info[0].id)),{status:404});
  assert.match(JSON.stringify(runAs(lan,()=>revealNote(id,info[0].root_id))),/SECRET_BEFORE_READ/);
  assert.equal(getBookmark('aion',id),null);
  assert.equal(runAs(lan,()=>pendingNotes(id)).count,1);
  const early=runAs(lan,()=>createComment(id,{paragraph_idx:1,content:'先留一句回复',reply_to:note.id,revealed:true}));
  assert.ok(early.ok);
  assert.equal(getBookmark('aion',id),null);
  assert.deepEqual(runAs(lan,discussionInvites).invites,[]);
  runAs(HUMAN,()=>shareThread(note.id,'private'));
  assert.deepEqual(runAs(lan,discussionInvites).invites,[]);
  assert.throws(()=>runAs(lan,()=>revealNote(id,info[0].root_id)),{status:404});
});

test('article preview freezes original bytes, structured paragraphs, images and book version',async t=>{
  library(t);
  const link='https://example.test/original';
  const main='The book stays open on the table. The author’s first paragraph is kept word for word. ';
  const suffix='This is the original last paragraph, including the final sentence.';
  const raw=`<!doctype html><html><head><title>Archive text</title><meta name="author" content="Literary Author"></head>
  <body><nav>NOT_BODY_NAV</nav><article><h1>Archive text</h1><h2>First heading</h2>
  <p>${main.repeat(3)}<a href="#fn1">[1]</a></p><blockquote><p>Original quotation.</p></blockquote>
  <ol><li>First item</li><li>Second item</li></ol><figure><img src="/pic.png" alt="Margin photo"><figcaption>Original caption</figcaption></figure>
  <p>${suffix}</p><section class="footnotes"><p id="fn1">[1] Footnote preserved.</p></section></article></body></html>`;
  const image=Buffer.from([137,80,78,71,13,10,26,10,0]);
  let alive=true;
  const fetcher=async(url)=>{
    if(!alive)throw Error('source no longer exists');
    return url.endsWith('pic.png')?{bytes:image,type:'image/png',url}
      :{bytes:Buffer.from(raw),type:'text/html',url};
  };
  const preview=await runAs(lan,()=>prepareClip({kind:'article',source_url:link,reason:'想和家人一起读'}, {fetcher}));
  assert.equal(preview.title,'Archive text');
  assert.equal(preview.images,1);
  assert.match(preview.excerpt,/## First heading/);
  assert.match(preview.excerpt,/Original quotation/);
  assert.match(preview.excerpt,/1\. First item/);
  assert.match(preview.excerpt,/Footnote preserved/);
  assert.doesNotMatch(preview.excerpt,/NOT_BODY_NAV/);
  assert.throws(()=>runAs(lumi,()=>saveClip(preview.token)),{status:409});
  const id=runAs(lan,()=>saveClip(preview.token)).book_id;
  const first=runAs(lan,()=>createComment(id,{paragraph_idx:0,content:'Anchored'}));
  assert.ok(first.id);
  alive=false;
  await assert.rejects(runAs(lan,()=>prepareClip({kind:'article',source_url:link},{fetcher})),{status:422});
  const db=getDb();
  try {
    const source=db.prepare('SELECT * FROM book_sources WHERE book_id=?').get(id);
    assert.deepEqual([source.source_url,source.added_by,source.author],[link,'aion','Literary Author']);
    assert.equal(Buffer.from(source.snapshot,'base64').toString(),raw);
    assert.ok(Date.parse(source.added_at));
    assert.deepEqual(db.prepare('SELECT data FROM backup_assets WHERE book_id=?').get(id).data,image);
    assert.match(db.prepare('SELECT content FROM book_paragraphs WHERE book_id=? AND content LIKE ?').get(id,'This is the original%').content,/final sentence/);
  }finally{db.close();}
  const pasted='原标题\n\n原文第一段 📚\n\n原文最后一段。';
  const replacement=await runAs(lan,()=>prepareClip({kind:'text',source_url:link,content:pasted}));
  const id2=runAs(lan,()=>saveClip(replacement.token)).book_id;
  assert.notEqual(id,id2);
  const backup=runAs(HUMAN,()=>exportBackup());
  assert.equal(backup.data.book_sources.find(x=>x.book_id===id2).version_of,id);
  assert.equal(backup.data.book_sources.find(x=>x.book_id===id2).snapshot,pasted);
  runAs(HUMAN,()=>restoreBackup(previewBackup(backup).token,true));
  assert.equal(exportBackup().data.book_comments.find(x=>x.id===first.id).book_id,id);
  assert.match(JSON.stringify(runAs(lan,()=>readingJournal())),/想和家人一起读/);
});

test('incomplete article reports an error without creating a shelf item; fetch guard excludes nonpublic addresses',async t=>{
  library(t);
  const url='https://example.test/article';
  await assert.rejects(runAs(HUMAN,()=>prepareClip({kind:'article',source_url:url},{fetcher:async()=>({
    url,type:'text/html',bytes:Buffer.from('<html><article><div data-paywall>Sign in</div></article></html>'),
  })})),/完整正文/);
  assert.equal(exportBackup().data.books.length,0);
  for(const address of ['127.0.0.1','10.0.0.3','169.254.169.254','::1','::ffff:127.0.0.1','fc00::1','192.168.0.1'])assert.equal(publicAddress(address),false);
  assert.equal(publicAddress('1.1.1.1'),true);
  assert.throws(()=>articleUrl('file:///ignored'),{status:422});
});

test('HTTP LAN retry queue works without randomUUID, survives reload and isolates library generations',t=>{
  t.mock.method(globalThis.crypto,'randomUUID',()=>{throw new Error('randomUUID is unavailable on HTTP LAN');});
  const store=new Map(), storage={get length(){return store.size;},key:i=>[...store.keys()][i],getItem:k=>store.get(k),
    setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
  const genA=makeReadQueue(storage,'viewer','initial');
  const raw={bookId:1,ranges:[range(0)],occurred_at:new Date().toISOString()};
  const {id,saved}=genA.add(raw);assert.equal(saved,true);
  const second=genA.add(raw).id;
  assert.notEqual(second,id);
  genA.done(second);
  const reopened=makeReadQueue(storage,'viewer','initial');
  assert.deepEqual(reopened.items(),[[id,raw]]);
  assert.deepEqual(makeReadQueue(storage,'viewer','restored').items(),[]);
  assert.deepEqual(makeReadQueue(storage,'other','initial').items(),[]);
  reopened.done(id);
  assert.deepEqual(makeReadQueue(storage,'viewer','initial').items(),[]);
});

test('study reference includes only common, still-unlocked portions of the exact thread',t=>{
  library(t);const id=book();
  runAs(HUMAN,()=>shelfAction(id,{action:'invite',target:'aion'}));
  runAs(HUMAN,()=>shelfAction(id,{action:'invite',target:'connor'}));
  const root=runAs(HUMAN,()=>createComment(id,{paragraph_idx:0,content:'SHARED_ROOT'}));
  const mine=runAs(HUMAN,()=>createComment(id,{paragraph_idx:0,reply_to:root.id,visibility:'private',content:'NEVER_QUOTE_PRIVATE'}));
  recordReadRanges('aion',id,[range(0,0,3)]);
  const draft=runAs(HUMAN,()=>studyReference(id,{note_id:root.id,readers:[]}));
  assert.ok(draft.available);
  assert.equal(runAs(HUMAN,()=>studyReference(id,{note_id:root.id,readers:['aion','connor']})).available,false);
  assert.match(JSON.stringify(runAs(lumi,()=>revealNote(id,root.id))),/SHARED_ROOT/);
  assert.equal(runAs(HUMAN,()=>studyReference(id,{note_id:root.id,readers:['aion','connor']})).available,false);
  recordReadRanges('connor',id,[range(0,0,2)]);
  const allowed=runAs(HUMAN,()=>studyReference(id,{note_id:root.id,readers:['aion','connor'],generation:draft.generation}));
  assert.equal(allowed.original,'这是');
  assert.deepEqual(allowed.notes.map(n=>n.id),[root.id]);
  assert.equal(runAs(HUMAN,()=>studyReference(id,{note_id:mine.id,readers:[]})).available,false);
  assert.equal(runAs(HUMAN,()=>studyReference(id,{note_id:root.id,readers:['aion'],generation:'old'})).available,false);
  runAs(HUMAN,()=>shareThread(root.id,'private'));
  assert.equal(runAs(HUMAN,()=>studyReference(id,{note_id:root.id,readers:['aion','connor']})).available,false);
});
