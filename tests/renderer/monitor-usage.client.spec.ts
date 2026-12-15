import { expect, it } from 'vitest'
import { pollMonitor } from '../../src/renderer/workbench/monitor/poll.ts'
import type { MonitorBridge } from '../../src/renderer/workbench/monitor/model.ts'

it('deduplicates cumulative Codex usage and repeated Claude message usage', async () => {
  const now=Date.parse('2026-12-02T08:00:00Z');const ts=new Date(now-1000).toISOString()
  const codex=[{ type:'session_meta',payload:{ id:'same-session' } },{ timestamp:ts,type:'event_msg',payload:{ type:'token_count',info:{ total_token_usage:{ total_tokens:100 } },rate_limits:{ primary:{ used_percent:20,window_minutes:10080 } } } },{ timestamp:ts,type:'event_msg',payload:{ type:'token_count',info:{ total_token_usage:{ total_tokens:150 } },rate_limits:{ primary:{ used_percent:25,window_minutes:10080 } } } }]
  const claude=[{ type:'assistant',timestamp:ts,message:{ id:'msg-1',usage:{ input_tokens:30,output_tokens:10,cache_read_input_tokens:4 } } },{ type:'assistant',timestamp:ts,message:{ id:'msg-1',usage:{ input_tokens:30,output_tokens:10,cache_read_input_tokens:4 } } }]
  const texts={ '/codex':codex.map(value=>JSON.stringify(value)).join('\n')+'\n','/claude':claude.map(value=>JSON.stringify(value)).join('\n')+'\n' }
  const bridge:MonitorBridge={ usage:async()=>null,files:async()=>[{ path:'/codex',product:'codex',identity:'c',stamp:'1',size:texts['/codex'].length },{ path:'/claude',product:'claude',identity:'a',stamp:'1',size:texts['/claude'].length }],read:async(path,offset)=>{const text=texts[path as keyof typeof texts].slice(offset);return{ data: Buffer.from(text),version: String(texts[path as keyof typeof texts].length), size:texts[path as keyof typeof texts].length,bytes:text.length }},readText:async()=>null,subscribe:()=>()=>{} }
  const snapshot=await pollMonitor(bridge,new Map(),now)
  expect(snapshot.usage?.codex?.tokens).toBe(150)
  expect(snapshot.usage?.codex?.quotas?.[0]).toMatchObject({ usedPercent:25,windowMinutes:10080 })
  expect(snapshot.usage?.codex?.quotas).toHaveLength(1)
  // Today's log count stays apart from the widget's thirty-day total, and says which local day it is for.
  const day=new Date(now)
  expect(snapshot.usage?.claude).toEqual({ todayTokens:44,todayKey:`${day.getFullYear()}-${String(day.getMonth()+1).padStart(2,'0')}-${String(day.getDate()).padStart(2,'0')}` })
})
