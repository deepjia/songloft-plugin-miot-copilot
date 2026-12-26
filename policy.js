// Shared by the QuickJS runtime and the settings preview.
const accessLevels=['deny','read','write']
const controls=['read','confirm','direct']
const closedPolicy=()=>({native:'deny',bemfa:'deny',other:'deny'})
function sourceGroup(e){
  if(e.native)return 'native'
  if(e.bemfa&&e.bemfa!=='名称推测')return 'bemfa'
  return 'other'
}
function controllable(e){
  return e.canWrite&&!/门锁|开锁|防盗|警报|燃气|煤气|车库|解锁|门禁|断路器|总闸|燃气阀|(?:^|[._ ])(?:unlock|lock|garage|alarm|gas)(?:[._ ]|$)/i.test([e.id,e.name,e.alias].join(' '))
}
function entityAccess(c,e){
  let level=c.overrides[e.id]
  if(!level){
    level=c.sources[sourceGroup(e)]
    if(e.bemfa==='名称推测'&&!e.native){
      // A name match cannot widen either rule.
      level=accessLevels[Math.min(accessLevels.indexOf(level),accessLevels.indexOf(c.sources.bemfa))]
    }
    if(e.unclassified)level=accessLevels[Math.min(...Object.values(c.sources).map(v=>accessLevels.indexOf(v)))]
  }
  return level==='write'&&!controllable(e)?'read':level
}
function controlPolicy(c,r){
  return r.explicit?(c.wakeControl||'confirm'):(c.fallbackControl||'read')
}
function materialize(c,list){
  const read=[],write=[]
  for(const e of list){
    const level=entityAccess(c,e)
    if(level==='read'||level==='write')read.push(e.id)
    if(level==='write')write.push(e.id)
  }
  return {...c,read,write}
}
function migrateSettings(saved,list){
  const c={...defaults,...saved}
  if(c.mode==='smart')c.mode='both'
  if(!saved.sources){
    c.sources=closedPolicy()
    c.overrides=Object.fromEntries(c.read.map(id=>[id,c.write.includes(id)?'write':'read']))
  }
  return materialize(c,list)
}
function checkPolicy(c){
  if(!controls.includes(c.wakeControl)||!controls.includes(c.fallbackControl))throw Error('控制策略无效')
  if(Object.keys(c.sources).length!==3||!Object.keys(closedPolicy()).every(k=>accessLevels.includes(c.sources[k])))throw Error('来源默认权限无效')
  if(Array.isArray(c.overrides)||Object.entries(c.overrides).some(([id,v])=>!domains.test(id)||!accessLevels.includes(v)))throw Error('设备例外无效')
}
