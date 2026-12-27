'use strict'
const $=id=>document.getElementById(id)
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';')
const kinds={skip:'不接管',home:'通过 HA 处理设备问题',qa:'交给大模型回答'}
const modes={entity:'智能接管 · HA 实体匹配',observe:'观察模式',wake:'仅唤醒词',both:'唤醒词 + 自动兜底',fallback:'仅自动兜底'}
let state,link,timeout,dirty=false
function notice(text){clearTimeout(timeout);$('notice').textContent=text;timeout=setTimeout(()=>$('notice').textContent='',5000)}
function tab(id){
  document.querySelectorAll('section').forEach(s=>s.hidden=s.id!==id)
  document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('active',b.dataset.tab===id))
  if(id==='lab')showLab(null)
  window.scrollTo(0,0)
}
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>tab(b.dataset.tab))
tab('overview')
async function api(path,body){
  const sdk=window.SongloftPlugin
  let v
  if(body&&sdk?.apiPost)v=await sdk.apiPost(path,body)
  else if(!body&&sdk?.apiGet)v=await sdk.apiGet(path)
  else{
    const base=location.pathname.match(/^(.*\/api\/v1\/jsplugin\/[^/]+)/)?.[1]||'/api/v1/jsplugin/miot-copilot'
    const token=sdk?.getAuthToken?.()
    const res=await fetch(base+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)})
    v=await res.json()
  }
  if(v?.success===true)v=v.data
  if(!v||v.error||v.ok===false||v.success===false)throw Error(v?.error||'请重新打开插件')
  return v
}
function task(btn,fn){
  btn.onclick=async()=>{btn.disabled=true;try{await fn()}catch(e){notice(e.message)}finally{btn.disabled=false;updatePreview()}}
}
function updatePreview(){
  const disabled=state?.settings.mode==='observe'
  $('preview').disabled=disabled
  $('previewNote').textContent=disabled?'预览已关闭。观察模式只测试规则，避免向模型发送对话。切换到其他工作模式并保存后，真实音箱也会按该模式接管。':'模型预览会发送测试问题，可能产生费用并读取授权设备状态，不会控制设备或播报。'
}
function showLink(v){
  link=v
  const monitor=v.monitor===true?'监听已开启':v.monitor===false?'监听已关闭':'监听状态未知'
  $('link').textContent=$('health').textContent=v.error||('Webhook '+(v.linked?'已连接':'未连接')+'  ·  '+monitor+'  ·  '+v.speakers+' 台音箱'+(v.others?'  ·  另有 '+v.others+' 个 Webhook':''))
  $('linkHint').textContent=v.error?'请确认「智能音箱」已启用，并检查授权后刷新。':
    v.monitor===false?'请先在「智能音箱」开启对话监听，再刷新本页。':
    v.speakers===0?'请在「智能音箱」的「设备设置」中勾选音箱，再刷新本页。':
    !v.linked?'请在下方连接 Webhook，让 Copilot 收到对话。':
    '对小爱说「现在几点了」，再刷新「概览」检查转发。'
  $('connect').textContent=v.linked?'断开 Copilot':'连接 Webhook'
  $('speakers').innerHTML=v.devices?.length?'<p>选择允许接管的音箱，不选表示全部。</p>'+v.devices.map(x=>'<label class="toggle">'+esc(x.name||x.id)+'<input type="checkbox" data-id="'+esc(x.id)+'" '+(state.settings.devices.includes(x.id)?'checked':'')+'></label>').join(''):''
}
function render(v){
  state=v;dirty=false
  const {settings:c,logs,catalog:d}=v
  for(const [k,val] of Object.entries(c))if($(k)){
    if(typeof val==='boolean')$(k).checked=val
    else $(k).value=val
  }
  for(const [k,val] of Object.entries(v.credentials)){$(k).value='';$(k).placeholder=val?'已配置 · 留空保留':'未配置'}
  $('modeTitle').textContent=modes[c.mode]
  refreshHelp();showLab(labType)
  $('subtitle').textContent=modeInfo[c.mode]
  $('stats').innerHTML=[[logs.length,'近期对话'],[logs.filter(x=>x.kind!=='skip').length,'符合接管'],[logs.reduce((a,x)=>a+x.calls,0),'模型请求']].map(([n,l])=>'<div><b>'+n+'</b><small>'+l+'</small></div>').join('')
  $('logs').innerHTML=logs.map(x=>'<details><summary><small>'+esc(new Date(x.time).toLocaleString())+' · '+esc(x.speaker)+' · '+modes[x.mode]+'</small>'+esc(x.q)+'<br><span>'+(x.mode==='observe'&&x.kind!=='skip'?'只记录，未接管。若启用，将':'')+kinds[x.kind]+' · '+esc(x.reason)+'</span></summary><p>'+esc(['小爱回答 · '+(x.answer||'无'),x.reply&&'Copilot · '+x.reply,x.error,x.interruption,x.cue,...x.tools,x.calls+' 次模型请求 · '+x.ms+' ms'].filter(Boolean).join('\n'))+'</p></details>').join('')||'<article>暂无记录<p>接入后，对音箱说一句话，在这里刷新查看判断依据。仅在本机保留最近 60 条。</p></article>'
  $('summary').textContent=d.time?d.list.length+' 个实体 · '+d.rows.length+' 个 Bemfa 选项 · '+c.read.length+' 个可查 · '+c.write.length+' 个可控':'尚未同步，请先配置 HA 连接。'
  $('warning').textContent=[d.warning,d.time&&'上次同步 '+new Date(d.time).toLocaleString(),d.time&&!d.registry&&'注册表不可用，无法核实米家来源。'].filter(Boolean).join(' · ')
  $('topics').innerHTML=d.rows.map((r,i)=>'<div class="row"><div>'+esc(r.label)+'<small>'+esc(r.method+' '+r.id)+'</small></div>'+(['待确认','手动','名称推测'].includes(r.method)?'<select data-bind="'+i+'"><option value="">自动匹配</option>'+d.list.map(e=>'<option value="'+esc(e.id)+'" '+(c.bindings[r.value]===e.id?'selected':'')+'>'+esc(e.name+' '+e.id)+'</option>').join('')+'</select>':'')+'</div>').join('')
  if(link)showLink(link)
  entities();updatePreview()
}
const accessLabels={deny:'排除',read:'仅查询',write:'允许控制'}
const sourceNames={native:'米家集成',bemfa:'Bemfa Cloud',other:'其他 HA 设备'}
const controlsText={read:'仅查询',confirm:'确认后执行',direct:'直接执行'}
const options=(current,allow=true)=>accessLevels.filter(level=>allow||level!=='write').map(level=>'<option value="'+level+'" '+(current===level?'selected':'')+'>'+accessLabels[level]+'</option>').join('')
let limit=40
function filtered(){
  const c=state.settings,src=$('source').value,term=$('filter').value.trim().toLowerCase()
  return state.catalog.list.filter(e=>{
    const level=entityAccess(c,e)
    const hit=!src|| (src==='exceptions'?!!c.overrides[e.id]:src==='read'?level!=='deny':src==='write'||src==='deny'?level===src:src==='bemfa'?!!e.bemfa:sourceGroup(e)===src)
    return hit&&[e.id,e.room,e.name,e.alias,...(e.aliases||[])].join(' ').toLowerCase().includes(term)
  })
}
function entities(){
  const c=state.settings,all=state.catalog.list,items=filtered(),effective=materialize(c,all)
  $('rules').innerHTML=Object.entries(sourceNames).map(([key,name])=>'<label class="row">'+name+' · '+all.filter(e=>sourceGroup(e)===key).length+'<select aria-label="'+name+'" data-group="'+key+'">'+options(c.sources[key])+'</select></label>').join('')
  const exceptions=Object.keys(c.overrides).length
  $('counts').textContent=effective.read.length+' 可查 · 其中 '+effective.write.length+' 可控 · '+(all.length-effective.read.length)+' 排除 · '+exceptions+' 条例外'
  $('matches').textContent='匹配 '+items.length+' 个实体'
  $('resetOverrides').disabled=!exceptions
  $('more').hidden=items.length<=limit
  $('entities').innerHTML=items.slice(0,limit).map(e=>{
    const v=c.overrides[e.id],level=entityAccess(c,e)
    return '<div class="row"><div>'+esc([e.room,e.name].filter(Boolean).join(' · '))+'<small>'+esc(e.id)+'</small><small>'+esc([sourceNames[sourceGroup(e)],e.bemfa&&'Bemfa '+e.bemfa,e.unclassified&&'来源未知',e.canWrite&&!controllable(e)&&'敏感设备',v&&'例外',accessLabels[level]].filter(Boolean).join(' · '))+'</small></div><select aria-label="'+esc(e.name)+'" data-id="'+esc(e.id)+'"><option value="">跟随默认</option>'+options(v,controllable(e))+'</select></div>'
  }).join('')
}
function editPolicy(){dirty=true;entities()}
$('rules').onchange=e=>{state.settings.sources[e.target.dataset.group]=e.target.value;editPolicy()}
$('entities').onchange=e=>{
  const id=e.target.dataset.id
  if(e.target.value)state.settings.overrides[id]=e.target.value
  else delete state.settings.overrides[id]
  editPolicy()
}
for(const [id,v] of Object.entries({allRead:'read',allWrite:'write',allDeny:'deny'}))$(id).onclick=()=>{
  for(const k of Object.keys(sourceNames))state.settings.sources[k]=v
  editPolicy();notice('已修改默认权限，单个例外保留。保存后生效。')
}
$('resetOverrides').onclick=()=>{
  if(confirm('删除所有单个设备例外？这些设备将改为跟随来源默认权限。')){state.settings.overrides={};editPolicy()}
}
$('more').onclick=()=>{limit+=40;entities()}
$('topics').onchange=e=>{state.settings.bindings[state.catalog.rows[e.target.dataset.bind].value]=e.target.value;dirty=true;notice('保存设备权限后，重新同步以应用匹配')}
$('filter').oninput=$('source').onchange=()=>{limit=40;entities()}
document.querySelectorAll('#services,#routing,#home').forEach(s=>s.addEventListener('input',e=>{if(!['filter','source'].includes(e.target.id))dirty=true}))
async function refresh(){
  if(dirty&&!confirm('刷新会丢弃未保存的更改，继续吗？'))return
  render(await api('/status'))
  try{showLink(await api('/link'))}catch(e){showLink({error:e.message})}
}
task($('refresh'),refresh)
task($('connect'),async()=>{showLink(await api(link?.linked?'/disconnect':'/connect',{}));notice('已更新连接')})
task($('sync'),async()=>{if(dirty)throw Error('请先保存设置');notice('正在读取 HA 和 Bemfa 名单…');render(await api('/sync',{}));notice('同步完成')})
task($('clear'),async()=>{if(dirty)throw Error('请先保存设置');if(confirm('清空本机对话记录及待确认操作？'))render(await api('/clear',{}))})
for(const btn of document.querySelectorAll('.save'))task(btn,async()=>{
  const c={...state.settings}
  for(const k of Object.keys(c))if($(k))c[k]=typeof c[k]==='boolean'?$(k).checked:$(k).value
  for(const k of Object.keys(state.credentials))if($(k).value)c[k]=$(k).value==='-'?'':$(k).value
  if(link?.devices?.length)c.devices=[...document.querySelectorAll('#speakers input:checked')].map(x=>x.dataset.id)
  if(c.mode!=='observe'&&state.settings.mode==='observe'&&!confirm('离开观察模式后可能调用付费模型并通过音箱播报。确认启用？'))return
  const rights=materialize(c,state.catalog.list)
  if(c.ha!==state.settings.ha&&state.catalog.list.length&&!confirm('更换 HA 地址将重置默认权限和全部例外，确定继续？'))return
  const direct=[c.wakeControl,c.fallbackControl].includes('direct')
  const increase=rights.write.some(id=>!state.settings.write.includes(id))||rights.read.some(id=>!state.settings.read.includes(id))
  if((increase||direct)&&!confirm('保存后可查询 '+rights.read.length+' 个实体，其中 '+rights.write.length+' 个可控制。'+(direct?'已选择直接执行，相关语音指令无需再次确认。':'')+'请核对设备范围和控制策略。'))return
  render(await api('/settings',c));notice('已保存所有页面的设置')
})
const modeInfo={
  entity:'保留唤醒词和自动兜底。说出已授权且未接入小米或 Bemfa 的设备名称时，直接交给大语言模型，按自动兜底策略处理。',

  observe:'只记录对话，模拟唤醒词和自动兜底两种判断。不会调用模型、播报或操作设备。',
  wake:'只有你先说指定唤醒词时才接管。小爱回答不了的普通问题也不会转给模型。',
  fallback:'仅在小爱明确表示不会处理时尝试回答。普通唤醒指令会跳过，确认或取消待执行计划除外。',
  both:'说唤醒词可以直接提问或申请控制。其他问题先交给小爱，明确失败后按兜底策略处理。'
}
function refreshHelp(){
  $('cueField').hidden=$('cueMode').value==='off'
  $('cueMethodField').hidden=$('cueField').hidden||!$('tts').checked
  $('cueMethodNote').textContent={
    tts:'直接调用智能音箱的 TTS，不发送暂停或停止命令。能否盖过小爱取决于音箱。如果两段声音重叠，请切回单轮打断。',
    single:'先暂停、停止一次，再发提示语。适合直接播报无法打断小爱的音箱。',
    double:'等待两轮暂停和停止后再发提示语，耗时较长。'
  }[$('cueMethod').value]
  const m=$('mode').value,w=$('wake').value.split(/[,，]/)[0].trim()||'管家'
  const ex={entity:'先在设备页同步，再到调试页测试设备名称。',observe:'可以先查看「概览」，看看哪些话会触发接管。',wake:'试着说「'+w+'，家里哪些灯开着？」',fallback:'例如你问「哪些窗户没关」，小爱回答「这个我还不会」。',both:'需要控制时先说「'+w+'」，控制方式由下方策略决定。'}
  $('modeHelp').textContent=modeInfo[m]+' '+ex[m]

  $('confirmPhrase').textContent=w+'，确认执行'
  const note='主动唤醒 · '+controlsText[$('wakeControl').value]+(m==='entity'?'　自动兜底与实体匹配 · ':'　自动兜底 · ')+controlsText[$('fallbackControl').value]
  $('controlNote').textContent=note+(!$('tts').checked&&[$('wakeControl').value,$('fallbackControl').value].includes('confirm')?'。播报已关，无法发起语音确认。':'')
  $('policySummary').textContent=note+'。可在「接管」页调整。'
  const chat=$('protocol').value==='chat_completions'
  $('protocolNote').textContent=chat?'请求 /chat/completions，联网使用 web_search_options，部分供应商不支持。':'请求 /responses，联网使用 web_search 工具。'
  $('effortNote').textContent=($('effort').value?'将发送 '+(chat?'reasoning_effort':'reasoning.effort')+' = '+$('effort').value+'。':'不传推理参数，由服务商决定。')+
    (/hy4[-.]flash/i.test($('model').value)?(chat?' 腾讯 HY4 Flash 的 Chat 推理档位为 high、no_think。':' 腾讯 HY4 Flash 默认 high。Responses 支持 none 或 no_think 关闭思考。'):' 请按模型支持的档位选择。')
}
for(const id of ['mode','wake','tts','cueMode','cueMethod','interrupt','wakeControl','fallbackControl','protocol','effort','model'])$(id).addEventListener('input',refreshHelp)
let labType=null, simulation=0
function resetResult(){
  simulation++
  $('result').textContent=''
  for(const b of document.querySelectorAll('[data-reply]'))b.setAttribute('aria-pressed','false')
}
function showLab(type){
  resetResult()
  labType=type
  const trial=type==='entityTrial'
  $('entityPanel').hidden=!trial
  $('preview').hidden=$('previewNote').hidden=trial
  updatePreview()
  $('labMenu').hidden=!!type
  $('labDetail').hidden=!type
  if(!type)return
  const manual=type==='manual',c=state.settings
  $('labTitle').textContent=trial?'测试智能接管':manual?'测试唤醒词':'测试小爱兜底'
  $('labMode').textContent=trial?'仅模拟智能接管，当前模式未改变':'已保存的工作模式 · '+modes[c.mode]
  $('wakePanel').hidden=!manual
  $('fallbackPanel').hidden=manual||trial
  const w=c.wake.split(/[,，]/)[0].trim()
  if(!$('wakeQ').value)$('wakeQ').value=w+'，家里哪些窗户没关'
  $('qTip').textContent='当前唤醒词为「'+c.wake+'」。无需等待小爱回答。'
}
for(const id of ['manual','auto','entityTrial','backLab'])$(id).onclick=()=>{
  if(!state)return notice('尚未载入设置，请刷新')
  showLab(id==='backLab'?null:id)
  window.scrollTo(0,0)
}
function explain(v,preview){
  const c=state.settings,obs=c.mode==='observe',skip=v.kind==='skip'
  if(v.missingWake){
    const w=c.wake.split(/[,，]/).map(x=>x.trim()).find(Boolean)
    const sample=w+'，'+$('wakeQ').value.trim().replace(/^(你好小爱|小爱同学|小爱)[，,\s]*/,'')
    $('result').innerHTML='<article><strong>没有叫到 Copilot</strong><p>'+esc(v.reason)+'。主动唤醒不需要小爱先回答。</p><p>试试说「'+esc(sample)+'」</p><button id="addWake">加上唤醒词再模拟</button></article>'
    $('addWake').onclick=()=>{$('wakeQ').value=sample;simulate().catch(e=>notice(e.message))}
    return
  }
  const headline=v.targets?'匹配成功 · 智能接管会调用大语言模型':skip?'不接管':obs?'观察模式下，Copilot 只记录，不会回答。':v.explicit?'会响应唤醒词':'会尝试替小爱补答'
  const why=v.targets?v.reason+'。无需命中失败短语。':v.explicit?v.reason+'。无需等小爱回答。':skip?v.reason+'。':v.reason+'，因此判断小爱没能处理这句话。'
  let action
  if(skip)action='Copilot 不会调用模型、查询 HA 或操作设备。'
  else if(v.kind==='home'){
    action='这句话涉及家庭设备。'+(v.control?(v.policy==='direct'?'允许直接执行已授权操作，无需再次确认。':'可以生成控制清单，需你再次确认才执行。'):'需要向 Home Assistant 查询设备状态，不会控制设备。')
    if(!c.read.length)action+=' 目前没有授权任何设备，无法查询实际状态。'
    else action+=' 当前策略为「'+controlsText[v.policy]+'」。'
  }else action='这是普通问题，可以交给大模型回答，无需访问家庭设备。'
  const next=labType==='entityTrial'?(c.mode!=='entity'&&!skip?'如需启用，请在接管页选择「智能接管」并保存。':''):obs&&!skip?(v.explicit?'要让它实际回答，可选择「仅唤醒词」或「唤醒词 + 自动兜底」。':'要让它实际补答，可选择「仅自动兜底」或「唤醒词 + 自动兜底」。'):''
  const fields=[['判断依据',why],['处理方式',action],['如何启用',next],['工具',v.tools.join('、')],['模型预览',v.reply]]
  $('result').innerHTML='<article><small>'+(preview?'模型预览':'本地模拟 · 未查询设备或执行操作')+'</small><strong>'+headline+'</strong>'+
    fields.filter(([,value])=>value).map(([label,value])=>'<p><b>'+label+'</b>　'+esc(value)+'</p>').join('')+'</article>'
}
async function simulate(preview=false){
  const id=++simulation,manual=labType==='manual'
  const trial=labType==='entityTrial'
  const q=$(trial?'entityQ':manual?'wakeQ':'q').value.trim()
  if(!q)throw Error('请输入你说的话')
  $('result').textContent=preview?'正在请求模型…':'正在判断…'
  try{
    const v=await api('/test',{q,scenario:trial?'entity':manual?'wake':'fallback',answer:trial||manual?'':$('answer').value,preview})
    if(id!==simulation)return
    explain(v,preview)
    $('result').scrollIntoView({block:'nearest'})
  }catch(err){
    if(id===simulation)$('result').textContent='测试未完成。'+err.message
  }
}
for(const b of document.querySelectorAll('[data-reply]'))b.onclick=()=>{
  resetResult()
  $('answer').value=b.dataset.reply
  b.setAttribute('aria-pressed','true')
  simulate().catch(e=>notice(e.message))
}
for(const id of ['q','answer','wakeQ','entityQ'])$(id).oninput=resetResult
task($('test'),()=>simulate())
task($('preview'),()=>simulate(true))
refresh().catch(e=>notice(e.message))
