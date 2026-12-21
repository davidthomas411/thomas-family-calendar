const {test}=require('node:test');
const assert=require('node:assert/strict');
const {placeMission,decodeGrid,cellScore}=require('../lib/robot-placement');
const {syncRobots,kindOf}=require('../lib/robot-sync');
const {signGet,appIdFor}=require('../lib/irobot');
// A 2 m x 2 m test house: an L-shaped floor (value 250 = open floor), everything else outside (255).
const grid=(()=>{const rows=40,cols=40,b=Buffer.alloc(rows*cols,255);
  for(let i=0;i<rows;i++)for(let j=0;j<cols;j++){const x=i*0.05,y=j*0.05;if((x>=0.2&&x<1.8&&y>=0.2&&y<0.7)||(x>=0.2&&x<0.7&&y>=0.2&&y<1.8))b[i*cols+j]=250;}
  return {x0:0,y0:0,res:0.05,rows,cols,data:b.toString('base64')};})();
const config={grid,plan:{x1:2,y1:2},roomba:{dock:[0.3,0.3],heading:90,scale:1},braava:{dockRobot:[1,1],theta:90,sx:2,sy:1,t:[0.5,0.5]}};
const lShapeInRobotFrame=(theta)=>{const c=Math.cos(theta),s=Math.sin(theta),out=[];   // floor cells as the robot sees them: rotated about the dock
  for(let x=0.25;x<1.75;x+=0.1)for(let y=0.25;y<0.65;y+=0.1)out.push([x,y]);for(let x=0.25;x<0.65;x+=0.1)for(let y=0.65;y<1.75;y+=0.1)out.push([x,y]);
  return out.map(([x,y])=>[x-0.3,y-0.3]).map(([x,y])=>[c*x+s*y,-s*x+c*y]);};
const umf=(coords,orientation=0,resolution=0.1)=>({maps:[{map_header:{resolution,robot_orientation_rad:orientation},layers:[{layer_type:'coverage',geometry:{coordinates:coords}}]}]});
test('a Roomba run in its own rotated frame lands on the floor when anchored at the dock',()=>{
  const theta=0.6,coords=lShapeInRobotFrame(theta);              // the robot's frame is turned 0.6 rad from the plan
  // the map header's heading gives the first guess; it is off by a few degrees and the fit corrects it
  const placed=placeMission('roomba',umf(coords,(90-(theta*180/Math.PI+5))*Math.PI/180),config);
  assert.equal(placed.cells.length,coords.length*2);assert.ok(placed.fit>0.9,`fit ${placed.fit}`);
  const g=decodeGrid(grid);
  let inside=0;for(let i=0;i<placed.cells.length;i+=2)if(cellScore(g,2-placed.cells[i+1]/100,2-placed.cells[i]/100)>=0)inside++;
  assert.ok(inside/(placed.cells.length/2)>0.97,'the cells land on the floor (a cell rounded to the centimetre may touch the edge)');
});
test('Braava cells use its fixed map transform, in plan centimetres',()=>{
  const placed=placeMission('braava',umf([[1,1],[1.5,1]]),config);
  assert.deepEqual(placed.cells,[150,150,50,150]);   // (1,1) is the dock -> plan (0.5,0.5); (1.5,1) stretches to 1 m and turns 90 degrees -> (0.5,1.5)assert.equal(placed.cell,0.2);
  assert.deepEqual(placeMission('braava',{maps:[]},config),{cells:[],cell:0.1});
});
test('sync stores new runs once, and retries a recent run whose map is not uploaded yet',async()=>{
  const now=Date.UTC(2026,11,19,12)/1000,saved=[],state={};
  const history=[{missionId:'old',startTime:now-5*86400,done:'ok',pmaps:[{P1:'v1'}]},{missionId:'new',startTime:now-3600,done:'ok',pmaps:[{P1:'v2'}]},
    {missionId:'nomap',startTime:now-7200,done:'cncl'},{missionId:'known',startTime:now-9*86400,pmaps:[{P1:'v0'}]}];
  const client={appId:'A',login:async()=>({robots:{ABC:{name:'Roomba',sku:'i355020'},DEF:{name:'Toaster',sku:'x1'}}}),
    getJson:async(s,path)=>path.includes('missionhistory')?history:path.includes('/v1/')&&path.includes('v1/umf')?umf(lShapeInRobotFrame(0)):null};
  const store={knownMissionIds:async()=>new Set(['known']),saveMission:async(m)=>saved.push(m),setState:async(p)=>Object.assign(state,p)};
  const result=await syncRobots({client,store,config,now:now*1000});
  assert.deepEqual(result,{added:2,pending:1});
  assert.deepEqual(saved.map(m=>m.id),['nomap','old']);
  assert.ok(saved[1].cells.length>0);assert.deepEqual(saved[0].cells,[]);
  assert.deepEqual(state.names,{roomba:'Roomba'});
  assert.equal(kindOf('m611320'),'braava');assert.equal(kindOf('i355020'),'roomba');assert.equal(kindOf('x1'),null);
});
test('requests are signed with AWS Signature Version 4, and the app id is stable per account',()=>{
  const h=signGet('https://example.execute-api.us-east-1.amazonaws.com/v1/ABC/missionhistory?b=2&a=1',{AccessKeyId:'AKID',SecretKey:'secret',SessionToken:'tok'},'us-east-1',new Date('2026-12-19T12:00:00Z'));
  assert.equal(h['x-amz-date'],'20261219T120000Z');
  assert.match(h.Authorization,/^AWS4-HMAC-SHA256 Credential=AKID\/20261219\/us-east-1\/execute-api\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
  assert.equal(appIdFor('A@x.com'),appIdFor(' a@X.com'));assert.match(appIdFor('a@x.com'),/^ANDROID-[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
});
test('a Braava run on a map saved turned around lands in the same place, via its own dock',()=>{
  const cfg={...config,braavaFits:[{pmapId:'OLD',dockRobot:[1,1],dockOri:0,theta:90,sx:2,sy:1,t:[0.5,0.5]},{pmapId:'NEW',dockRobot:[0,0],dockOri:0,theta:0,sx:1,sy:1,t:[1,1]}]};
  const withDock=(coords,at,ori)=>({maps:[{map_header:{resolution:0.1,robot_orientation_rad:0},poses2d:[{id:'d',coordinates:at,ori_rad:ori}],typed_poses:{dock_poses:{geometry:{ids:['d']}}},layers:[{layer_type:'coverage',geometry:{coordinates:coords}}]}]});
  const a=placeMission('braava',withDock([[0.5,0]],[0,0],0),cfg,undefined,'NEW').cells;
  const b=placeMission('braava',withDock([[-0.5,0]],[0,0],Math.PI),cfg,undefined,'NEW').cells;   // same spot, frame turned 180 degrees
  assert.deepEqual(a,b);
  assert.deepEqual(placeMission('braava',withDock([[1.5,1]],[1,1],0),cfg,undefined,'OLD').cells,[50,150],'old map keeps its own fit');
  assert.deepEqual(placeMission('braava',withDock([[0.5,0]],[0,0],0),cfg,undefined,'SOMETHING-ELSE').cells,a,'an unknown map uses the newest fit');
});
test('a Braava run that would land mostly outside the house is not drawn',()=>{
  const cfg={...config,braavaFits:[{pmapId:'NEW',dockRobot:[0,0],dockOri:0,theta:0,sx:1,sy:1,t:[1,1]}]};
  const r=placeMission('braava',{maps:[{map_header:{resolution:0.1,robot_orientation_rad:0},layers:[{layer_type:'coverage',geometry:{coordinates:[[5,5],[6,6],[0.1,0.1]]}}]}]},cfg,undefined,'NEW');
  assert.equal(r.unplaced,true);assert.deepEqual(r.cells,[]);
});
