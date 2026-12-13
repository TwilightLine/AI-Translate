const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {initConfig} = require('../../src/main/core/config');
const {Logger} = require('../../src/main/core/logger');
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(),'ait-privacy-'));

test('配置迁移保留密文，日志和配置不写入明文', async () => {
  const dir = temp();
  const file = path.join(dir,'config.json');
  fs.writeFileSync(file,JSON.stringify({settings:{apiKey:'old-key',localToken:'old-token'},secrets:{apiKey:{enc:'YWJj'}}}));
  const store = initConfig({dir, sharedDir:path.resolve(__dirname,'../../extension/shared')});
  await store.prepare();
  const persisted = fs.readFileSync(file,'utf8');
  assert.equal(JSON.parse(persisted).secrets.apiKey.enc,'YWJj');
  assert.doesNotMatch(persisted,/old-key|old-token/);
  store.storage = {encryptStringAsync:async()=>{throw Error('private')}};
  store.set({apiKey:'session-secret'});
  await store.secretQueue;
  assert.equal(store.get('apiKey'),'session-secret');
  await store.upsertPeer({clientId:'client',token:'private-token'});
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/session-secret|private-token/);
  new Logger({dir}).write('warn',['[ipc] session-secret',{apiKey:'private-token'},new Error('private')]);
  assert.doesNotMatch(fs.readFileSync(path.join(dir,'main.log'),'utf8'),/secret|private/);
});

test('扩展密钥迁移、跨工作线程重读、防篡改和删除',async()=>{
  const data = {apiKey:'example-secret',desktopToken:'example-token'};
  const local = {get:async()=>({...data}),set:async patch=>Object.assign(data,patch),
    remove:async keys=>[keys].flat().forEach(k=>delete data[k])};
  let stored;
  const indexedDB={open(){
    const req={result:{close(){},transaction(){
      const tx={objectStore:()=>({get(){
        const read={result:stored};
        queueMicrotask(()=>{read.onsuccess();tx.oncomplete()});
        return read;
      },add(k){stored=k}})};
      return tx;
    }}};
    queueMicrotask(()=>req.onsuccess());
    return req;
  }};
  const open=()=>vm.runInNewContext(fs.readFileSync(require.resolve('../../extension/vault.js'),'utf8')+'\nvault',
    {chrome:{storage:{local}},indexedDB,crypto:require('node:crypto').webcrypto,TextEncoder,TextDecoder});
  const v=open();
  await Promise.all([v.get('apiKey'),v.get('desktopToken')]);
  assert.equal(stored.extractable,false);
  assert.doesNotMatch(JSON.stringify(data),/example-/);
  assert.equal(await open().get('apiKey'),'example-secret');
  assert.equal(await open().get('desktopToken'),'example-token');
  data.apiKeyBox.data[0]^=1;
  await assert.rejects(open().get('apiKey'));
  await v.set('apiKey','');
  assert.equal(await open().get('apiKey'),'');
});
