// No server, credentials, paid requests or real devices.
const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict')
const {test}=require('node:test'),crypto=require('node:crypto')
const scripts=['policy','routing','home','protocol','agent','main'].map(k=>fs.readFileSync(__dirname+'/'+k+'.js','utf8')).join('\n')
function runtime(net=async()=>{throw Error('Unexpected network')}){
  const data=new Map()
  const ctx=vm.createContext({Buffer,setTimeout:fn=>queueMicrotask(fn),clearInterval,setInterval:()=>0,Date,crypto:{md5:x=>crypto.createHash('md5').update(x).digest('hex'),randomBytes:crypto.randomBytes},
    songloft:{storage:{get:k=>data.get(k),set:(k,v)=>data.set(k,v)},log:{warn:console.warn}},fetch:net})
  vm.runInContext(scripts+'\nObject.assign(globalThis,{defaults,route,topics,joinCatalog,validatePlan,writeIntent,propose,confirm,pending,scope,save,publicState,activeContext,handle})',ctx)
  ctx.run=s=>vm.runInContext(s,ctx)
  ctx.run("Object.assign(defaults,{base:'https://example.invalid/v1',model:'hy4-flash'})")
  return ctx
}
const c=runtime()
const route=(q,answer='',cfg={})=>c.route({...c.defaults,...cfg},{q,answer})
for(const [q,a,kind] of [
  ['管家，哪些窗户没关','','home'],['小爱同学，请问今天新闻','我还不会','skip'],
  ['打开卧室灯','已打开','skip'],['给我讲讲科学','我还不会','qa'],
  ['打开灯','部分设备没有找到设备','skip'],['天气如何','我还不会','skip'],
  ['播放一首歌','我还不会','skip'],['开灯','','skip'],['管家猫是什么动物','','qa'],
  ['空调开了吗','无法回答','home']
])test(q+' / '+a,()=>assert.equal(route(q,a).kind,kind))
test('modes and source',()=>{
  assert.equal(route('管家开灯','',{mode:'fallback'}).kind,'skip')
  assert.equal(route('开灯','我还不会',{mode:'wake'}).kind,'skip')
  assert.equal(route('管家开灯','',{devices:['other']}).kind,'skip')
  assert.equal(c.route(c.defaults,{q:'打开主卧灯',answer:'我还不会'},[{name:'主卧灯',bemfa:'Topic'}]).native,true)
})
test('absence of explicit authorization always blocks control',()=>{
  for(const [q,a] of [['打开灯','我还不会'],['管家不要打开灯'],['管家灯打开了吗'],['管家，哪些灯打开了']])assert.equal(c.writeIntent(route(q,a)),false)
  assert.equal(c.writeIntent(route('管家，关闭客厅灯')),true)
})
test('Bemfa match by registry, duplicate names are never guessed',()=>{
  const reg=[{entity_id:'light.one',unique_id:'abc',platform:'xiaomi_home'}]
  const key='ha'+c.crypto.md5('light:xiaomi_home:abc').slice(0,12)+'002'
  const d=c.joinCatalog(['one','two'].map(x=>({entity_id:'light.'+x,attributes:{friendly_name:'灯'}})),{reg,areas:[],devices:[]},[{value:key,label:'别名'},{value:'haother002',label:'灯'}],{})
  assert.equal(d.rows[0].id,'light.one');assert.equal(d.rows[1].id,'');assert.equal(d.list[0].native,true)
})
function json(obj){return {status:200,text:async()=>JSON.stringify(obj)}}
test('abort own Bemfa flow even when schema changes',async()=>{
  let deleted=false
  const x=runtime(async(url,opt)=>{
    if(url.endsWith('entry'))return json([{domain:'bemfa_cloud',state:'loaded',entry_id:'e'}])
    if(url.endsWith('/flow'))return json({flow_id:'test'})
    deleted=url.endsWith('/flow/test')&&opt.method==='DELETE';return json({})
  })
  await assert.rejects(x.topics({ha:'http://ha',token:'test'}));assert.ok(deleted)
})
test('unauthorized, duplicated, stale and observation webhook',async()=>{
  let calls=0
  const x=runtime(async()=>{calls++})
  await x.onInit()
  const send=(ts,query)=>x.onHTTPRequest({method:'POST',path:'/incoming',query,body:{account_id:'a',device_id:'b',messages:[{message:{timestamp_ms:ts,response:{answer:[{question:'管家打开灯'}]}}}]}})
  const key='key='+x.run('secret'),now=Date.now()
  assert.equal((await send(now,'')).statusCode,403)
  for(const [t,count] of [[now,1],[now,0],[now-61000,0]])assert.equal(JSON.parse((await send(t,key)).body).count,count)
  assert.equal(calls,0);assert.equal(x.publicState().logs.length,1)
  assert.equal(x.publicState().settings.token,undefined)
})
test('block switch, duplicate, unsafe or unobserved targets before first write',()=>{
  const id='light.foo',p={id,action:'turn_off'},cfg={read:[id],write:[id]},r=route('管家关灯'),m=new Map([[id,{state:'on'}]])
  for(const bad of [[p,p],[{id:'lock.foo',action:'open'}],[{...p,action:'toggle'}],[{...p,id:'light.bar'}]])assert.throws(()=>c.validatePlan(cfg,r,bad,m))
  assert.throws(()=>c.validatePlan(cfg,r,[p],new Map()))
  assert.equal(c.validatePlan(cfg,r,[p],m).length,1)
})
test('Responses read, propose, confirm, state check, one-time write',async()=>{
  const id='light.foo'
  let state='on',writes=0,n=0
  const x=runtime(async(url,opt)=>{
    if(url.endsWith('responses')){
      const body=JSON.parse(opt.body)
      assert.equal(body.reasoning.effort,'no_think')
      const plan=n++%2===1
      return json({output:[{type:'function_call',name:plan?'propose_actions':'get_states',call_id:'c'+n,
        arguments:JSON.stringify(plan?{steps:[{id,action:'turn_off'}]}:{ids:[id]})}]})
    }
    if(url.endsWith('states'))return json([{entity_id:id,state}])
    if(url.endsWith('turn_off')){writes++;state='off';return json([])}
    if(url.endsWith('mina/tts'))return json({success:true})
    throw Error('unexpected')
  })
  await x.onInit()
  x.run("songloft.plugin={getHostUrl:async()=>'http://speaker',getToken:async()=>'auth'};catalog.list=[{id:'light.foo',name:'灯'}];Object.assign(cfg,{mode:'both',effort:'no_think',ha:'http://ha',token:'test',read:['light.foo'],write:['light.foo']})")
  const e={q:'管家，关灯',account:'a',device:'b',answer:'',ts:Date.now()}
  const send=async q=>{x.e={...e,q,ts:++e.ts};await x.run('latest.set(scope(e),e);handle(cfg,e)')}
  await send(e.q);assert.equal(writes,0);assert.equal(x.pending.size,1)
  state='off';await send('管家，确认执行');assert.equal(writes,0)
  state='on';await send(e.q);await send('管家，确认执行');await send('管家，确认执行')
  assert.equal(writes,1);assert.equal(state,'off')
})
test('independent wake and fallback, explicit command cannot slip through ignored prefix',()=>{
  assert.equal(route('问一下，管家打开灯','我还不会').kind,'skip')
  assert.equal(route('管家，把开着窗户的房间的空调关掉').kind,'home')
  assert.equal(route('家里有哪些窗户没关','我还不会',{mode:'fallback'}).kind,'home')
  assert.equal(c.route(c.defaults,{q:'管家，开灯',trace:'聊天触发词：管家'}).kind,'skip')
})
test('untrusted model cannot propose writes from automatic fallback',async()=>{
  let calls=0
  const x=runtime(async(url,opt)=>{
    calls++
    const body=JSON.parse(opt.body)
    assert.deepEqual(body.tools.map(t=>t.name),['get_states'])
    return json({output:[{type:'function_call',name:'propose_actions',arguments:'{}'}]})
  })
  await x.onInit()
  const e={q:'打开客厅灯',answer:'我还不会',account:'a',device:'b',ts:Date.now()}
  x.e=e
  x.run("catalog.list=[{id:'light.a',name:'客厅灯'}];Object.assign(cfg,{mode:'both',read:['light.a'],write:['light.a']});latest.set(scope(e),e)")
  await x.handle(x.run('cfg'),e)
  assert.equal(calls,1)
  assert.equal(x.pending.size,0)
  assert.match(x.publicState().logs[0].error,/未授权/)
})
test('knowledge search, local mode preview and speaker isolation',async()=>{
  const x=runtime(async(url,opt)=>{
    const body=JSON.parse(opt.body)
    assert.deepEqual(body.tools,[{type:'web_search'}])
    return json({output:[{type:'web_search_call'},{type:'message',content:[{text:'测试答复'}]}]})
  })
  await x.onInit()
  const e={q:'管家，近期科技新闻',answer:'',account:'a',device:'b',ts:Date.now()}
  const req={path:'/test',method:'POST',body:{q:e.q,preview:true}}
  assert.equal(JSON.parse((await x.onHTTPRequest(req)).body).calls,0)
  await x.save({mode:'both',follow:true,tts:false})
  x.e=e;x.run('latest.set(scope(e),e)')
  await x.handle(x.run('cfg'),e)
  assert.equal(x.activeContext(e).turns.length,2)
  assert.equal(x.activeContext({...e,account:'other'}),null)
  assert.equal(x.publicState().logs[0].tools[0],'联网搜索')
})
test('credentials masked and endpoint change requires replacing secret',async()=>{
  const x=runtime()
  await x.onInit();await x.save({key:'fixture',speakerKey:'fixture',token:'fixture'})
  assert.ok(!JSON.stringify(x.publicState()).includes('fixture'))
  await assert.rejects(x.save({base:'https://example.com'}))
})
test('protocol-specific effort, search and omission of default parameters',async()=>{
  const x=runtime();await x.onInit()
  assert.equal(x.publicState().settings.ha,'http://homeassistant.local')
  for(const protocol of ['chat_completions','responses']){
    for(const effort of ['','high','no_think']){
      await x.save({protocol,effort})
      const {body,path}=x.run("modelRequest(cfg,'sys',[],[{type:'web_search'}])")
      if(protocol==='responses'){
        assert.equal(path,'/responses')
        assert.equal(body.reasoning?.effort,effort||undefined)
        assert.equal(body.tools[0].type,'web_search')
        assert.ok(!('reasoning_effort' in body))
      }else{
        assert.equal(path,'/chat/completions')
        assert.equal(body.reasoning_effort,effort||undefined)
        assert.ok(!('reasoning' in body))
        assert.equal(body.web_search_options.enable,true)
      }
    }
  }
  await assert.rejects(x.save({protocol:'invalid'}))
})
test('Chat Completions round trip includes assistant tool calls, reasoning and tool results',async()=>{
  let calls=0
  const x=runtime(async(url,opts)=>{
    if(url.endsWith('/states'))return json([{entity_id:'light.one',state:'off'}])
    assert.ok(url.endsWith('/chat/completions'))
    const b=JSON.parse(opts.body)
    assert.equal(b.tools[0].function.name,'get_states')
    assert.equal(b.messages[0].role,'system')
    if(!calls++)return json({choices:[{message:{role:'assistant',content:null,reasoning_content:'reason',tool_calls:[
      {type:'function',id:'one',function:{name:'get_states',arguments:'{"ids":["light.one"]}'}}]}}]})
    assert.equal(b.messages.at(-2).reasoning_content,'reason')
    assert.equal(b.messages.at(-1).role,'tool')
    assert.equal(b.messages.at(-1).tool_call_id,'one')
    return json({choices:[{message:{role:'assistant',content:'灯已关闭。'}}]})
  })
  const result=await x.propose({...x.defaults,protocol:'chat_completions',ha:'http://ha',token:'fixture',read:['light.one']},{},route('管家，灯开着吗'),[{id:'light.one'}],{calls:0,tools:[]},true)
  assert.equal(result,'灯已关闭。')
  assert.equal(calls,2)
})
test('release HTML references content-addressed scripts and styles to avoid Songloft immutable cache',()=>{
  const {execFileSync}=require('node:child_process')
  const archive=execFileSync('python3',['build.py'],{cwd:__dirname,encoding:'utf8'}).trim()
  const read=name=>execFileSync('unzip',['-p',archive,name])
  const html=read('static/index.html').toString()
  for(const file of ['app.js','style.css']){
    const digest=crypto.createHash('sha256').update(fs.readFileSync(__dirname+'/static/'+file)).digest('hex').slice(0,16)
    const path=html.match(file==='app.js'?/static\/app\.[0-9a-f]+\.js/:/static\/style\.[0-9a-f]+\.css/)[0]
    assert.ok(html.includes('"'+path+'"'))
    assert.ok(!html.includes('"static/'+file+'"'))
    assert.ok(path.includes(crypto.createHash('sha256').update(read(path)).digest('hex').slice(0,16)))
    if(file==='app.js')assert.ok(read(path).includes('function entityAccess'))
    else assert.ok(path.includes(digest))
  }
  assert.ok(html.includes(JSON.parse(read('plugin.json')).version))
  assert.ok(html.includes('id="modeList">\n<b>观察模式'))
})
test('wake simulation never diagnoses missing wake word as missing Xiaomi reply',async()=>{
  const x=runtime()
  await x.onInit()
  const ask=async(q,scenario)=>JSON.parse((await x.onHTTPRequest({path:'/test',method:'POST',body:{q,scenario}})).body)
  const q='家里哪些窗户没关'
  assert.equal((await ask(q,'wake')).missingWake,true)
  assert.match((await ask(q,'fallback')).reason,/无回答/)
  assert.equal((await ask('小爱同学，管家，'+q,'wake')).kind,'home')
})
test('interrupt bypasses prior queue on wake and fallback, skips native success and deduplicates',async()=>{
  const seen=[]
  const x=runtime(async url=>{
    seen.push(url.split('/').at(-1))
    if(url.endsWith('interrupt'))return {status:500}
    return json({success:true})
  })
  await x.onInit()
  await x.save({mode:'both',interrupt:true,tts:true,cueMode:'off'})
  x.run("songloft.plugin={getHostUrl:async()=>'http://speaker',getToken:async()=>'auth'}")
  const id=JSON.stringify(['a','b']),ts=Date.now()
  const send=(n,q,a='')=>x.onHTTPRequest({method:'POST',path:'/incoming',query:'key='+x.run('secret'),body:{account_id:'a',device_id:'b',messages:[{message:{timestamp_ms:ts+n,request_id:String(n),response:{answer:[{question:q,content:a}]}}}]}})
  let release
  const queues=x.run('queues')
  queues.set(id,new Promise(done=>{release=done}))
  await send(1,'管家，家里哪些窗户没关')
  await send(1,'管家，家里哪些窗户没关')
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(seen,['interrupt'])
  release();await queues.get(id)
  assert.deepEqual(seen,['interrupt','tts'])
  await send(2,'打开灯','好的，已完成');await queues.get(id)
  await send(3,'窗户关了吗','这个我还不会');await queues.get(id)
  assert.deepEqual(seen,['interrupt','tts','interrupt','tts'])
  assert.match(x.publicState().logs[0].interruption,/失败/)
  await x.save({tts:false})
  await send(4,'管家，查看空调');await queues.get(id)
  await x.save({tts:true,mode:'observe'})
  await send(5,'管家，查看空调')
  assert.equal(seen.length,4)
})
test('source defaults, individual exceptions, future devices, legacy grants and HA change',async()=>{
  const x=runtime()
  await x.onInit()
  x.run("catalog.list=[{id:'switch.a',native:true,canWrite:true},{id:'light.b',bemfa:'Topic',canWrite:true},{id:'binary_sensor.c',canWrite:false},{id:'switch.d',canWrite:true}]")
  const migrated=x.run("migrateSettings({read:['switch.a','switch.d'],write:['switch.d']},catalog.list)")
  assert.equal(migrated.write.join(','),'switch.d')
  assert.equal(migrated.read.join(','),'switch.a,switch.d')
  await x.save({sources:{native:'read',bemfa:'write',other:'write'},overrides:{'switch.d':'deny'}})
  assert.equal(x.publicState().settings.read.join(','),'switch.a,light.b,binary_sensor.c')
  assert.equal(x.publicState().settings.write.join(','),'light.b')
  x.run("catalog.list.push({id:'light.new',canWrite:true})")
  await x.save({read:[],write:['switch.d']})
  assert.equal(x.publicState().settings.write.join(','),'light.b,light.new')
  await x.save({overrides:{'switch.a':'write','light.b':'read'}})
  assert.equal(x.publicState().settings.write.join(','),'switch.a,switch.d,light.new')
  await assert.rejects(x.save({sources:{native:'write'}}))
  await assert.rejects(x.save({wakeControl:'force'}))
  await x.save({ha:'http://new-ha'})
  assert.equal(x.publicState().settings.read.length,0)
  assert.equal(x.publicState().settings.sources.native,'deny')
})
for(const channel of ['wake','fallback'])for(const policy of ['read','confirm','direct']){
 test(channel+' / '+policy+' respects preview, access, state and confirmation',async()=>{
  let writes=0,n=0,state='on'
  const id='light.a'
  const x=runtime(async(url,opt)=>{
    if(url.endsWith('/responses')){
      const b=JSON.parse(opt.body)
      assert.equal(b.tools.length,policy==='read'?1:2)
      const plan=n++%2===1
      if(plan&&policy==='read')return json({output_text:'拒绝控制'})
      return json({output:[{type:'function_call',name:plan?'propose_actions':'get_states',call_id:'c'+n,arguments:JSON.stringify(plan?{steps:[{id,action:'turn_off'}]}:{ids:[id]})}]})
    }
    if(url.endsWith('/states'))return json([{entity_id:id,state}])
    if(url.endsWith('/turn_off')){writes++;state='off';return json([])}
    if(url.endsWith('/tts'))return json({success:true})
    throw Error('unexpected request')
  })
  await x.onInit()
  x.run("songloft.plugin={getHostUrl:async()=>'http://speaker',getToken:async()=>'auth'};catalog.list=[{id:'light.a',name:'主灯',native:true,canWrite:true}]")
  await x.save({mode:channel,token:'fixture',sources:{native:'write',bemfa:'deny',other:'deny'},[channel+'Control']:policy})
  const e={q:(channel==='wake'?'管家，':'')+'关闭主灯',answer:'这个我还不会',account:'a',device:'b',ts:Date.now()}
  const send=async q=>{x.e={...e,q,ts:++e.ts};await x.run('latest.set(scope(e),e);handle(cfg,e)')}
  const preview=JSON.parse((await x.onHTTPRequest({path:'/test',method:'POST',body:{...e,preview:true}})).body)
  assert.equal(preview.calls,2);assert.equal(writes,0);assert.equal(x.pending.size,0)
  await send(e.q)
  assert.equal(writes,policy==='direct'?1:0)
  assert.equal(x.pending.size,policy==='confirm'?1:0)
  if(policy==='confirm'){
    await send('管家，取消执行');assert.equal(x.pending.size,0);assert.equal(writes,0)
    await send(e.q);await send('管家，确认执行')
    assert.equal(writes,1)
  }
 })
}
test('sensor, high impact switch and uncertain source are restricted under permissive defaults',()=>{
  const x=runtime()
  const rights=x.run(`materialize({...defaults,sources:{native:'deny',bemfa:'write',other:'write'}},[
    {id:'switch.gas_valve',name:'燃气阀',canWrite:true},
    {id:'switch.unknown',canWrite:true,unclassified:true},
    {id:'light.test',canWrite:true,bemfa:'Topic'},
    {id:'sensor.test',canWrite:false}
  ])`)
  assert.equal(rights.write.join(','),'light.test')
  assert.ok(!rights.read.includes('switch.unknown'))
})
test('legacy mode migrates to both and skips unanswered queries',async()=>{
  const x=runtime()
  await x.onInit()
  const cfg=x.run("migrateSettings({mode:'smart',fallbackControl:'direct'},[])")
  assert.equal(cfg.mode,'both')
  assert.equal(cfg.fallbackControl,'direct')
  await assert.rejects(x.save({mode:'smart'}),/检查模式/)
  for(const a of ['','我没听清','请再说一遍。'])assert.equal(route('家里哪些窗户没关',a,cfg).kind,'skip')
  for (const q of ['请问家里有哪些灯开着','关闭空调','把没关窗的空调关掉','帮我关灯','看看天气','播放音乐','查一下新闻'])assert.equal(route(q,'',cfg).kind,'skip')
  for(const a of ['已完成','客厅灯开着','部分设备无法操作'])assert.equal(route('家里哪些灯开着',a,cfg).kind,'skip')
  assert.equal(route('管家，开灯','',cfg).explicit,true)
  assert.ok(cfg.failures.split(',').includes('暂不支持'))
  assert.equal(route('关闭空调','暂不支持这个操作',cfg).kind,'home')
  assert.equal(route('请问，关闭空调','暂不支持这个操作',cfg).kind,'skip')
})
test('cue starts after interrupt, overlaps model, never repeats on cancel, skip or preview',async()=>{
  const sent=[]
  let release
  const gate=new Promise(resolve=>{release=resolve})
  const x=runtime(async(url,opts)=>{
    if(url.endsWith('/interrupt')){sent.push('stop');await gate;return json({success:true})}
    if(url.endsWith('/tts')){sent.push(JSON.parse(opts.body).text);return json({success:true})}
    sent.push('model')
    return json({output_text:'正式回答'})
  })
  await x.onInit()
  assert.equal(x.publicState().settings.autoSync,true)
  await x.save({mode:'both',interrupt:true,fastCue:false})
  x.run("songloft.plugin={getHostUrl:async()=>'http://speaker',getToken:async()=>'auth'}")
  let ts=Date.now()
  const send=(q,answer='')=>{x.e={q,answer,account:'a',device:'b',ts:++ts};return x.run('latest.set(scope(e),e);handle(cfg,e)')}
  const job=send('这个问题是什么','暂不支持')
  await new Promise(done=>setImmediate(done))
  assert.ok(sent.includes('model')&&sent.includes('stop'));assert.equal(sent.length,2)
  release();await job
  assert.deepEqual(sent.slice(2),['AI 接管中。','正式回答'])
  sent.length=0
  await send('开灯','好的，已完成')
  await x.onHTTPRequest({method:'POST',path:'/test',body:{q:'管家，介绍太阳',preview:true}})
  assert.deepEqual(sent,['model'])
  await send('管家，取消执行')
  assert.equal(sent.at(-1),'已取消。')
  assert.ok(!sent.includes('AI 接管中。'))
  await x.save({cueMode:'fallback',cueText:'我来回答。',interrupt:false})
  sent.length=0
  await send('管家，介绍太阳')
  assert.deepEqual(sent,['model','正式回答'])
  await send('介绍太阳','我还不会')
  assert.deepEqual(sent.slice(-2),['我来回答。','正式回答'])
  await assert.rejects(x.save({cueText:''}))
})
test('failed handover prompt does not suppress the actual response',async()=>{
  const sent=[]
  const x=runtime(async(url,opts)=>{
    if(url.endsWith('/tts')){
      sent.push(JSON.parse(opts.body).text)
      return json({success:sent.length>1})
    }
    return json({output_text:'结果'})
  })
  await x.onInit()
  await x.save({mode:'both'})
  x.run("songloft.plugin={getHostUrl:async()=>'http://speaker',getToken:async()=>'a'}")
  await x.run("const ev={q:'管家，查新闻',answer:'',account:'a',device:'b',ts:Date.now()};latest.set(scope(ev),ev);handle(cfg,ev)")
  assert.deepEqual(sent,['AI 接管中。','结果'])
})
test('fast cue starts immediately after one stop even if old model has not returned',async()=>{
  let releaseOld,releaseStop
  const stop=new Promise(done=>{releaseStop=done}),old=new Promise(done=>{releaseOld=done})
  const sent=[]
  const x=runtime(async(url,opts)=>{
    if(url.endsWith('/stop')){sent.push('stop');await stop;return json({success:true})}
    if(url.endsWith('/tts')){sent.push(JSON.parse(opts.body).text);return json({success:true})}
    if(url.endsWith('/responses')){sent.push('model');return json({output_text:'正式回答'})}
    throw Error('unexpected')
  })
  await x.onInit()
  await x.save({mode:'both',interrupt:true})
  x.run("songloft.plugin={getHostUrl:async()=>'http://speaker',getToken:async()=>'auth'}")
  const id=JSON.stringify(['a','b']),queues=x.run('queues')
  queues.set(id,old)
  const send=(ts,q)=>x.onHTTPRequest({method:'POST',path:'/incoming',query:'key='+x.run('secret'),body:{account_id:'a',device_id:'b',messages:[{message:{timestamp_ms:ts,response:{answer:[{question:q}]}}}]}})
  await send(Date.now(),'管家，查新闻')
  await new Promise(done=>setImmediate(done))
  assert.deepEqual(sent,['stop'])
  releaseStop()
  await new Promise(done=>setImmediate(done))
  assert.deepEqual(sent,['stop','AI 接管中。'])
  releaseOld()
  await queues.get(id)
  assert.deepEqual(sent,['stop','AI 接管中。','model','正式回答'])
  assert.match(x.publicState().logs[0].cue,/距对话时间/)
})
test('fast cue for an outdated question stays silent',async()=>{
  const sent=[]
  let release
  const gate=new Promise(done=>{release=done})
  const x=runtime(async url=>{sent.push(url.split('/').at(-1));await gate;return json({success:true})})
  await x.onInit()
  await x.save({mode:'both',interrupt:true})
  x.run("songloft.plugin={getHostUrl:async()=>'http://speaker',getToken:async()=>'auth'}")
  const q=x.run("const e={q:'管家，查新闻',device:'b',account:'a',ts:Date.now()},r=route(cfg,e);latest.set(scope(e),e);announce(cfg,e,r,beginInterrupt(cfg,e,r))")
  x.run("latest.clear()");release();await q
  assert.deepEqual(sent,['stop'])
})
for(const fail of [false,true])test('direct TTS bypasses all stops, including on TTS failure: '+fail,async()=>{
  const sent=[]
  const x=runtime(async(url,opts)=>{
    if(url.endsWith('/responses'))return json({output_text:'正式回答'})
    sent.push([url.split('/').at(-1),JSON.parse(opts.body).text])
    return json({success:!fail||sent.length>1})
  })
  await x.onInit()
  await x.save({mode:'both',interrupt:true,cueMethod:'tts',cueText:'AI接管中。'})
  x.run("songloft.plugin={getHostUrl:async()=>'http://speaker',getToken:async()=>'auth'}")
  const id=JSON.stringify(['a','b']),queues=x.run('queues')
  let release
  queues.set(id,new Promise(done=>{release=done}))
  const send=()=>x.onHTTPRequest({method:'POST',path:'/incoming',query:'key='+x.run('secret'),body:{account_id:'a',device_id:'b',messages:[{message:{request_id:'q1',timestamp_ms:Date.now(),response:{answer:[{question:'管家，介绍太阳'}]}}}]}})
  await send();await send()
  await new Promise(done=>setImmediate(done))
  assert.deepEqual(sent,[['tts','AI接管中。']])
  release();await queues.get(id)
  assert.deepEqual(sent,[['tts','AI接管中。'],['tts','正式回答']])
  assert.match(x.publicState().logs[0].cue,/直接 TTS/)
  assert.equal(x.publicState().logs[0].interruption,undefined)
})
test('explicit cue mode maps old flags and distinguishes no-cue commands',async()=>{
  const x=runtime()
  await x.onInit()
  await x.save({interrupt:true,fastCue:true})
  assert.equal(x.publicState().settings.cueMethod,'single')
  await x.save({fastCue:false})
  assert.equal(x.publicState().settings.cueMethod,'double')
  await x.save({cueMethod:'tts'})
  assert.equal(x.publicState().settings.cueMethod,'tts')
  await assert.rejects(x.save({cueMethod:'invalid'}))
})

test('a registered webhook does not imply the speaker monitor is running',async()=>{
  const x=runtime()
  await x.onInit()
  x.run(`songloft.plugin={getHostUrl:async()=>'http://localhost'};miot=async path=>path==='conversation/status'
    ?{is_enabled:false,device_count:0,devices:[]}:[{url:await hookURL()}]`)
  const status=await x.run('hook()')
  assert.equal(status.linked,true)
  assert.equal(status.monitor,false)
  assert.equal(status.speakers,0)
})

test('HA entity mode matches a unique name, alias or room with no failure phrase',()=>{
  const e={id:'light.book',name:'阅读灯',aliases:['阅览台灯'],room:'书房'}
  const cfg={...c.defaults,mode:'entity',read:[e.id],write:[e.id],fallbackControl:'direct'}
  const run=(q,answer='',list=[e])=>c.route(cfg,{q,answer},list)
  for(const q of ['书房的阅读灯开着吗','打开阅览台灯','阅读灯']){
    const r=run(q)
    assert.equal(r.kind,'home')
    assert.deepEqual([...r.targets],[e.id])
    assert.equal(r.explicit,false)
  }
  assert.equal(run('打开阅读灯','我没听清').kind,'home')
  for(const a of ['好的','打开了','灯关了，风扇暂不支持','设备离线','哪一个？'])assert.equal(run('打开阅读灯',a).kind,'skip')
  for(const q of ['请问阅读灯','播放阅读灯','十点提醒我关阅读灯','打开空调'])assert.equal(run(q).kind,'skip')
  for(const extra of [{native:true},{bemfa:'Topic'},{bemfa:'名称推测'},{unclassified:true},{possibleBemfa:true},{id:'light.denied'}])
    assert.equal(run('打开阅读灯','',[{...e,...extra}]).kind,'skip')
  const both=[e,{id:'light.other',name:'阅读灯',native:true,room:'卧室'}]
  assert.equal(run('阅读灯','',both).kind,'skip')
  assert.equal(run('书房阅读灯','',both).kind,'home')
  assert.equal(run('卧室阅读灯','',both).kind,'skip')
  assert.equal(run('打开书房阅读灯和卧室阅读灯','',both).kind,'skip')
  assert.equal(run('管家，打开卧室阅读灯','',both).explicit,true)
  assert.equal(run('卧室阅读灯','暂不支持',both).kind,'home')
  assert.equal(c.route({...cfg,mode:'both'},{q:'阅读灯'},[e]).kind,'skip')
})
test('entity selection restricts the plan even when other devices allow direct control',()=>{
  const cfg={...c.defaults,mode:'entity',read:['light.a','light.b'],write:['light.a','light.b'],fallbackControl:'direct'}
  const r=c.route(cfg,{q:'打开书房台灯'},[{id:'light.a',name:'书房台灯'}])
  const live=new Map(cfg.read.map(id=>[id,{state:'off'}]))
  assert.throws(()=>c.validatePlan(cfg,r,[{id:'light.b',action:'turn_on'}],live),/未授权/)
  assert.equal(c.validatePlan(cfg,r,[{id:'light.a',action:'turn_on'}],live).length,1)
})
test('entity trial is local even when preview is requested, without changing saved mode',async()=>{
  const x=runtime()
  await x.onInit()
  x.run("catalog.list=[{id:'light.a',name:'书房台灯'}]")
  await x.save({mode:'both',sources:{native:'deny',bemfa:'deny',other:'read'}})
  const r=JSON.parse((await x.onHTTPRequest({path:'/test',method:'POST',body:{q:'书房台灯',scenario:'entity',preview:true}})).body)
  assert.equal(r.kind,'home');assert.equal(r.calls,0);assert.equal(x.publicState().settings.mode,'both')
  await x.save({mode:'entity'})
  await x.onInit()
  assert.equal(x.publicState().settings.mode,'entity')
})
test('HA names and platform detection distinguish Xiaomi and Bemfa from other entities',()=>{
  const platforms=['xiaomi_home','xiaomi_miot','miot','mqtt','zha']
  const reg=platforms.map((platform,i)=>({platform,entity_id:'light.l'+i,aliases:['台灯'+i]}))
  const states=reg.map((e,i)=>({entity_id:e.entity_id,attributes:{friendly_name:'灯具'+i}}))
  const {list}=c.joinCatalog(states,{reg,areas:[],devices:[]},[{label:'台灯3 (light.l3)',value:'fixture'}],{})
  const cfg={...c.defaults,mode:'entity',read:list.map(e=>e.id)}
  for(let i=0;i<5;i++)assert.equal(c.route(cfg,{q:'打开台灯'+i},list).kind,i===4?'home':'skip')
})
test('native task words inside an entity name are distinct from a reminder about it',()=>{
  const list=[{id:'sensor.indoor',name:'室内空气温度'}]
  const cfg={...c.defaults,mode:'entity',read:['sensor.indoor']}
  assert.equal(c.route(cfg,{q:'室内空气温度多少'},list).kind,'home')
  assert.equal(c.route(cfg,{q:'明天提醒我查室内空气温度'},list).kind,'skip')
  assert.equal(c.route(cfg,{q:'明天提醒我查室内空气温度',answer:'暂不支持'},list).kind,'skip')
})
