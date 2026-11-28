// A fresh-PC invitation pins publisher artifacts before the worker installs anything.
// Only the small kit archive is read on the orchestrator to compute its digest.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
const options = {headers:{'User-Agent':'local-coder-fleet'}};
async function get(url) {
  const r=await fetch(url,{...options,signal:AbortSignal.timeout(30000)});
  if(!r.ok)throw new Error('Download metadata unavailable ('+r.status+') at '+new URL(url).hostname);
  return r;
}
function asset(a,version) {
  if (!a?.browser_download_url?.startsWith('https://') || !/^sha256:[a-f0-9]{64}$/i.test(a.digest))
    throw new Error('Publisher SHA-256 missing for '+(a?.name || version));
  return {name:a.name,version,url:a.browser_download_url,sha256:a.digest.slice(7),size:a.size};
}
async function nodePackage() {
  const releases=await (await get('https://nodejs.org/dist/index.json')).json();
  const latest=releases.find(r=>r.lts && r.files.includes('win-x64-zip') && Number(r.version.slice(1).split('.')[0])>=20);
  if(!latest)throw new Error('No Windows x64 Node LTS release found');
  const root='https://nodejs.org/dist/'+latest.version+'/', name='node-'+latest.version+'-win-x64.zip';
  const sums=await (await get(root+'SHASUMS256.txt')).text();
  const line=sums.split(/\r?\n/).find(s=>s.trim().split(/\s+/)[1]===name);
  if(!/^[a-f0-9]{64}\s/.test(line || ''))throw new Error('Node archive checksum missing');
  return {name,version:latest.version,url:root+name,sha256:line.slice(0,64)};
}
async function kitPackage(home) {
  let version;
  try{version=execFileSync('git',['rev-parse','HEAD'],{cwd:home,encoding:'utf8',timeout:5000}).trim();}catch{}
  if(!/^[a-f0-9]{40}$/.test(version || ''))throw new Error('Create a fresh-PC invitation from a published kit checkout');
  const repo='DanKush5/LCC-evolve';
  // Older published revisions cannot run the enrollment client.
  await get('https://raw.githubusercontent.com/'+repo+'/'+version+'/bin/join-cli.mjs');
  const url='https://codeload.github.com/'+repo+'/zip/'+version, r=await get(url);
  let size=0;const hash=crypto.createHash('sha256');
  for await(const chunk of r.body){size+=chunk.length;if(size>64*1024*1024)throw new Error('Kit archive exceeds 64 MiB');hash.update(chunk);}
  return {name:'lc-kit.zip',version,url,size,sha256:hash.digest('hex')};
}
export async function downloadManifest(home,cfg,model) {
  const tag=cfg.downloads.llamaCppTag;
  const [node,kit,runtime,git]=await Promise.all([
    nodePackage(),kitPackage(home),
    get('https://api.github.com/repos/'+cfg.downloads.llamaCppRepo+'/releases/tags/'+tag).then(r=>r.json()),
    get('https://api.github.com/repos/git-for-windows/git/releases/latest').then(r=>r.json())
  ]);
  const runtimes=runtime.assets.filter(a=>/^(?:llama-[A-Za-z0-9._-]+|cudart-llama)-bin-win-(?:cpu|cuda-[\d.]+)-x64\.zip$/.test(a.name)).map(a=>asset(a,tag));
  if(!runtimes.length)throw new Error('No signed Windows runtime assets were found');
  return {node,kit,git:asset(git.assets.find(a=>/^MinGit-[\d.]+-64-bit\.zip$/.test(a.name)),git.tag_name),
    runtimes,model:{name:model.file,version:model.sha256.slice(0,12),url:model.url,sha256:model.sha256,size:model.sizeBytes}};
}
