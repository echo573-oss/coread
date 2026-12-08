import { getDb } from './db.mjs';
import { actor, READERS } from './identity.mjs';
import { onShelf } from './shelves.mjs';

export const INVITE_COLUMNS='id book_id comment_id sender recipient status created_at';
export const INVITE_SCHEMA=`
  CREATE TABLE IF NOT EXISTS discussion_invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL,
    comment_id INTEGER NOT NULL,
    sender TEXT NOT NULL CHECK(sender IN ('user','aion','connor')),
    recipient TEXT NOT NULL CHECK(recipient IN ('user','aion','connor')),
    status TEXT NOT NULL CHECK(status IN ('pending','done')) DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(comment_id,recipient)
  );
  CREATE INDEX IF NOT EXISTS idx_discussion_invites_recipient ON discussion_invites(recipient,status,id);
`;

const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
export function inviteDiscussion(bookId,commentId,target){
  const reader=actor().reader;
  if(!READERS.includes(reader)||!READERS.includes(target)||target===reader)fail(400,'邀请对象无效');
  const db=getDb();
  try{return db.transaction(()=>{
    const note=db.prepare("SELECT id FROM preview_comments WHERE book_id=? AND id=? AND author_id=? AND trim(content)<>''").get(bookId,commentId,reader);
    if(!note||!onShelf(db,bookId,target))fail(404,'此讨论未向邀请双方开放');
    db.prepare('INSERT OR IGNORE INTO discussion_invites(book_id,comment_id,sender,recipient) VALUES (?,?,?,?)')
      .run(bookId,commentId,reader,target);
    return {ok:true};
  }).immediate();}finally{db.close();}
}

export function discussionInvites(){
  const reader=actor().reader;
  if(!READERS.includes(reader))fail(403,'没有独立阅读身份');
  const db=getDb(true);
  try {
    // 只传邀请与书名。被撤为私人、移出书架后，这条邀请也消失。
    return {invites:db.prepare(`SELECT i.id,i.book_id,i.comment_id,i.sender,i.created_at,b.title,p.root_id,
      EXISTS(SELECT 1 FROM visible_comments v WHERE v.id=i.comment_id) AS unlocked
      FROM discussion_invites i JOIN preview_comments p ON p.id=i.comment_id AND p.book_id=i.book_id
      JOIN books b ON b.id=i.book_id WHERE i.recipient=? AND i.status='pending' ORDER BY i.id DESC LIMIT 24`).all(reader)};
  }finally{db.close();}
}

export function dismissInvite(id){
  const reader=actor().reader;
  if(!READERS.includes(reader))fail(403,'没有独立阅读身份');
  const db=getDb();
  try{
    const change=db.prepare("UPDATE discussion_invites SET status='done' WHERE id=? AND recipient=?").run(id,reader);
    if(!change.changes)fail(404,'未找到这条邀请');
    return {ok:true};
  }finally{db.close();}
}
