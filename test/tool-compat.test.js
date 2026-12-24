import test from 'node:test'
import assert from 'node:assert/strict'
import {executeDshTool,registeredTools} from '../src/capabilities.js'
import {availableBiliTools,checkBiliConnection,readBili} from '../src/bili.js'

const watch={name:'bili_watch',description:'Watch',parameters:{type:'object',properties:{}}}
const bv='BV1xx411c7mD'

test('DSH 0.3/0.4 discovers callable entries only and routes Bili through the scoped batch',async()=>{
  const toolScope={},entry={...watch,execute:()=>assert.fail('direct execution'),output:{},origin:{private:true}}
  const tools={
    getAll(scope){assert.equal(scope,toolScope);return [entry]},
    get(name,scope){assert.equal(scope,toolScope);return name===entry.name?entry:undefined},
    getRegistration(){assert.fail('registration outside the selected root')},
    async execute({calls,agent,signal}){
      assert.equal(agent,toolScope)
      assert.ok(signal instanceof AbortSignal)
      assert.equal(calls.length,1)
      const [call]=calls
      assert.equal(call.type,'tool-call')
      assert.equal(call.name,watch.name)
      assert.deepEqual(JSON.parse(call.arguments),{command:'text',bv,p:2,format:'md',head:6000})
      return {results:[{callId:call.id,result:{isError:false,value:{text:'verified'}}}]}
    },
  }
  assert.deepEqual(registeredTools({tools,toolScope}),{ready:true,tools:[watch]})
  assert.equal((await readBili({tools,toolScope},{bv,p:2})).content,'verified')
})

test('DSH 0.2.1 and 0.2.2 share schemas but dispatch differently',async()=>{
  for(const batch of [false,true]){
    const signal=new AbortController().signal,args={command:'sub',bv},denied={isError:true,content:[]}
    const tools={schemas:()=>[watch],...(batch?{setExecutor:()=>assert.fail('executor changed')}:{}),
      async execute(input){
        assert.equal(input.signal,signal)
        assert.ok(!('agent' in input))
        if(!batch){
          assert.equal(input.name,watch.name)
          assert.deepEqual(input.arguments,args)
          return denied
        }
        const [call]=input.calls
        assert.deepEqual(JSON.parse(call.arguments),args)
        return {results:[{callId:call.id,result:denied}]}
      }}
    assert.deepEqual(registeredTools({tools}).tools,[watch])
    assert.equal(await executeDshTool({tools},watch.name,args,signal),denied)
  }
})

test('an unavailable DSH root stays unavailable and failed or mismatched calls never replay',async()=>{
  const unavailable=()=>{throw new Error('root unavailable')}
  let count=0
  const tools={get:unavailable,getAll:unavailable,schemas:()=>[watch],
    async execute(){if(++count===1)throw new Error('denied');return {results:[{callId:'other',result:{isError:false}}]}}}
  assert.deepEqual(availableBiliTools({tools}),[])
  assert.equal((await checkBiliConnection({tools})).state,'unavailable')
  const call=signal=>executeDshTool({tools},watch.name,{},signal)
  const signal=new AbortController().signal
  await assert.rejects(call(signal),/denied/)
  await assert.rejects(call(signal),{code:'tool_result'})
  await assert.rejects(call(AbortSignal.abort()),{name:'AbortError'})
  assert.equal(count,2)
})
