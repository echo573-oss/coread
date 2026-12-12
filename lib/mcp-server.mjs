import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { tools, handleTool, readingTools } from './mcp-tools.mjs';
import { runAs, AI } from './identity.mjs';

const READ = new Set(['continue_reading','search_study','get_shelf_notes','list_books','read_book','list_comments','get_toc','get_reading_stats','get_recent_activity','get_bookmark','get_shelves','pending_notes','peek_note','get_thread','reading_journal','discussion_invites']);
const PERSONAL = new Set([...readingTools.map(t=>t.name),'get_shelf_notes','add_highlight','write_highlight_note','finish_reading','get_bookmark','record_read_range','record_read_ranges','get_shelves','shelf_action','import_book','pending_notes','peek_note','set_note_visibility','add_comment','delete_comment','add_reading_note','reading_journal','prepare_clip','save_clip','discussion_invites','invite_discussion','dismiss_invite']);

export function validateTool(name,args){
  const tool=tools.find(t=>t.name===name);
  if(!tool)throw Error('Unknown tool');
  function field(prop,key){
    if(prop.enum)return z.enum(prop.enum);
    if(prop.type==='number')return z.number().int().min(prop.minimum??(key==='paragraph_idx'?0:1)).max(key==='limit'?100:Number.MAX_SAFE_INTEGER);
    if(prop.type==='boolean')return z.boolean();
    if(prop.type==='array')return z.array(z.strictObject(Object.fromEntries(Object.entries(prop.items.properties)
      .map(([name,schema])=>[name,field(schema,name)])))).min(prop.minItems).max(prop.maxItems);
    return z.string().max(prop.maxLength??(key==='data'?35000000:20000));
  }
  const shape={};
  for(const [key,prop] of Object.entries(tool.inputSchema.properties||{})){
    const validator=field(prop,key);
    shape[key]=(tool.inputSchema.required||[]).includes(key)?validator:validator.optional();
  }
  return z.strictObject(shape).parse(args);
}
export function createMcpServer(identity=AI){
  const server=new Server({name:'zhilan-coread',version:'0.2.0'}, {capabilities:{tools:{}},
    instructions:'共读室：用 get_recent_activity 查最近记录。私人批注只向作者可见；共读笔记按进度解锁，peek_note 不改变进度。优先 open_book、continue_reading 取原文，confirm_reading 只确认实际读过的范围；获取原文或显示页不会登记阅读；update_progress 只保存书签。绑定人物后，使用原文段落及 UTF-16 偏移，不以页码保存个人书签。'});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:tools.filter(t=>identity.reader || !PERSONAL.has(t.name)).map(t=>({...t,inputSchema:{...t.inputSchema,additionalProperties:false},
    annotations:{readOnlyHint:READ.has(t.name),destructiveHint:t.name==='delete_comment',openWorldHint:false},
    _meta:{securitySchemes:[{type:'oauth2',scopes:READ.has(t.name)?['reading:read']:readingTools.includes(t)?['reading:read','reading:write']:['reading:write']}]}}))}));
  server.setRequestHandler(CallToolRequestSchema,async req=>{
    try{
      const args=validateTool(req.params.name,req.params.arguments||{});
      const read=READ.has(req.params.name);
      if(readingTools.some(t=>t.name===req.params.name)&&(!identity.reader||!identity.scopes.includes('reading:read')))
        return {isError:true,content:[{type:'text',text:'Bound reader and read scope required'}]};
      if(!identity.scopes.includes(read?'reading:read':'reading:write'))return {isError:true,content:[{type:'text',text:'Insufficient scope'}]};
      const value=await runAs(identity,()=>handleTool(req.params.name,args));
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
