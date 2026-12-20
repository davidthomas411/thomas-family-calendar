const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createNav,newAnimal,locomote,dogLying,firstReplayableDay,snapTo,lastCleaned,morningAfter,groupByDay,runsInRange,describe,dayKey,planRoute,stepKitten,stepDog,blocksRobot}=require('../robots');
const at=(iso)=>new Date(iso).getTime()/1000;
const many=Array(600).fill(1);
const runs=[
  {id:'a',robot:'roomba',start:at('2026-12-17T15:00:00'),done:'stuck',runM:34,sqft:203,cells:many,fit:0.9},
  {id:'b',robot:'braava',start:at('2026-12-17T17:00:00'),done:'ok',runM:60,sqft:150,cells:many},
  {id:'c',robot:'roomba',start:at('2026-12-05T10:00:00'),done:'ok',runM:44,sqft:264,cells:[],fit:0.4},
];
test('runs are grouped by local day, newest first',()=>{
  const days=groupByDay(runs);
  assert.deepEqual(days.map(d=>d.day),['2026-12-17','2026-12-05']);
  assert.deepEqual(days[0].runs.map(r=>r.id),['b','a']);
  assert.equal(dayKey(runs[2].start),'2026-12-05');
});
test('a range covers the chosen day and the days before it',()=>{
  assert.deepEqual(runsInRange(runs,'2026-12-17',1).map(r=>r.id),['a','b']);
  assert.deepEqual(runsInRange(runs,'2026-12-17',30).map(r=>r.id),['a','b','c']);
  assert.deepEqual(runsInRange(runs,'2026-12-16',7),[]);
});
test('a run is described in plain words, including a missing map',()=>{
  const names={roomba:'Roomba',braava:'Braava jet'};
  assert.match(describe(runs[0],names),/^Roomba · .* · Got stuck · 34 min cleaning · 203 sq ft$/);
  assert.match(describe(runs[2],names),/Finished .* no map saved$/);
  assert.match(describe({...runs[2],cells:many},names),/placement uncertain$/);
});
test('the replay route starts and ends at the dock and reaches every cleaned patch',()=>{
  const cells=[];for(let x=0;x<300;x+=10)for(let y=0;y<200;y+=10)cells.push(100+x,100+y);
  const {route,reveal}=planRoute(cells,[1,1]);
  assert.deepEqual(route[0],[100,100]);assert.deepEqual(route.at(-1),[100,100]);
  assert.equal(reveal.length,cells.length/2);
  assert.ok(Math.min(...reveal)>=1&&Math.max(...reveal)===route.length-2);
  const hops=route.slice(1,-1).map((p,i)=>Math.hypot(p[0]-route[i][0],p[1]-route[i][1]));
  assert.ok(hops.filter(h=>h>61).length<=3,'the robot should mostly move to a neighbouring patch');
});
test('an animal turns before it moves, speeds up gradually and arrives without overshooting',()=>{
  const a=newAnimal(0,0,Math.PI,'walk');const p={turnRate:8,turnTolerance:1.1,accel:700,decel:1100,arrive:8,slowRadius:70,stride:24};
  locomote(a,{x:300,y:0},150,0.05,p);
  assert.ok(Math.hypot(a.x,a.y)<2,'facing the wrong way, it turns on the spot first');
  let steps=0;while(!locomote(a,{x:300,y:0},150,0.05,p)&&steps<400)steps++;
  assert.ok(steps<120&&steps>20,`took ${steps} steps`);assert.ok(a.x<=300&&a.x>290);assert.ok(a.phase>5,'gait phase advanced with distance');
});
test('a kitten trails the robot, and bolts when the robot drives at it',()=>{
  const robot={x:0,y:0,heading:0,speed:0};
  const behind=Object.assign(newAnimal(-300,0,0,'stalk'),{timer:9,side:1,gap:85,sprite:'cat1'});
  for(let i=0;i<120;i++)stepKitten(behind,robot,0.05,60,()=>0.5);
  assert.ok(Math.hypot(behind.x,behind.y)<110,'it closes in to trail the robot');assert.ok(['stalk','sit','freeze'].includes(behind.state));
  const ahead=Object.assign(newAnimal(60,0,0,'stalk'),{timer:9,side:1,gap:85,sprite:'cat1'});
  stepKitten(ahead,robot,0.05,60,()=>0.5);assert.equal(ahead.state,'flee');
  for(let i=0;i<24;i++)stepKitten(ahead,robot,0.05,60,()=>0.5);
  assert.ok(ahead.x>120,`it runs away from the robot (x=${ahead.x.toFixed(0)})`);
  for(let i=0;i<60;i++)stepKitten(ahead,robot,0.05,60,()=>0.5);
  assert.ok(['lookback','sit','stalk','freeze'].includes(ahead.state),'then stops and looks back');
});
test('the dog settles on the route, blocks the robot, then gets up and shuffles off',()=>{
  const route=Array.from({length:60},(_,i)=>[i*30,0]),robot={x:0,y:0,heading:0,speed:0};
  const dog=Object.assign(newAnimal(200,200,0,'pick'),{spot:-1});
  for(let i=0;i<600&&dog.state!=='lie';i++)stepDog(dog,robot,route,0,0.05,60,()=>0);
  assert.equal(dog.state,'lie');assert.ok(dogLying(dog));
  assert.ok(dog.spot>=20&&Math.hypot(dog.x-route[dog.spot][0],dog.y-route[dog.spot][1])<45,'it lies near the spot it picked, well ahead of the robot');
  robot.x=dog.x-50;robot.y=dog.y;assert.equal(blocksRobot(dog,robot),true);
  stepDog(dog,robot,route,12,0.05,60,()=>0);assert.equal(dog.state,'startle');
  for(let i=0;i<40&&blocksRobot(dog,robot);i++)stepDog(dog,robot,route,12,0.05,60,()=>0);
  assert.equal(blocksRobot(dog,robot),false,'it gets out of the way within two seconds');
  for(let i=0;i<400&&dog.state!=='lie';i++)stepDog(dog,robot,route,12,0.05,60,()=>0);
  assert.equal(dog.state,'lie');assert.ok(Math.hypot(dog.x-robot.x,dog.y-robot.y)>100,'it ends up out of the way');
});
test('the home card names the last run, and the map shows itself once the morning after',()=>{
  const cells=Array(300).fill(1),names={roomba:'Roomba'};
  const ran=[{robot:'roomba',start:at('2026-12-17T15:00:00'),cells},{robot:'roomba',start:at('2026-12-18T09:00:00'),cells:[]}];
  assert.equal(lastCleaned(ran,names,new Date('2026-12-18T08:00:00')).text,'Roomba cleaned yesterday');
  assert.equal(lastCleaned(ran,names,new Date('2026-12-20T08:00:00')).text,'Roomba cleaned 3 days ago');
  assert.equal(lastCleaned([],names),null);
  assert.ok(morningAfter(ran,new Date('2026-12-18T07:30:00'),''));
  assert.equal(morningAfter(ran,new Date('2026-12-18T07:30:00'),'2026-12-18'),null,'only once per day');
  assert.equal(morningAfter(ran,new Date('2026-12-18T14:00:00'),''),null,'mornings only');
  assert.equal(morningAfter(ran,new Date('2026-12-19T07:30:00'),''),null,'nothing cleaned the day before');
});
test('animals keep to the cleaned floor',()=>{
  const snap=snapTo([[0,0],[30,0],[60,0]]);
  assert.deepEqual(snap({x:40,y:5}),{x:40,y:5},'already on the floor');
  assert.deepEqual(snap({x:200,y:150}),{x:60,y:0},'pulled back from beyond a wall');
});
test('the map opens on the newest day whose run is big enough to replay',()=>{
  const big=Array(600).fill(1),tiny=Array(40).fill(1);
  const days=groupByDay([{id:'t',robot:'braava',start:at('2026-12-19T14:00:00'),cells:tiny},{id:'r',robot:'roomba',start:at('2026-12-17T12:00:00'),cells:big}]);
  assert.equal(firstReplayableDay(days),1);
  assert.equal(firstReplayableDay(groupByDay([{id:'t',robot:'braava',start:at('2026-12-19T14:00:00'),cells:tiny}])),0,'falls back to the newest day');
  assert.match(describe({robot:'braava',start:at('2026-12-19T14:00:00'),done:'cncl',runM:2,sqft:1,cells:tiny},{braava:'Braava jet'}),/too short to replay$/);
});
// A 10 x 6 cell room (10 cm cells) split by a wall at column 5 with a doorway at row 4.
const testWalk=(()=>{const cols=10,rows=6,b=Buffer.alloc(Math.ceil(cols*rows/8));
  for(let r=0;r<rows;r++)for(let c=0;c<cols;c++){const k=r*cols+c;if(c!==5||r===4)b[k>>3]|=1<<(k&7);}
  return {cell:10,cols,rows,data:b.toString('base64')};})();
test('the navigator knows walls, finds the doorway, and refuses steps into a wall',()=>{
  const nav=createNav(testWalk);
  assert.equal(nav.walkable({x:55,y:15}),false,'the wall');assert.equal(nav.walkable({x:55,y:45}),true,'the doorway');
  assert.equal(nav.clear({x:15,y:15},{x:85,y:15}),false,'no straight line through the wall');
  const p=nav.path({x:15,y:15},{x:85,y:15});
  assert.ok(p.some(q=>Math.floor(q.y/10)===4&&Math.floor(q.x/10)===5),'the path goes through the doorway');
  const who={x:45,y:15};nav.constrain(Object.assign(who,{x:56,y:15}),{x:45,y:15});
  assert.deepEqual([who.x,who.y],[45,15],'a step into the wall is refused');
  assert.ok(nav.walkable(nav.nearest({x:55,y:15})),'a point in the wall snaps to open floor');
  assert.equal(nav.clear({x:15,y:15},{x:30,y:20}),true,'a line ending exactly on a cell corner is fine');
});
test('an animal walking to the far side goes round through the doorway, never into the wall',()=>{
  const nav=createNav(testWalk),p={turnRate:8,turnTolerance:1.1,accel:700,decel:1100,arrive:6,slowRadius:40,stride:24};
  const a=Object.assign(newAnimal(15,15,0,'walk'),{nav});let arrived=false;
  for(let i=0;i<600&&!arrived;i++){const prev={x:a.x,y:a.y};arrived=locomote(a,{x:85,y:15},120,1/30,p);nav.constrain(a,prev);assert.ok(nav.walkable(a),`stayed on open floor (step ${i})`);}
  assert.ok(arrived,'it reached the other side');
});
