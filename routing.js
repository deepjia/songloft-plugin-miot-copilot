const defaults = {
  mode:'observe', wake:'管家', ignore:'请问,问一下', failures:'我还没学会,我还不会,无法回答,我没听懂,没有找到相关设备,没有找到设备,暂时不支持,暂不支持,暂时无法,我不太明白,我还不明白,我还不能,我不知道,我不懂',
  wakeControl:'confirm',fallbackControl:'read',sources:closedPolicy(),overrides:{},
  autoSync:true, cueMode:'all', cueText:'AI 接管中。', fastCue:true, cueMethod:'inherit', search:true, follow:false, tts:true, interrupt:false,
  base:'', model:'', key:'',
  protocol:'responses', effort:'', ha:'http://homeassistant.local', token:'', speakerKey:'', devices:[], read:[], write:[], city:'', bindings:{}
}
const clean = t => String(t||'').trim().replace(/^(你好小爱|小爱同学|小爱)[，,\s]*/,'')
const words = s => String(s||'').split(/[，,\n]/).map(x=>x.trim()).filter(Boolean).sort((a,b)=>b.length-a.length)
const homeRE = /家里|家中|客厅|卧室|阳台|房间|灯|空调|门|窗|风扇|电扇|插座|开关|温度|湿度|传感器|设备|电视|电器|热水器|净化器|浴霸|加湿器|扫地机|电源/
const intentRE = /打开|开启|关闭|关掉|关上|开起来|开一下|关一下|调到|调至|设为|设置成|全部关|都关|都开|开灯|关灯|关了吧|关了$/
// Match known names before checking access so a shorter name cannot shadow
// a native, ambiguous or denied entity. No model call is needed to route.
const spoken=s=>String(s||'').toLowerCase().replace(/[ \t　]/g,'')
const nativeTask=/天气|气温|下雨|闹钟|提醒|倒计时|点歌|音乐|唱歌|放首|讲故事|几点了/
function entityRoute(c,q,list){
  const text=spoken(q), hits=[],readable=new Set(c.read)
  for(const e of list){
    for(const name of new Set([e.name,e.alias,...(e.aliases||[])])){
      const n=spoken(name),room=spoken(e.room)
      if(!n||n===e.id)continue
      const names=room&&!n.startsWith(room)?[room+n,room+'的'+n,n]:[n]
      for(const word of names){
        if(word.length<2||/^(开关|空调|温度|湿度|状态|电量|功率|插座|风扇|电视|灯光|传感器|窗帘|照明|电源|模式|时间|设备|客厅|卧室|厨房|书房|房间)$/.test(word))continue
        const i=text.indexOf(word)
        if(i>=0)hits.push({i,end:i+word.length,e,word})
      }
    }
  }
  const chosen=hits.filter(h=>!hits.some(o=>o.i<=h.i&&o.end>=h.end&&(o.i<h.i||o.end>h.end)))
  const skip=reason=>({kind:'skip',reason,q})
  if(!chosen.length)return skip('未匹配到明确的 HA 实体名称或别名')
  if(chosen.some(h=>chosen.some(o=>h.e.id!==o.e.id&&h.i<o.end&&o.i<h.end)))
    return skip('实体名称有歧义，请加上房间或使用唯一别名')
  let rest=text
  for(const h of chosen)rest=rest.split(h.word).join(' ')
  if(nativeTask.test(rest))return skip('小爱原生能力')
  const targets=[...new Set(chosen.map(h=>h.e.id))]
  if(chosen.some(({e})=>e.native||e.bemfa||e.possibleBemfa))return skip('涉及小米或 Bemfa 设备，优先由小爱处理')
  if(chosen.some(({e})=>e.unclassified||!readable.has(e.id)))return skip('设备来源不明或未授权查询')
  return {kind:'home',explicit:false,q,targets,reason:'命中未接入小米或 Bemfa 的 HA 实体「'+[...new Set(chosen.map(h=>h.word))].join('、')+'」'}
}
function route(c, event, catalog=[], context) {
  let q=clean(event.q), a=String(event.answer||'').trim()
  const skip=reason=>({kind:'skip',reason,q})
  if(!q || q.length>400) return skip('空白或超长')
  if(c.devices.length && !c.devices.includes(event.device)) return skip('音箱未授权')
  if(words(c.ignore).some(w=>q.startsWith(w))) return skip('命中保留前缀，Copilot 不接管')
  if(/^(播放|点播|放一首|来一首|我想听|我要听|下一首|上一首|暂停|停止|音量|继续播放|换一首)/.test(q) ||
     /固定控制|聊天触发词|明确点歌请求|转入聊天|播放成功/.test(event.trace||'')) return skip('智能音箱已接手')
  let failure=''
  const wake=words(c.wake).find(w=>q.startsWith(w))
  if(wake) {
    if(c.mode==='fallback'&&!/^(确认执行|取消(执行)?)[。！!]*$/.test(q.slice(wake.length).replace(/^[，,。\s：:]+/,''))) return skip('仅自动兜底模式会跳过带唤醒词的指令')
    q=q.slice(wake.length).replace(/^[，,。\s：:]+/,'')
    if(!q) return skip('等待具体问题')
  } else {
    if(c.mode==='wake') return skip('未命中唤醒词')
    if(/已[经为帮将开关设调]|成功|部分|有些|完成|好的|正在|操作了|为你|帮你|请确认/.test(a)) return skip('小爱可能已经执行，避免重复操作')
    failure=words(c.failures).find(w=>a.includes(w))
    if(c.mode==='entity'){
      if(/已经|已打开|已关闭|好嘞|打开了|关闭了|关了|开了|离线|未响应|哪一|哪个|确定要/.test(a))
        return skip('小爱可能已处理或正在确认，避免重复操作')
      const hit=entityRoute(c,q,catalog)
      if(hit.targets||(!failure&&!nativeTask.test(q)))return hit
    }
    if(nativeTask.test(q))return skip('小爱原生能力')
    if(!a)return skip('无回答，不能判定失败')
    if(!failure) return skip('小爱的回答没有命中已设置的失败短语')
  }
  const matches=catalog.filter(e=>[e.name,e.alias].some(n=>n&&n.length>1&&q.includes(n)))
  const related=matches.some(e=>e.native||e.bemfa)
  const kind=homeRE.test(q)||matches.length||intentRE.test(q)||context?.kind==='home'?'home':'qa'
  return {kind,q,explicit:!!wake,reason:wake?'指令以唤醒词「'+wake+'」开头':'小爱回答中包含「'+failure+'」'+(related?'，涉及原生设备':''), native:related}
}
function unpack(body) {
  const list=Array.isArray(body.messages)?body.messages:[]
  return list.slice(-16).map(row=>{
    const m=row.message||row, a=m.response?.answer?.[0]||{}
    return {device:String(row.device_id||body.device_id||''), account:String(row.account_id||body.account_id||''),
      speaker:String(row.device_name||body.device_name||''), ts:Number(m.timestamp_ms), id:String(m.request_id||''),
      q:String(a.question||a.intention?.query||''),answer:String(a.content||''),trace:(row.routing_trace||[]).join(' ')}
  }).sort((a,b)=>a.ts-b.ts)
}
