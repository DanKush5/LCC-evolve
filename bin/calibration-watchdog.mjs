// A calibration trial lives only while its GUI/CLI parent is responsive. Keeping the
// process handle here lets the watchdog stop exactly the model it launched.
import { spawn } from 'node:child_process';
let model, heartbeat=Date.now(), stopping=false;
function stop() {
  stopping=true;
  if (model?.pid && model.exitCode===null && model.signalCode===null) model.kill('SIGKILL');
  else process.exit(0);
}
process.on('disconnect',stop);
process.on('message',msg=>{
  if(msg==='stop')return stop();
  if(msg==='alive'){heartbeat=Date.now();return;}
  if(model || stopping || !msg?.exe || !Array.isArray(msg.args))return;
  model=spawn(msg.exe,msg.args,{stdio:['ignore','ignore','pipe'],windowsHide:true});
  model.stderr.pipe(process.stderr);
  model.once('spawn',()=>{if(process.connected)process.send({pid:model.pid});});
  model.on('error',err=>process.stderr.write(err.message+'\n'));
  model.once('close',(code,signal)=>process.exit(stopping?0:code ?? (signal?1:0)));
});
setInterval(()=>{if(Date.now()-heartbeat>30000)stop();},3000).unref();
