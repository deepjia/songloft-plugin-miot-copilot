// Registry is optional. Failure to establish identity must never grant write access.
const domains=/^(light|climate|switch|fan|cover|binary_sensor|sensor|input_boolean|humidifier|air_purifier)\./
const writable=/^(light|climate|switch|fan|input_boolean|humidifier)\./
async function ha(c,path,data,method) {
  if(!c.ha||!c.token) throw Error('请先配置 Home Assistant')
  return request(c.ha+'/api/'+path,c.token,data,method,'HA')
}
function registry(c) {
  return new Promise(resolve=>{
    let sock, done=false, received=0, reg=[], areas=[], devices=[]
    function finish(){
      if(done)return
      done=true; clearTimeout(timer)
      try{sock?.close()}catch{}
      resolve({reg,areas,devices})
    }
    const timer=setTimeout(finish,6500)
    try{
      sock=new WebSocket(c.ha.replace(/^http/,'ws')+'/api/websocket')
      sock.onerror=finish; sock.onclose=finish
      sock.onmessage=ev=>{
        try{
          const v=JSON.parse(ev.data)
          const send=obj=>sock.send(JSON.stringify(obj))
          if(v.type==='auth_required') send({type:'auth',access_token:c.token})
          if(v.type==='auth_invalid') finish()
          if(v.type==='auth_ok') ['entity','area','device'].forEach((s,i)=>send({id:i+1,type:'config/'+s+'_registry/list'}))
          if(v.type==='result'){
            if(v.id===1)reg=v.result||[]
            if(v.id===2)areas=v.result||[]
            if(v.id===3)devices=v.result||[]
            if(++received===3)finish()
          }
        } catch {finish()}
      }
    } catch {finish()}
  })
}
async function topics(c){
  const entries=await ha(c,'config/config_entries/entry')
  const out=[]
  for(const e of entries.filter(x=>x.domain==='bemfa_cloud'&&x.state==='loaded')){
    const path='config/config_entries/options/flow'
    const form=await ha(c,path,{handler:e.entry_id})
    if(!form.flow_id)throw Error('Bemfa 未返回配置流程')
    try{
      const field=form.data_schema?.find(f=>f.name==='select')
      const options=field?.selector?.select?.options
      if(!Array.isArray(field?.default)||!Array.isArray(options))throw Error('Bemfa 表单格式变化')
      for(const value of field.default)out.push({value,label:options.find(o=>o.value===value)?.label||value})
    }finally{
      // Abort only our own form. Never submit selections.
      await ha(c,path+'/'+encodeURIComponent(form.flow_id),undefined,'DELETE')
    }
  }
  return out
}
function joinCatalog(states,{reg,areas,devices},selected,bindings){
  const byId=new Map(reg.map(e=>[e.entity_id,e]))
  const area=new Map(areas.map(e=>[e.area_id,e.name]))
  const room=new Map(devices.map(e=>[e.id,e.area_id]))
  const index=new Map()
  const list=states.filter(v=>domains.test(v.entity_id)).map(v=>{
    const id=v.entity_id, e=byId.get(id), domain=id.split('.')[0]
    const source=e?.unique_id?domain+':'+e.platform+':'+e.unique_id:e?.id?domain+':'+e.id:id
    const key='ha'+crypto.md5(source).slice(0,12)
    const item={id,name:v.attributes.friendly_name||id,room:area.get(e?.area_id||room.get(e?.device_id))||'',
      aliases:Array.isArray(e?.aliases)?e.aliases.filter(a=>typeof a==='string'):[],
      unclassified:!e?.platform,native:/^(xiaomi_home|xiaomi_miot|xiaomi_miio|xiaomi_aqara|miot|xiaomi-home)$/.test(e?.platform||''),canWrite:writable.test(id)}
    if(['bemfa_cloud','bemfa'].includes(e?.platform))item.bemfa='集成'
    if(index.has(key))index.set(key,null);else index.set(key,item)
    return item
  })
  const rows=selected.map(({value,label})=>{
    const direct=label.match(/\(([a-z_]+\.\w+)\)$/)?.[1]
    const named=list.filter(e=>e.name===label)
    let match=index.get(value.slice(0,-3)), method='Topic'
    if(!match&&direct){match=list.find(e=>e.id===direct);method='实体 ID'}
    if(!match&&bindings[value]){match=list.find(e=>e.id===bindings[value]);method='手动'}
    if(!match&&named.length===1){match=named[0];method='名称推测'}
    if(!match)for(const candidate of named)candidate.possibleBemfa=true
    if(match){match.bemfa=method;match.alias=label.replace(/\s*\([a-z_]+\.\w+\)$/,'')}
    return {value,label,id:match?.id||'',method:match?method:'待确认'}
  })
  return {list,rows,time:Date.now(),registry:reg.length}
}
async function synchronize(c){
  const [states,r]=await Promise.all([ha(c,'states'),registry(c)])
  let selected=[],warning=''
  try{selected=await topics(c)}catch(err){warning='未能读取 Bemfa 名单 · '+err.message}
  const data=joinCatalog(states,r,selected,c.bindings)
  data.warning=warning
  return data
}
function summarize(v){
  const a=v.attributes||{}
  return {id:v.entity_id,state:v.state,unit:a.unit_of_measurement,device_class:a.device_class,
    action:a.hvac_action,current:a.current_temperature,target:a.temperature,position:a.current_position}
}
async function readLive(c,ids){
  if(!ids.length||ids.length>80||ids.some(id=>!c.read.includes(id)))throw Error('查询范围未授权')
  const all=await ha(c,'states')
  return ids.map(id=>{
    const v=all.find(x=>x.entity_id===id)
    return v?summarize(v):{id,state:'unavailable'}
  })
}
function validatePlan(c,r,steps,live){
  if(!writeIntent(r,c)||r.kind!=='home'||!Array.isArray(steps)||!steps.length||steps.length>12)throw Error('不允许执行此计划')
  const seen=new Set()
  return steps.map(({id,action,temperature})=>{
    if(typeof id!=='string'||!writable.test(id)||!c.read.includes(id)||!c.write.includes(id)||(r.targets&&!r.targets.includes(id))||seen.has(id))throw Error('计划中包含重复或未授权的设备')
    seen.add(id)
    const v=live.get(id)
    if(!v||['unknown','unavailable'].includes(v.state))throw Error('需先查询有效状态')
    const domain=id.split('.')[0],data={entity_id:id}
    if(action==='set_temperature'&&domain==='climate'&&Number.isFinite(temperature)&&temperature>=16&&temperature<=30&&r.q.includes(String(temperature))){
      data.temperature=temperature
    }else if(!['turn_on','turn_off'].includes(action))throw Error('不支持的操作')
    if(action==='turn_on'&&!/打开|开启|开一下|开起来|开灯|都开/.test(r.q))throw Error('未明确要求打开')
    if(action==='turn_off'&&!/关闭|关掉|关上|关一下|都关|全部关|关灯|关了[吧。！!]*$/.test(r.q))throw Error('未明确要求关闭')
    return {id,action,data,path:'services/'+domain+'/'+action}
  })
}
function writeIntent(r,c=defaults){
  return r.kind==='home'&&['confirm','direct'].includes(controlPolicy(c,r))&&intentRE.test(r.q)&&
    !/不要|别|不用|不想|不要再|不准|不能|不会|能否|有没有|是不是|能不能|帮我看看|状态|教我|假设|假如|为什么|说说|不需要|无需|不许|取消|是否|有没有|哪些|吗|怎么|为什么|如何|什么时候|查看|查询|检查|告诉|确认|[?？]/.test(r.q)
}
