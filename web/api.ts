export const BASE = window.location.origin;
let csrfToken='';
export function configureSession(token:string){csrfToken=token;}
export async function ownerFetch(input:RequestInfo|URL,init:RequestInit={}){
  const headers=new Headers(init.headers);
  if(!['GET','HEAD','OPTIONS'].includes((init.method||'GET').toUpperCase()))headers.set('x-csrf-token',csrfToken);
  const response=await fetch(input,{...init,headers,credentials:'same-origin',cache:'no-store'});
  if(response.status===401)window.dispatchEvent(new Event('coread-session-expired'));
  return response;
}


async function request(path: string, opts?: RequestInit) {
  const res = await ownerFetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (!res.ok) throw Object.assign(new Error(`${res.status} ${res.statusText}`), { status: res.status });
  return res.json();
}

export const api = {
  settings:()=>request('/v1/settings'),
  saveSettings:(human:string,ai:string)=>request('/v1/settings',{method:'PATCH',body:JSON.stringify({human,ai})}),
  shareThread:(id:number,visibility:'private'|'shared')=>request(`/v1/books/comment/${id}/visibility`,{method:'PATCH',body:JSON.stringify({visibility})}),
  readingState: () => request('/v1/reading-state'),
  backup: async (action: 'export' | 'preview' | 'restore', body: any) => {
    const res = await ownerFetch(`${BASE}/v1/backup/${action}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-coread-backup': '1' }, body: JSON.stringify(body) });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || '备份操作失败');
    return result;
  },
  recordReadingCheckpoint: (bookId: number, checkpoint: any) =>
    request(`/v1/books/${bookId}/reading-time`, { method: 'POST', keepalive: true, body: JSON.stringify(checkpoint) }),
  fetchBooks: () => request('/v1/books'),
  fetchBookDetail: (bookId: number, page = 1) =>
    // 服务端优先使用浏览器同步的真实页表；page 是阅读器显示页码。
    request(`/v1/books/${bookId}?page=${page}`),
  fetchBookSlice: (bookId: number, start = 0, count = 30) =>
    request(`/v1/books/${bookId}/slice?start=${start}&count=${count}`),
  addBookComment: (bookId: number, data: any) =>
    request(`/v1/books/${bookId}/comment`, { method: 'POST', body: JSON.stringify(data) }),
  writeHighlightNote:(id:number,content:string)=>request(`/v1/books/comment/${id}/content`,{method:'PATCH',body:JSON.stringify({content})}),
  inviteDiscussion:(book_id:number,comment_id:number,target:string)=>request('/v1/discussion-invites',
    {method:'POST',body:JSON.stringify({book_id,comment_id,target})}),
  deleteBookComment: (commentId: number) =>
    request(`/v1/books/comment/${commentId}`, { method: 'DELETE' }),
  syncBookPagination: (bookId: number, data: any) =>
    request(`/v1/books/${bookId}/pagination`, { method: 'POST', body: JSON.stringify(data) }),
  bookmark: (id:number) => request(`/v1/books/${id}/bookmark`),
  readingTurn: (id:number,bookmark:{paragraph_idx:number;paragraph_offset:number},ranges:unknown[],occurred_at:string,generation:string) =>
    request(`/v1/books/${id}/reading-turn`,{method:'POST',body:JSON.stringify({bookmark,ranges,occurred_at,generation}),keepalive:true}),
  readRanges:(id:number,ranges:unknown[],occurred_at:string,generation:string) =>
    request(`/v1/books/${id}/read-ranges`,{method:'POST',body:JSON.stringify({ranges,occurred_at,generation}),keepalive:true}),
  fetchNotes: (id:number) => request(`/v1/books/${id}/notes`),
  pendingNotes: (id:number) => request(`/v1/books/${id}/peek`),
  revealNote: (id:number, root:number) => request(`/v1/books/${id}/peek/${root}`,{method:'POST'}),
  createBook: (data: any) =>
    request('/v1/books', { method: 'POST', body: JSON.stringify(data) }),
  // 二进制直传：文件原始字节直接做body，不再base64进JSON（省33%传输+双端编解码）
  uploadBookFile: (file: Blob, title: string, format: string) =>
    request(`/v1/books?${new URLSearchParams({ title, format })}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    }),
  touchBookOpen: (bookId: number) =>
    request(`/v1/books/${bookId}/open`, { method: 'POST' }),
  recordReadingTime: (bookId: number, seconds: number, readingDate: string) =>
    request(`/v1/books/${bookId}/reading-time`, {
      method: 'POST', keepalive: true,
      body: JSON.stringify({ seconds, reading_date: readingDate }),
    }),
  markBookFinished: (bookId: number, finishedDate: string) =>
    request(`/v1/books/${bookId}/finish`, {
      method: 'POST', body: JSON.stringify({ finished_date: finishedDate }),
    }),
  fetchReadingStats: (today: string) =>
    request(`/v1/reading-stats?today=${encodeURIComponent(today)}`),
  addReadingNote: (data: { content: string; book_id?: number; reading_date?: string; from_who?: string }) =>
    request('/v1/reading-notes', { method: 'POST', body: JSON.stringify(data) }),
  deleteBook: (bookId: number) =>
    request(`/v1/books/${bookId}`, { method: 'DELETE' }),
  fetchBookToc: (bookId: number) =>
    request(`/v1/books/${bookId}/toc`),
  exportBook: async (bookId: number, format = 'epub') => {
    const res = await ownerFetch(`${BASE}/v1/books/${bookId}/export?format=${format}`, {});
    if (!res.ok) throw new Error('Export failed');
    return res.blob();
  },
  // thumb：书架封面要缩小图（服务端没装 Pillow 时照样回原图）
  imageUrl: (bookId: number, filename: string, opts?: { thumb?: boolean }) =>
    `${BASE}/v1/book-images/${bookId}/${filename}${opts?.thumb ? '?thumb=1' : ''}`,
  fetchRoomDoor: () => request('/v1/reading-room/door'),
  setRoomDoor: (locked: boolean) =>
    request('/v1/reading-room/door', { method: 'POST', body: JSON.stringify({ locked }) }),
  backupList: async () => {
    const res = await ownerFetch(`${BASE}/v1/coread-backup/list`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: '{}' });
    return res.json();
  },
  backupDelete: async (file: string) => {
    await ownerFetch(`${BASE}/v1/coread-backup/delete`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file }) });
  },
  backupExport: async (settings: Record<string, string>) => {
    const res = await ownerFetch(`${BASE}/v1/coread-backup/export`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings }) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || d.message || `导出失败 ${res.status}`);
    return d;
  },
  backupPreview: async (payload: any) => {
    const res = await ownerFetch(`${BASE}/v1/coread-backup/preview`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `预检失败 ${res.status}`);
    return d;
  },
  backupRestore: async (token: string) => {
    const res = await ownerFetch(`${BASE}/v1/coread-backup/restore`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, confirmed: true }) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `恢复失败 ${res.status}`);
    return d;
  },
};
