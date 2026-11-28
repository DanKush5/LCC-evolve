import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { probeHardware } from './hwprobe.mjs';
import { addresses } from './fleet-identity.mjs';
import { readCatalog, resolveConfig } from './config.mjs';

const run = promisify(execFile);
export function setupTools(home) {
  let progress = { state:'idle', output:'' };
  return {
    async check() {
      const hw = probeHardware({home,persist:false,refresh:true});
      const disk = fs.statfsSync(home);
      let windows = null;
      if (process.platform === 'win32') try {
        const ps = "$ErrorActionPreference='SilentlyContinue';[pscustomobject]@{powerPlan=(powercfg /getactivescheme | Out-String).Trim();hyperV=([string](Get-Service vmms -ErrorAction SilentlyContinue).Status);startupTask=([string](Get-ScheduledTask -TaskName 'LC fleet worker' -ErrorAction SilentlyContinue).State);adapters=@(Get-NetAdapterPowerManagement | ForEach-Object { $_.Name + ' · magic packet ' + $_.WakeOnMagicPacket + ' · pattern ' + $_.WakeOnPattern });firewall=@(Get-NetFirewallRule -DisplayName 'LC fleet *' | Where-Object Enabled -eq True | Select-Object -Expand DisplayName)} | ConvertTo-Json -Compress";
        windows = JSON.parse((await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,timeout:10000})).stdout);
      } catch {}
      return {hw, diskGB:Math.floor(disk.bavail*disk.bsize/1e9), ips:addresses().map(n=>n.address), windows, workerAccount: process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' + os.userInfo().username : os.userInfo().username,
        adminScript:fs.readFileSync(new URL('../setup/lc-admin-setup.ps1',import.meta.url),'utf8'),
        canInstall:process.platform === 'win32', node:process.execPath, home};
    },
    async disableWake() {
      if (process.platform!=='win32') throw new Error('Disable network wake in this system’s adapter and firmware settings');
      const script=path.join(home,'setup','lc-admin-setup.ps1').replace(/'/g,"''");
      const args = `'-NoProfile -ExecutionPolicy Bypass -File "${script}" -HardwareWake Disable'`;
      const ps="$p=Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList "+args+"; exit $p.ExitCode";
      await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,timeout:120000});
      return {output:'Adapter command completed. Check adapter status and firmware wake settings before switching the PC off.'};
    },
    status:() => progress,
    install({role,model},components) {
      if (progress.state === 'running') throw new Error('Installation already running');
      if (process.platform !== 'win32') throw new Error('The component installer requires Windows');
      const cfg = resolveConfig({home}), catalog = readCatalog(home);
      if (!['single','worker','orchestrator'].includes(role)) throw new Error('Unknown install role');
      const args = ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(home,'setup.ps1'),'-Profile',role,'-Unattended','-Skip','Permissions,Vm,Finish'];
      if (role !== 'orchestrator' && model) {
        if (!Object.hasOwn(catalog,model)) throw new Error('Select a catalogue model for download');
        args.push('-Model',model);
      }
      progress = {state:'running',output:''};
      let manifest;
      if (components) {
        manifest=path.join(home,'state','joined-components.json');
        fs.mkdirSync(path.dirname(manifest),{recursive:true});
        fs.writeFileSync(manifest,JSON.stringify(components));
      }
      const proc = spawn('powershell.exe',args,{cwd:home,windowsHide:true,env:{...process.env,LC_SETUP_PROVIDER:cfg.profile,LC_JOIN_MANIFEST:manifest || ''}});
      const log = msg => { progress.output = (progress.output + msg).slice(-6000); };
      proc.stdout.on('data',log); proc.stderr.on('data',log);
      proc.on('error',e=>log(e.message)); proc.on('close',code=>{progress.state=code===0?'done':'error';});
      return progress;
    }
  };
}
