// Keep the two wire formats separate, including assistant tool-call history.
const protocols=['responses','chat_completions']
const efforts=['','no_think','none','minimal','low','medium','high','xhigh']
function modelRequest(c,instructions,input,tools){
  const body={model:c.model,stream:false}
  if(c.protocol==='chat_completions'){
    body.messages=[{role:'system',content:instructions},...input]
    const functions=tools.filter(t=>t.type==='function')
    if(functions.length)body.tools=functions.map(({type,...fn})=>({type,function:fn}))
    if(tools.some(t=>t.type==='web_search'))body.web_search_options=/hy4[-.]/i.test(c.model)?{enable:true}:{}
    if(c.effort)body.reasoning_effort=c.effort
    return {path:'/chat/completions',body}
  }
  if(c.effort)body.reasoning={effort:c.effort}
  return {path:'/responses',body:{...body,store:false,instructions,input,tools}}
}
function modelReply(c,res){
  if(c.protocol==='chat_completions'){
    const msg=res.choices?.[0]?.message
    if(!msg)throw Error('Chat Completions 缺少消息')
    const text=Array.isArray(msg.content)?msg.content.map(t=>t.text||'').join(''):msg.content
    return {text,calls:(msg.tool_calls||[]).map(t=>({call_id:t.id,name:t.function?.name,arguments:t.function?.arguments})),
      continuation:[{...msg,role:'assistant'}],searched:!!res.usage?.tool_usage?.web_search_call}
  }
  const output=res.output||[]
  return {text:output.flatMap(x=>x.content||[]).map(t=>t.text||'').join('')||res.output_text,
    calls:output.filter(t=>t.type==='function_call'),
    continuation:output.filter(x=>['function_call','reasoning'].includes(x.type)),
    searched:output.some(t=>t.type==='web_search_call')}
}
function toolResult(c,call,rows){
  const content=JSON.stringify(rows)
  return c.protocol==='chat_completions'?{role:'tool',tool_call_id:call.call_id,content}:
    {type:'function_call_output',call_id:call.call_id,output:content}
}
