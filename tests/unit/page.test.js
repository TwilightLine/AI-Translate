'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const read = file => fs.readFileSync(require.resolve('../../extension/' + file), 'utf8');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture(send, settings = {}) {
  const src = read('content.js');
  const page = src.slice(src.indexOf('  const Page ='), src.indexOf('    apply(node, translated, mode)'));
  return vm.runInNewContext(page + 'apply(node,value){node.nodeValue=value},stop(){this.cancelled=true},watchDynamic(){}}; Page', {
    crypto: require('node:crypto').webcrypto, window:{innerHeight:600,scrollY:0},
    bubble: { toast() {} }, setTimeout, sendMessage:send, getSettings:async()=>settings
  });
}
function nodes(n) {
  return Array.from({length:n}, (_,i)=>({
    nodeValue:'text'+i, isConnected:true,
    parentElement:{getBoundingClientRect:()=>({top:i===30?0:700,bottom:800})}
  }));
}

test('page: viewport priority, bounded concurrency, dedup and out-of-order results', async()=>{
  let active=0, peak=0;
  const seen=[];
  const page=fixture(async ({texts})=>{
    seen.push(...texts);
    peak=Math.max(peak,++active);
    await delay(texts.length===6?20:2);
    active--;
    return {ok:true,results:texts.map(t=>'T'+t)};
  });
  const list=nodes(100).concat(nodes(10));
  await page.translateNodes(list);
  assert.equal(peak,3);
  assert.equal(seen[0],'text30');
  assert.equal(new Set(seen).size,100);
  assert.equal(seen.length,100);
  list.forEach((n,i)=>assert.equal(n.nodeValue,'Ttext'+i%100));
});

test('page: stale nodes are left alone and concurrency can be reduced',async()=>{
  const list=nodes(50);
  let active=0,peak=0;
  const page=fixture(async({texts})=>{
    peak=Math.max(peak,++active);
    list[0].nodeValue='changed';
    await delay(1);
    active--;
    return {ok:true,results:texts.map(t=>'T'+t)};
  },{pageConcurrency:1});
  await page.translateNodes(list);
  assert.equal(peak,1);
  assert.equal(list[0].nodeValue,'changed');
  assert.equal(list[49].nodeValue,'Ttext49');
});

test('page: throttled batch retried once, then single concurrency',async()=>{
  let calls=0,active=0,peak=0;
  const page=fixture(async({texts})=>{
    if (++calls===1) return {ok:false,status:429};
    if (calls>3) peak=Math.max(peak,++active);
    const later=calls>3;
    await delay(5);
    if(later) active--;
    return {ok:true,results:texts.map(t=>'T'+t)};
  });
  const list=nodes(100);
  await page.translateNodes(list);
  assert.equal(peak,1);
  list.forEach((n,i)=>assert.equal(n.nodeValue,'Ttext'+i));
});

function background(streamChat) {
  const event={addListener(){}};
  const chrome={
    runtime:{onInstalled:event,onMessage:event,onConnect:event,getURL:x=>'chrome-extension://sample/'+x},
    contextMenus:{onClicked:event},
    storage:{onChanged:event,local:{get:async()=>({}),setAccessLevel:async()=>{}}}
  };
  return vm.runInNewContext(read('background.js')+'\nMESSAGE_HANDLERS',{
    vault:{get:async()=>"test"},chrome,importScripts(){},self:{AitApi:{streamChat,buildBatchMessages:x=>x.items,
      normalizeTranslation:x=>x,stripCodeFences:x=>x}},fetch:async()=>({json:async()=>({})}),
    AbortController,setTimeout,clearTimeout
  });
}

test('background: missing IDs fail, cache reuses only matching translations',async()=>{
  let calls=0;
  const handlers=background(async function*({messages}){
    calls++;
    yield JSON.stringify([{id:messages[0].id,text:'translated'}]);
  });
  const send=(texts,target)=>handlers['ait:translate:batch']({texts,target},{});
  assert.equal((await send(['a','b'],'fr')).failed,1);
  assert.equal((await send(['a'],'fr')).results[0],'translated');
  assert.equal(calls,1);
  await send(['a'],'de');
  assert.equal(calls,2);
  await send(['b'],'fr');
  assert.equal(calls,3);
});

test('background: abort reaches in-flight stream and API key stays out of content settings',async()=>{
  const handlers=background(async function*({signal}){
    await new Promise(resolve=>signal.addEventListener('abort',resolve));
    throw new Error('aborted');
  });
  const sender={tab:{id:12},url:'https://example.org'};
  const msg={job:'a',texts:['sample']};
  const task=handlers['ait:translate:batch'](msg,sender);
  await delay(10);
  await handlers['ait:batch:cancel'](msg,sender);
  assert.equal((await task).ok,false);
  assert.equal((await handlers['ait:settings:get']({},sender)).settings.apiKey,undefined);
});
