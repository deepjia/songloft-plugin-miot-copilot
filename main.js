let cfg, catalog, logs, secret, seen, stopped=false, timer, busySync=false
const latest=new Map(), queues=new Map()
const put=(name,value)=>songloft.storage.set(name,JSON.stringify(value))
async function get(name,fallback){
  const s=await songloft.storage.get(name)
  return s==null?fallback:typeof s==='string'?JSON.parse(s):s
}
const empty=()=>({list:[],rows:[],time:0,warning:''})
const response=(obj,statusCode=200)=>({statusCode,status:statusCode,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'},body:JSON.stringify(obj)})
async function request(url,token,data,method,label){
  const headers={'Content-Type':'application/json','X-Fetch-Timeout-Ms':label==='模型'?'30000':'12000'}
  if(token)headers.Authorization='Bearer '+token
  let res
  try{res=await fetch(url,{method:method||(data===undefined?'GET':'POST'),headers,body:data===undefined?undefined:JSON.stringify(data),redirect:'error'})}
  catch{throw Error(label+' 连接失败')}
  if(res.status<200||res.status>=300)throw Error(label+' HTTP '+res.status)
  if(method==='DELETE'&&label==='HA')return
  const text=await res.text()
  if(!text)return {}
  try{return JSON.parse(text)}catch{throw Error(label+' 返回格式错误')}
}
async function host(){
  return (await songloft.plugin.getHostUrl()).replace(/\/$/,'').replace(/\/api\/v1$/,'')+'/api/v1/jsplugin/'
}
async function miot(path,data,method){
  const token=cfg.speakerKey||await songloft.plugin.getToken()
  if(!token)throw Error('缺少 Songloft 访问令牌')
  const r=await request(await host()+'miot/'+path,token,data,method,'智能音箱')
  if(r.success===false)throw Error('智能音箱请求失败')
  return r.data??r
}
const hookURL=async()=>await host()+'miot-copilot/incoming?key='+secret
async function hook(action){
  const url=await hookURL(),path='conversation/webhooks'
  const hooks=await miot(path)
  if(!Array.isArray(hooks))throw Error('Webhook 列表读取失败')
  const existing=hooks.filter(h=>h.url===url)
  if(action==='connect'&&!existing.length)await miot(path,{url,name:'智能音箱 Copilot'})
  if(action==='disconnect')for(const h of existing)await miot(path+'?id='+encodeURIComponent(h.id),undefined,'DELETE')
  if(action)return hook()
  const status=await miot('conversation/status')
  return {linked:!!existing.length,others:hooks.length-existing.length,speakers:status.device_count,monitor:status.is_enabled,
    devices:(status.devices||[]).map(x=>({id:x.device_id,name:x.device_name})).filter(x=>x.id)}
}
async function sync(){
  if(busySync)throw Error('正在同步')
  busySync=true
  try{
    const c=cfg,next=await synchronize(c)
    if(cfg!==c)throw Error('设置已更改，请重试')
    if(next.warning&&catalog.rows.length)throw Error(next.warning+'，已保留旧名单')
    if((!next.registry&&catalog.registry)||next.warning)throw Error(next.warning||'注册表读取失败，保留原有名单')
    await put('catalog',next)
    catalog=next
    cfg=materialize(cfg,catalog.list);pending.clear();history.clear()
  }finally{busySync=false}
}
function checkCurrent(c,e){
  if(stopped||cfg!==c||c.mode==='observe'||latest.get(scope(e))!==e||Date.now()-e.ts>90000)throw Error('已取消过期请求')
}
async function record(item){
  logs=[item,...logs].slice(0,60)
  await put('recent',logs)
}
function wantsCue(c,r){
  if(!c.tts||c.mode==='observe'||r.kind==='skip'||c.cueMode==='off'||(r.explicit&&c.cueMode==='fallback'))return false
  return !(r.explicit&&/^(确认执行|取消(执行)?)[。！!]*$/.test(r.q))
}
// Existing installations combined the interrupt and fastCue flags.
function cueMethod(c){
  if(c.cueMethod&&c.cueMethod!=='inherit')return c.cueMethod
  return !c.interrupt?'tts':c.fastCue?'single':'double'
}
// Start the stop command before storage, model I/O or a previous turn's queue.
function beginInterrupt(c,e,r){
  const method=wantsCue(c,r)?cueMethod(c):(c.interrupt?'double':'tts')
  if(stopped||c!==cfg||method==='tts'||!c.tts||c.mode==='observe'||r.kind==='skip')return
  const started=Date.now(),lag=Math.max(0,started-e.ts)
  if(lag>10000)return Promise.resolve('消息超过 10 秒，跳过打断')
  // MIoT /stop performs pause + stop once. /interrupt repeats that pair
  // after 600 ms. Avoid a second stop landing on top of our prompt.
  const fast=method==='single'
  const label=fast?'单轮停止':'双轮打断'
  return miot(fast?'mina/stop':'mina/interrupt',{account_id:e.account,device_id:e.device}).then(
    ()=>'MIoT '+label+'已接受 · 消息延迟 '+lag+' ms · 请求耗时 '+(Date.now()-started)+' ms',
    ()=>label+'请求失败，继续处理本次回答'
  )
}
// MIoT acknowledges dispatch, not playback completion. Allow a short
// speaking window. Do not hold up the model while waiting for the speaker.
async function announce(c,e,r,interrupt){
  if(!wantsCue(c,r))return
  if(interrupt)await interrupt
  if(stopped||c!==cfg||latest.get(scope(e))!==e||Date.now()-e.ts>10000)return
  try{
    const lag=Date.now()-e.ts
    await miot('mina/tts',{account_id:e.account,device_id:e.device,text:c.cueText})
    const units=Array.from(c.cueText.replace(/[，。！、,.!\s]/g,'')).length
    const duration=450+Math.min(6000,units*250)
    await new Promise(resolve=>setTimeout(resolve,duration))
    return '接管提示已发送 · '+(cueMethod(c)==='tts'?'直接 TTS · 未请求停止 · ':'')+'距对话时间 '+Math.max(0,lag)+' ms'
  }catch{
    return (cueMethod(c)==='tts'?'直接 TTS · 未请求停止 · ':'')+'接管提示发送失败，继续回答'
  }
}
async function handle(c,e,decision,interrupt,earlyCue){
  const start=Date.now(), id=scope(e)
  const r=decision||route(c,e,catalog.list,c.follow&&activeContext(e))
  const log={time:start,speaker:e.speaker,q:e.q.slice(0,400),answer:e.answer.slice(0,300),kind:r.kind,reason:r.reason,
    mode:c.mode,calls:0,tools:[],reply:''}
  let cue,answerStarted=false
  const old=pending.get(id)
  pending.delete(id)
  try{
    if(c.mode==='observe'||r.kind==='skip')return
    checkCurrent(c,e)
    const say=(path,text)=>miot('mina/'+path,{account_id:e.account,device_id:e.device,text})
    if(!decision)interrupt=beginInterrupt(c,e,r)
    if(r.explicit&&/^确认执行[。！!]*$/.test(r.q))log.reply=await confirm(c,e,old,log)
    else if(r.explicit&&/^取消(执行)?[。！!]*$/.test(r.q))log.reply='已取消。'
    else {
      cue=earlyCue||announce(c,e,r,interrupt)
      log.reply=await propose(c,e,r,catalog.list,log)
      checkCurrent(c,e)
      if(c.follow&&!pending.has(id)){
        const prev=activeContext(e)
        history.set(id,{time:Date.now(),kind:r.kind,turns:[...(prev?.kind===r.kind?prev.turns:[]),
          {role:'user',content:r.q},{role:'assistant',content:log.reply}].slice(-6)})
      }
    }
    // Do not let MIoT's second stop command race our own speech.
    if(interrupt)log.interruption=await interrupt
    checkCurrent(c,e)
    if(cue)log.cue=await cue
    checkCurrent(c,e)
    if(c.tts){
      answerStarted=true
      await say('tts',log.reply)
      const plan=pending.get(id)
      if(plan&&plan.ts===e.ts)plan.time=Date.now()
    }
  }catch(err){
    pending.delete(id)
    log.error=err instanceof SyntaxError?'参数格式异常':String(err.message).slice(0,120)
    if(cue)log.cue=await cue
    if(log.cue?.startsWith('接管提示已发送')&&!answerStarted){
      try{
        checkCurrent(c,e)
        await miot('mina/tts',{account_id:e.account,device_id:e.device,text:'这次处理遇到了问题，请稍后再试。'})
      }catch{/* Superseded requests must stay silent. */}
    }
  }finally{
    if(interrupt&&!log.interruption)log.interruption=await interrupt
    log.ms=Date.now()-start;await record(log)
  }
}
async function incoming(body){
  let count=0
  const batch=[]
  for(const e of unpack(body)){
    if(!e.device||!e.account||!Number.isFinite(e.ts)||Math.abs(Date.now()-e.ts)>60000||!e.q)continue
    const id=scope(e),key=crypto.md5(id+'|'+(e.id||e.ts+'|'+e.q))
    if(seen.includes(key)||latest.get(id)?.ts>e.ts)continue
    seen=[key,...seen].slice(0,256)
    latest.set(id,e);count++
    batch.push(e)
  }
  if(!count)return {ok:true,count}
  const c=cfg
  const jobs=batch.map(e=>{
    const id=scope(e),r=route(c,e,catalog.list,c.follow&&activeContext(e))
    const interrupt=latest.get(id)===e?beginInterrupt(c,e,r):undefined
    // The previous question may still be waiting on its model. Speak
    // independently, but serialize final answers through the normal queue.
    const early=latest.get(id)===e&&wantsCue(c,r)&&(cueMethod(c)==='tts'||(interrupt&&cueMethod(c)==='single'))
    const earlyCue=early?announce(c,e,r,interrupt):undefined
    return {id,e,r,interrupt,earlyCue}
  })
  await put('seen',seen)
  for(const {id,e,r,interrupt,earlyCue} of jobs){
    const job=(queues.get(id)||Promise.resolve()).then(()=>handle(c,e,r,interrupt,earlyCue)).catch(()=>songloft.log.warn('Copilot 记录失败'))
    queues.set(id,job)
    if(c.mode==='observe')await job
  }
  return {ok:true,count}
}
function publicState(){
  const {key,token,speakerKey,...settings}=cfg
  settings.cueMethod=cueMethod(cfg)
  return {settings,credentials:{key:!!key,token:!!token,speakerKey:!!speakerKey},catalog,logs}
}
async function save(b){
  const next={...cfg}
  for(const k of Object.keys(defaults)){
    if(k==='read'||k==='write'||b[k]===undefined)continue
    if(Array.isArray(defaults[k])){
      if(!Array.isArray(b[k])||b[k].some(x=>typeof x!=='string'))throw Error('设备列表格式错误')
    }else if(typeof b[k]!==typeof defaults[k]||b[k]===null)throw Error('参数类型错误')
    next[k]=typeof b[k]==='string'?b[k].trim():b[k]
  }
  if(!['inherit','tts','single','double'].includes(next.cueMethod))throw Error('无效的接管提示方式')
  if(!['off','all','fallback'].includes(next.cueMode))throw Error('无效的接管提示设置')
  if(next.cueMode!=='off'&&(!next.cueText||Array.from(next.cueText).length>20))throw Error('请填写 1 至 20 字的接管提示')
  checkPolicy(next)
  if(!protocols.includes(next.protocol)||!efforts.includes(next.effort))throw Error('协议或思考强度无效')
  if(!['observe','wake','fallback','both','entity'].includes(next.mode)||!words(next.wake).length)throw Error('检查模式和唤醒词')
  for(const [url,key] of [['base','key'],['ha','token']]){
    next[url]=next[url].replace(/\/+$/,'')
    if(next[url]&&!/^https?:\/\/[\w.\-\[\]:]+(\/[\w./-]*)?$/.test(next[url]))throw Error('请填写 HTTP 或 HTTPS 地址')
    if(cfg[url]!==next[url]&&cfg[key]&&b[key]===undefined)throw Error('地址改变后请重新输入密钥')
  }
  if(next.ha!==cfg.ha){
    next.sources=closedPolicy();next.overrides={};next.bindings={}
    catalog=empty();await put('catalog',catalog)
  }
  const {read,write,...persisted}=next
  await put('settings',persisted)
  cfg=materialize(next,catalog.list);history.clear();pending.clear()
}
globalThis.onInit=async()=>{
  const saved=await get('settings',{})
  catalog=await get('catalog',empty())
  cfg=migrateSettings(saved,catalog.list)
  if(!cfg.ha&&!cfg.token)cfg.ha=defaults.ha
  // Preserve the previous HY4 behavior on upgrades only.
  if(saved.effort===undefined&&/hy4[-.]/i.test(saved.model||''))cfg.effort='no_think'
  logs=await get('recent',[]);seen=await get('seen',[])
  secret=await get('secret','')
  if(!secret){secret=crypto.randomBytes(32).toString('hex');await put('secret',secret)}
  if(!/^[a-f0-9]{64}$/i.test(secret))throw Error('Webhook 初始化失败')
  timer=setInterval(()=>{
    if(cfg.autoSync&&cfg.ha&&cfg.token&&Date.now()-catalog.time>=86400000)sync().catch(()=>songloft.log.warn('Copilot 同步失败'))
  },3600000)
}
globalThis.onDeinit=async()=>{stopped=true;clearInterval(timer);pending.clear();history.clear()}
globalThis.onHTTPRequest=async req=>{
  const path=req.path.replace(/^\/api\//,'/'),post=req.method==='POST'
  try{
    if(path==='/incoming'&&(!post||!secret||!(req.query||'').split('&').includes('key='+secret)))return response({ok:false},403)
    if(!post&&req.method==='GET'&&path==='/status')return response(publicState())
    if(!post&&req.method==='GET'&&path==='/link')return response(await hook())
    if(!post)return response({ok:false},404)
    const raw=req.body
    if(raw?.length>262144)return response({ok:false},413)
    const b=!raw?{}:typeof raw==='string'?JSON.parse(raw):raw instanceof Uint8Array?JSON.parse(Buffer.from(raw).toString('utf8')):raw
    if(path==='/incoming')return response(await incoming(b))
    if(path==='/settings')await save(b)
    else if(path==='/sync')await sync()
    else if(path==='/clear'){logs=[];history.clear();pending.clear();await put('recent',[])}
    else if(path==='/connect'||path==='/disconnect')return response(await hook(path.slice(1)))
    else if(path==='/test'){
      const e={q:String(b.q||''),answer:String(b.answer||''),device:b.device||cfg.devices[0]||'test',account:'test'}
      const wakeWords=words(cfg.wake)
      const missing=b.scenario==='wake'&&!wakeWords.some(w=>clean(e.q).startsWith(w))
      const trial=b.scenario==='entity'
      const r=missing?{kind:'skip',missingWake:true,reason:'这句话开头没有唤醒词「'+wakeWords.join('」或「')+'」'}:route(trial?{...cfg,mode:'entity'}:cfg,e,catalog.list)
      const log={tools:[],calls:0}
      if(!trial&&b.preview&&r.kind!=='skip'&&cfg.mode!=='observe')log.reply=await propose(cfg,e,r,catalog.list,log,true)
      return response({...r,...log,policy:controlPolicy(cfg,r),control:writeIntent(r,cfg)&&cfg.write.some(id=>!r.targets||r.targets.includes(id))&&(cfg.tts||controlPolicy(cfg,r)==='direct')})
    }else return response({ok:false},404)
    return response(publicState())
  }catch(err){return response({ok:false,error:err instanceof SyntaxError?'JSON 格式错误':String(err.message).slice(0,140)},400)}
}
