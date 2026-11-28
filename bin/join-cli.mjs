import fs from 'node:fs';
import { HOME, readUser, readCatalog, resolveConfig } from './config.mjs';
import { verifyInvite } from './fleet-identity.mjs';
import { joinWorker, joinStatus } from './fleet-enroll.mjs';
import { setupTools } from './gui-setup.mjs';
import { createInterface } from 'node:readline/promises';

export async function main(file, confirmedFingerprint) {
  const invite=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  const pkg=verifyInvite(invite);
  const config=resolveConfig(), model=readCatalog()[pkg.model?.id];
  if (!model || model.sha256!==pkg.model.sha256 || model.url!==pkg.model.url || config.downloads.llamaCppTag!==pkg.runtime)
    throw new Error('The signed model or runtime differs from the installed kit catalogue. Update the kit before joining.');
  if (confirmedFingerprint !== pkg.fleetId) {
    const rl=createInterface({input:process.stdin,output:process.stdout});
    try {
      console.log('Worker '+pkg.name+' · orchestrator '+pkg.hosts.join(', '));
      console.log('Compare the fingerprint with the orchestrator screen: '+pkg.fleetId);
      if ((await rl.question('Fingerprint matches and you want to enroll this PC? [y/N] ')).trim().toLowerCase()!=='y') return;
    } finally { rl.close(); }
  }
  const first=await joinWorker(HOME,invite,{fingerprint:pkg.fleetId,wake:readUser().worker?.allowWake===true});
  console.log('Verify code '+first.code+' on the orchestrator and approve this worker.');
  const installer=setupTools(HOME);
  installer.install({role:'worker',model:pkg.model.id},pkg.components);
  let bytes=0;
  while(installer.status().state==='running') {
    await new Promise(r=>setTimeout(r,1200));
    const out=installer.status().output;
    if(out.length!==bytes){console.log(out.slice(-450));bytes=out.length;}
  }
  if(installer.status().state!=='done')throw new Error('Installation failed. '+installer.status().output);
  let r;
  do {r=await joinStatus(HOME);if(r.state==='pending')await new Promise(done=>setTimeout(done,2500));}while(r.state==='pending');
  if(r.state!=='approved')throw new Error(r.error || 'Enrollment failed');
  console.log('Worker enrolled. Open Calibration in the worker dashboard to tune this PC.');
}
main(process.argv[2],process.argv[3]).catch(e=>{console.error(e.message);process.exitCode=1;});
