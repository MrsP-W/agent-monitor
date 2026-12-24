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

it.each([
  ['另一种额度不顶掉主额度，用量总数照记', 'codex_other', 95],
  ['写明是主额度的照常更新', 'codex', 0],
  ['旧记录不写是哪一种，照常更新', undefined, 0],
])('Codex 分开计量的额度：%s', async (_, limit_id, used) => {
  const now = Date.parse('2026-12-02T08:00:00Z')
  const row = (ago: number, tokens: number, limits: object) => JSON.stringify({ timestamp: new Date(now - ago).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { total_tokens: tokens } }, rate_limits: limits } }) + '\n'
  const data = Buffer.from(JSON.stringify({ type: 'session_meta', payload: { id: 'demo' } }) + '\n'
    + row(2000, 100, { limit_id: 'codex', primary: { used_percent: 95 } }) + row(1000, 150, { limit_id, primary: { used_percent: 0 } }))
  const { usage } = await pollMonitor({ files: async () => [{ path: '/codex', product: 'codex', identity: 'c', stamp: '1', size: data.length }],
    read: async () => ({ data, bytes: data.length, size: data.length, version: '1' }), readText: async () => null }, new Map(), now)
  expect(usage?.codex?.quotas?.map(item => item.usedPercent)).toEqual([used])
  expect(usage?.codex?.tokens).toBe(150)
})
