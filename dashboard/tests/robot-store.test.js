const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createStore}=require('../lib/robot-store');
// A stand-in for @vercel/blob and fetch: blobs live in a Map keyed by pathname; URLs are fake.
const fakeBlob=()=>{
  const blobs=new Map();let n=0,clock=1e12;
  const lib={
    async put(pathname,body,opts){const key=opts.addRandomSuffix?pathname.replace(/(\.[a-z]+)$/,`-${++n}$1`):pathname; /* Vercel puts the suffix before the extension */ if(!opts.addRandomSuffix&&blobs.has(key)&&!opts.allowOverwrite)throw Error('exists');blobs.set(key,{body:Buffer.from(body),type:opts.contentType,at:++clock});return {url:`https://blob.test/${key}`};},
    async head(pathname){if(!blobs.has(pathname)){const e=Error('not found');e.name='BlobNotFoundError';throw e;}return {url:`https://blob.test/${pathname}`};},
    async del(urls){for(const url of [].concat(urls))blobs.delete(url.replace('https://blob.test/',''));},
    async list({prefix}){return {blobs:[...blobs.entries()].filter(([k])=>k.startsWith(prefix)).map(([k,b])=>({pathname:k,url:`https://blob.test/${k}`,uploadedAt:new Date(b.at).toISOString()}))};},
  };
  globalThis.fetch=async(url)=>{const b=blobs.get(url.replace('https://blob.test/',''));return b?{ok:true,json:async()=>JSON.parse(b.body.toString()),arrayBuffer:async()=>b.body}:{ok:false};};
  return {lib,blobs};
};
test('missions accumulate in one blob, newest first, and known ids are reported',async()=>{
  const {lib}=fakeBlob();const store=createStore(lib);
  assert.deepEqual([...await store.knownMissionIds()],[]);
  await store.saveMission({id:'a',start:100,cells:[]});await store.saveMission({id:'b',start:200,cells:[]});await store.saveMission({id:'a',start:100,cells:[1,2]});
  const fresh=createStore(lib);
  assert.deepEqual((await fresh.listMissions(0)).map(m=>m.id),['b','a']);
  assert.deepEqual((await fresh.listMissions(150)).map(m=>m.id),['b']);
  assert.deepEqual((await fresh.listMissions(0))[1].cells,[1,2],'a resave replaces the run');
  assert.deepEqual([...await fresh.knownMissionIds()].sort(),['a','b']);
});
test('state merges patches',async()=>{
  const {lib}=fakeBlob();const store=createStore(lib);
  await store.setState({names:{roomba:'Roomba'}});await store.setState({lastSyncAt:5});
  assert.deepEqual(await createStore(lib).getState(),{names:{roomba:'Roomba'},lastSyncAt:5});
});
test('assets get an unguessable URL, are served by name, and the old copy is deleted on replace',async()=>{
  const {lib,blobs}=fakeBlob();const store=createStore(lib);
  await store.putAsset('floorplan','image/jpeg',Buffer.from('v1'),'111');
  assert.deepEqual(await store.assetVersions(),{floorplan:'111'});
  const a=await store.getAsset('floorplan');assert.equal(a.content_type,'image/jpeg');assert.equal(a.data.toString(),'v1');
  assert.ok([...blobs.keys()].some(k=>/^robots\/files\/floorplan-\d+\.jpg$/.test(k)));
  await store.putAsset('floorplan','image/jpeg',Buffer.from('v2'),'222');
  assert.equal((await store.getAsset('floorplan')).data.toString(),'v2');
  assert.equal([...blobs.keys()].filter(k=>k.startsWith('robots/files/floorplan')).length,1,'only the new copy remains');
  assert.equal(await store.getAsset('missing'),null);
});
test('a JSON document keeps only its newest copy after each write',async()=>{
  const {lib,blobs}=fakeBlob();const store=createStore(lib);
  await store.setState({a:1});await store.setState({b:2});await store.setState({c:3});
  assert.deepEqual(await createStore(lib).getState(),{a:1,b:2,c:3});
  assert.equal([...blobs.keys()].filter(k=>k.startsWith('robots/state/')).length,1);
});
