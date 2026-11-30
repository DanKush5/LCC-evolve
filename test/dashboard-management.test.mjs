import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { activityHistory,ranges } from '../bin/activity-history.mjs';
import { enrollment,joinWorker,joinStatus } from '../bin/fleet-enroll.mjs';
import { verifyInvite,identity } from '../bin/fleet-identity.mjs';
import { resolveConfig,readUser,writeUser,loadSchema } from '../bin/config.mjs';
import { buildPayload } from '../bin/gui-lib.mjs';
import { applyUserChanges } from '../bin/gui-validate.mjs';
import { isBlocked,setPause,runWorker } from '../bin/worker.mjs';
import { machineAction,workerAction } from '../bin/gui-fleet.mjs';
import { startServer } from '../bin/caltrial.mjs';
import { once } from 'node:events';
import * as fleet from '../bin/fleet.mjs';
import { applyCalibration,undoCalibration } from '../bin/calibration-state.mjs';

function home(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lc-dashboard-'));
  fs.cpSync(new URL('../config',import.meta.url),path.join(dir,'config'),{recursive:true});
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  return dir;
}
test('activity history survives restart, excludes old data and leaves missing GPU readings absent',t=>{
  const dir=home(t), end=Date.UTC(2026,8,20,1);
  const h=activityHistory(dir);
  h.record('local',end-ranges.week-86400e3,null,{gpuPct:67,slots:6});
  h.record('local',end-2*60000,null,{slots:0});
  h.record('local',end-60000,null,{gpuPct:0,slots:2});
  h.record('../../worker',end-60000,null,{slots:7});
  const read=activityHistory(dir).read;
  for(const range of Object.keys(ranges)) {
    const s=read('local',range,end);
    assert.ok(s.points.length>0 && s.points.every(p=>p.at>=end-ranges[range]));
    assert.equal(s.points.at(-1).gpuPct,0);
    assert.equal(read('../../worker',range,end).points.at(-1).slots,7);
  }
  assert.equal(read('local','hour',end).points[0].gpuPct,undefined);
  assert.equal(fs.readdirSync(path.join(dir,'state','activity-history')).length,2);
});
test('first-run survives calibration, Apply completes setup, every setting has help, an example and an application time',t=>{
  const dir=home(t);writeUser({calibration:{values:{server:{parallel:3}}}},dir);
  assert.equal(buildPayload(dir).firstRun,true);
  const result=applyUserChanges(dir,{setupDone:true,fleet:{enabled:true,useLocal:false}});
  assert.ok(result.ok);writeUser(result.user,dir);
  const config=buildPayload(dir);
  assert.equal(config.firstRun,false);assert.equal(config.localModel,false);
  for(const [k,v] of Object.entries(loadSchema(dir).keys)) {
    assert.ok(v.help && v.appliesTo && v.example!=null,k);
  }
  assert.equal(applyUserChanges(dir,{set:{harness:'custom'}}).ok,false);
  assert.equal(applyUserChanges(dir,{set:{'loopV4.temperatures':['abc']}}).ok,false);
});
test('undo restores previous calibration without dropping later user edits',t=>{
  const dir=home(t),cfg=resolveConfig({home:dir});
  applyCalibration(dir,{modelId:cfg.server.modelId,mode:'quick',values:{server:{parallel:6}},table:[]});
  const u=readUser(dir);u.gui={port:57200};writeUser(u,dir);
  undoCalibration(dir);
  assert.deepEqual(readUser(dir),{gui:{port:57200}});
});
test('signed invitations pin TLS, burn the token and require owner approval',async t=>{
  const manager=home(t),worker=home(t);
  writeUser({fleet:{enabled:true,useLocal:false,enrollPort:0}},manager);
  writeUser({worker:{host:'127.0.0.1',port:45997},power:{serviceHours:''}},worker);
  const service=enrollment(manager);t.after(()=>service.close());
  const invite=await service.invite('gpu-pc'), fp=invite.package.fleetId;
  assert.throws(()=>verifyInvite({...invite,package:{...invite.package,name:'other'}}),/signature/i);
  assert.throws(()=>verifyInvite(invite,invite.package.expires),/expired/i);
  await assert.rejects(joinWorker(worker,invite,{fingerprint:'wrong'}),/fingerprint/);
  const pending=await joinWorker(worker,invite,{fingerprint:fp});
  assert.equal((await joinStatus(worker)).state,'pending');
  await assert.rejects(joinWorker(worker,invite,{fingerprint:fp}),/used/);
  const [r]=service.pending();assert.ok(r.ip && r.hardware);
  assert.equal(readUser(manager).fleet.machines,undefined);
  assert.throws(()=>service.decide({id:r.id,action:'approve',code:'wrong'}),/code/);
  service.decide({id:r.id,action:'approve',code:pending.code,capacity:4});
  assert.equal(service.pending().length,0);
  // The fixture worker performs only lifecycle bookkeeping when called by joinStatus.
  fs.mkdirSync(path.join(worker,'bin'));fs.writeFileSync(path.join(worker,'bin','lc.mjs'),'process.exitCode=0;');
  assert.equal((await joinStatus(worker)).state,'approved');
  const m=readUser(manager).fleet.machines[0];
  const credentials=fleet.machineKey(manager,resolveConfig({home:manager}),m);
  assert.equal(credentials.token,fs.readFileSync(path.join(worker,readUser(worker).worker.keyFile),'utf8'));
  assert.equal(credentials.ca,identity(worker,'worker').cert);
  assert.ok(m.model.tasks===4 && m.wake===false);
});
test('day-off allows only explicit resume; a local block survives new traffic, restart and allow-enrollment',async t=>{
  const dir=home(t);fs.mkdirSync(path.join(dir,'secrets'));fs.writeFileSync(path.join(dir,'secrets','fleet-key.txt'),'a'.repeat(64));
  writeUser({worker:{host:'127.0.0.1',port:0,tls:true},power:{serviceHours:''}},dir);
  const cfg=resolveConfig({home:dir});let up=true;
  const deps={isUp:async()=>up,startServer:async()=>{up=true;return true;},stopServer:()=>{up=false;},hostSamples:{read:()=>({sampleCount:1}),stop(){}}};
  const w=await runWorker(cfg,dir,deps,{log:()=>{}});t.after(w.shutdown);
  const key={token:'a'.repeat(64),ca:identity(dir,'worker').cert};
  const call=(method,route)=>fleet.request('https://127.0.0.1:'+w.port+route,{method,key});
  assert.equal((await call('POST','/control/stop')).status,200);assert.equal(up,false);
  assert.equal((await call('POST','/model/start')).json.ok,false);
  assert.equal((await call('POST','/control/start')).json.ok,true);assert.equal(up,true);
  setPause(dir,{mode:'game'});
  assert.equal((await call('POST','/control/start')).status,409);
  assert.equal((await call('POST','/control/power-off')).status,403);
  assert.equal((await workerAction(dir,'block')).status,200);
  for(const [method,route] of [['GET','/status'],['GET','/telemetry'],['POST','/control/start'],['POST','/model/start'],['POST','/job'],['POST','/sync/plan']]) {
    assert.equal((await call(method,route)).status,403,route);
  }
  assert.ok(isBlocked(dir));assert.equal((await workerAction(dir,'resume')).status,409);
  await workerAction(dir,'allow-join');assert.equal((await call('GET','/telemetry')).status,403);
});

test('trial watchdog releases its model when the parent connection closes', async t => {
  const cfg = resolveConfig({home:home(t)});
  cfg.server.exe = process.execPath;
  const trial = startServer({cfg,model:'mock',port:0,exeArgs:['-e','setInterval(()=>{},1000)','--']});
  t.after(trial.stop);
  const [{pid}] = await once(trial.proc,'message');
  assert.doesNotThrow(()=>process.kill(pid,0));
  const closed = once(trial.proc,'exit');
  trial.proc.disconnect();
  await closed;
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});

test('manual wake honors manager, machine and reported worker consent',async t => {
  const dir = home(t);
  const m = {name:'Alder',host:'127.0.0.1',mac:'00:11:22:33:44:55',serviceHours:''};
  const request = async (wake, machine) => {
    writeUser({fleet:{enabled:true,useLocal:false,wake,machines:[machine]}},dir);
    return machineAction(dir,m.name,'wake');
  };
  assert.equal((await request({enabled:false},m)).status,409);
  assert.equal((await request({enabled:true},{...m,wake:false})).status,409);
  fleet.rememberWakePolicy(dir,m.name,false);
  assert.equal((await request({enabled:true},m)).status,409);
  fleet.rememberBlock(dir,m);
  assert.equal((await request({enabled:true},m)).status,404);
});

test('Skip setup still saves when the saved file already holds a setting this install does not know', t => {
  const dir = home(t); writeUser({ monitor: { noSuchKeyFromAnotherVersion: 1 } }, dir);
  const result = applyUserChanges(dir, { setupDone: true });
  assert.ok(result.ok, JSON.stringify(result.errors));
  writeUser(result.user, dir);
  assert.equal(buildPayload(dir).firstRun, false);
  // a NEW invalid setting is still refused
  assert.equal(applyUserChanges(dir, { set: { 'nope.nothing': 1 } }).ok, false);
});
