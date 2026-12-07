import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { tools, handleTool } from './mcp-tools.mjs';
import { runAs, AI } from './identity.mjs';

const READ = new Set(['list_books','read_book','list_comments','get_toc','get_reading_stats','get_recent_activity','get_bookmark','get_shelves','pending_notes','peek_note','get_thread']);
const PERSONAL = new Set(['get_bookmark','record_read_range','get_shelves','shelf_action','import_book','pending_notes','peek_note','set_note_visibility','add_comment','delete_comment','add_reading_note']);

export function validateTool(name,args){
  const tool=tools.find(t=>t.name===name);
  if(!tool)throw Error('Unknown tool');
  const shape={};
  for(const [key,prop] of Object.entries(tool.inputSchema.properties||{})){
    let validator=prop.type==='number'?z.number().int().min(prop.minimum ?? (key==='paragraph_idx'?0:1)).max(key==='limit'?100:Number.MAX_SAFE_INTEGER)
      : prop.type==='boolean' ? z.boolean() : z.string().max(key==='data'?35000000:20000);
    if(prop.enum)validator=z.enum(prop.enum);
    if(!(tool.inputSchema.required||[]).includes(key))validator=validator.optional();
    shape[key]=validator;
  }
  return z.strictObject(shape).parse(args);
}
export function createMcpServer(identity=AI){
  const server=new Server({name:'zhilan-coread',version:'0.2.0'}, {capabilities:{tools:{}},
    instructions:'共读室：用 get_recent_activity 查最近记录。私人批注只向作者可见；共读笔记按进度解锁，peek_note 不改变进度。读取书页会记录阅读日志；update_progress 只保存书签。绑定人物后，使用原文段落及 UTF-16 偏移，不以页码保存个人书签。'});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:tools.filter(t=>identity.reader || !PERSONAL.has(t.name)).map(t=>({...t,inputSchema:{...t.inputSchema,additionalProperties:false},
    annotations:{readOnlyHint:['list_books','list_comments','get_toc','get_reading_stats','get_recent_activity','get_bookmark','get_shelves','pending_notes','peek_note','get_thread'].includes(t.name),destructiveHint:t.name==='delete_comment',openWorldHint:false},
    _meta:{securitySchemes:[{type:'oauth2',scopes:[READ.has(t.name)?'reading:read':'reading:write']}]}}))}));
  server.setRequestHandler(CallToolRequestSchema,async req=>{
    try{
      const args=validateTool(req.params.name,req.params.arguments||{});
      const read=READ.has(req.params.name);
      if(!identity.scopes.includes(read?'reading:read':'reading:write'))return {isError:true,content:[{type:'text',text:'Insufficient scope'}]};
      const value=runAs(identity,()=>handleTool(req.params.name,args));
      return {content:[{type:'text',text:JSON.stringify(value)}],...(value?.error || value?.ok===false?{isError:true}:{})};
    }catch(error){return {isError:true,content:[{type:'text',text:error instanceof z.ZodError?'Invalid tool arguments':error.status?error.message:'Tool request failed'}]};}
  });
  return server;
}
export async function handleMcp(req,res,identity){
  const server=createMcpServer(identity);
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  res.on('close',()=>{void server.close().catch(()=>{});});
  await server.connect(transport);
  await transport.handleRequest(req,res,req.body);
}
