import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readUser, writeUser, setKey, getKey, resolveConfig } from './config.mjs';

const file = (home,name) => path.join(home,'state','calibration',name+'.json');
export function saveStage(home,name,value) {
  const dest=file(home,name);fs.mkdirSync(path.dirname(dest),{recursive:true});
  const tmp=dest+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600});fs.renameSync(tmp,dest);
}
export function stage(home,name) {
  try{return JSON.parse(fs.readFileSync(file(home,name),'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export function stageKey(home,hw,model) {
  const stat=fs.statSync(model,{throwIfNoEntry:false});
  const {calibration,...settings}=readUser(home);
  return crypto.createHash('sha256').update(JSON.stringify([hw,model,stat?.mtimeMs,settings])).digest('hex');
}
export function applyCalibration(home,result) {
  const user=readUser(home), cfg=resolveConfig({home,user}), values=structuredClone(result.values);
  if(cfg.server.modelId!==result.modelId)throw new Error('Model changed during calibration. Run calibration again.');
  for(const key of cfg.locked) { const held=getKey(cfg,key); if(held!==undefined)setKey(values,key,held); }
  if(!cfg.locked.includes('compact.thresholdTokens')) {
    const ctx=values.server?.ctx ?? cfg.server.ctx, slots=values.coordination?.maxActiveTasks ?? cfg.coordination.maxActiveTasks;
    setKey(values,'compact.thresholdTokens',Math.min(cfg.compact.thresholdTokens,Math.floor(ctx/slots*0.5)));
  }
  const id=crypto.randomUUID();
  saveStage(home,'before',{id,user});
  user.calibration={id,at:new Date().toISOString(),model:result.modelId,hw:result.hw,mode:result.mode,
    score:result.score,values,locked:cfg.locked,report:{table:result.table,bench:result.bench,throughputBySlots:result.throughputBySlots,estimates:result.estimates}};
  writeUser(user,home);
}
export function undoCalibration(home) {
  const backup=stage(home,'before'), user=readUser(home);
  if(!backup || user.calibration?.id!==backup.id)throw new Error('No matching calibration backup');
  if(backup.user.calibration)user.calibration=backup.user.calibration;else delete user.calibration;
  writeUser(user,home);
}
export function onBattery() {
  if(process.platform==='win32') {
    const state=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      'Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus.ToString()'],{encoding:'utf8',windowsHide:true,timeout:10000});
    return state.trim()==='Offline';
  }
  const dir='/sys/class/power_supply';
  return fs.existsSync(dir) && fs.readdirSync(dir).some(n=>{
    try{return fs.readFileSync(path.join(dir,n,'status'),'utf8').trim()==='Discharging';}catch{return false;}
  });
}

export function calibrationActive(home) {
  try {
    const pid=Number(fs.readFileSync(file(home,'active'),'utf8'));
    if(!Number.isInteger(pid) || pid<=0)return false;
    process.kill(pid,0);return true;
  } catch(e) { return e.code==='EPERM'; }
}
export async function exclusiveCalibration(home,run) {
  const dest=file(home,'active');
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  try { fs.writeFileSync(dest,String(process.pid),{flag:'wx'}); }
  catch(e) {
    if(e.code!=='EEXIST')throw e;
    if(calibrationActive(home) || Date.now()-fs.statSync(dest).mtimeMs<5000) return {error:'Another calibration is running'};
    fs.unlinkSync(dest);return exclusiveCalibration(home,run);
  }
  try{return await run();}finally{fs.rmSync(dest,{force:true});}
}
