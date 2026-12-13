'use strict';

// IndexedDB 持久化不可导出的 CryptoKey。密文复制到另一配置目录时不能单独使用。
const vault = (() => {
  const local = chrome.storage.local;
  let pending = Promise.resolve();
  function serial(task) {
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
  }

  async function keyForProfile() {
    const db = await new Promise((resolve,reject) => {
      const req = indexedDB.open('ait-vault',1);
      req.onupgradeneeded = () => req.result.createObjectStore('keys');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const candidate = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
      return await new Promise((resolve,reject) => {
        const tx = db.transaction('keys','readwrite');
        const store = tx.objectStore('keys');
        const req = store.get('v1');
        req.onsuccess = () => { if (!req.result) store.add(candidate,'v1'); };
        tx.oncomplete = () => resolve(req.result || candidate);
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  }

  let key;
  const encoder = new TextEncoder();
  const params = (name,iv) => ({name:'AES-GCM',iv,additionalData:encoder.encode(name)});
  async function write(name,value) {
    if (!value) return local.remove([name,name+'Box']);
    key ||= await keyForProfile();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(params(name,iv),key,encoder.encode(value));
    await local.set({[name+'Box']:{iv:[...iv],data:[...new Uint8Array(data)]}});
    await local.remove(name);
  }

  async function read(name) {
    const stored = await local.get([name,name+'Box']);
    const box = stored[name+'Box'];
    if (!box) {
      if (Object.hasOwn(stored,name)) await write(name,stored[name]);
      return stored[name] || '';
    }
    key ||= await keyForProfile();
    const bytes = await crypto.subtle.decrypt(params(name,new Uint8Array(box.iv)),key,new Uint8Array(box.data));
    if (Object.hasOwn(stored,name)) await local.remove(name);
    return new TextDecoder().decode(bytes);
  }
  const get = name => serial(() => read(name));
  const set = (name,value) => serial(() => write(name,value));
  return {get,set};
})();
