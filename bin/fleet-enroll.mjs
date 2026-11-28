import { downloadManifest } from './fleet-downloads.mjs';
import { withLock } from './coord.mjs';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { revoked } from './fleet.mjs';
import { addresses, digest, fingerprint, identity, verifyInvite, machineKeyPath } from './fleet-identity.mjs';
import { readUser, writeUser, readCatalog, resolveConfig } from './config.mjs';
import { sendJson, readBody, runLc } from './gui-http.mjs';
import { isBlocked, blockFile, setPause } from './worker.mjs';
import { setupTools } from './gui-setup.mjs';

const hour = 3600000;
const secret = () => crypto.randomBytes(32).toString('hex');
const safeName = n => typeof n === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(n) && !['local','all','constructor','prototype'].includes(n.toLowerCase());
const macOk = mac => /^([a-f\d]{2}:){5}[a-f\d]{2}$/i.test(mac) && mac !== '00:00:00:00:00:00';
const sameSubnet=(local,remote,mask)=>net.isIPv4(remote) && local.split('.').every((octet,i)=>
  (+octet & +mask.split('.')[i]) === (+remote.split('.')[i] & +mask.split('.')[i]));
const clean = v => String(v ?? '').slice(0,180);
function save(file, data) {
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), {mode:0o600});
  fs.renameSync(tmp,file);
}
function load(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export function enrollment(home) {
  const store = path.join(home,'secrets','enrollments','requests.json');
  const read = () => {
    const db = load(store,{ invites:{}, requests:{}, blocked:[] });
    for (const [id,v] of Object.entries(db.invites)) if (v.expires <= Date.now()) delete db.invites[id];
    for (const [id,v] of Object.entries(db.requests)) if (v.expires <= Date.now()) delete db.requests[id];
    return db;
  };
  let server, opening, closed = false;
  const cfg = () => resolveConfig({home});
  const active = () => cfg().fleet?.enabled === true;
  function audit(action, id) {
    const dir = path.join(home,'logs'); fs.mkdirSync(dir,{recursive:true});
    fs.appendFileSync(path.join(dir,'fleet-enrollment.jsonl'), JSON.stringify({at:new Date().toISOString(),action,id,approver:os.userInfo().username})+'\n');
  }
  async function handle(req,res) {
    try {
      if (!active() || req.method !== 'POST' || !['/enroll','/decision'].includes(req.url)) return sendJson(res,404,{error:'Unknown enrollment request'});
      const b = await readBody(req,32768), db = read();
      if (req.url === '/decision') {
        const r = db.requests[b.id];
        if (!r || typeof b.proof !== 'string' || digest(b.proof) !== r.proof) return sendJson(res,403,{error:'Request expired or unknown'});
        const result = {state:r.state, code:r.code, name:r.name};
        if (r.state === 'approved') result.key = fs.readFileSync(machineKeyPath(home,b.id),'utf8').trim();
        return sendJson(res,200,result);
      }
      const hashed = digest(String(b.token)), inv = db.invites[hashed];
      if (!inv) return sendJson(res,403,{error:'Invitation expired or already used'});
      delete db.invites[hashed]; save(store,db);
      const ip = req.socket.remoteAddress.replace(/^::ffff:/,'');
      if (!net.isIP(ip) || !Array.isArray(b.macs) || !Array.isArray(b.ips) || !/^[a-f0-9]{64}$/.test(b.proof) ||
          !Number.isInteger(b.port) || b.port < 1 || b.port > 65535) return sendJson(res,400,{error:'Invalid worker details'});
      const macs = b.macs.filter(macOk).slice(0,12);
      if (macs.some(m => db.blocked.includes(m.toLowerCase()))) return sendJson(res,403,{error:'Worker blocked'});
      fingerprint(b.cert);
      const id = crypto.randomBytes(16).toString('hex'), code = crypto.randomInt(1000000).toString().padStart(6,'0');
      const r = {id, code, name:inv.name, ip, ips:b.ips.filter(net.isIP).slice(0,12), macs, port:b.port,
        cert:b.cert, proof:digest(b.proof), state:'pending', expires:Date.now()+hour, created:inv.created,
        computer:clean(b.computer), user:clean(b.user), os:clean(b.os), hardware:clean(b.hardware), diskGB:Number.isFinite(b.diskGB)?b.diskGB:null,hyperV:clean(b.hyperV),wakeAdapters:clean(b.wakeAdapters),
        nearExpiry:inv.expires-Date.now()<hour, wake:b.wake === true};
      db.requests[id] = r; save(store,db);
      return sendJson(res,200,{id,code,state:'pending'});
    } catch (err) { if (!res.destroyed) sendJson(res,400,{error:err.message}); }
  }
  async function listen() {
    if (closed) throw new Error('Dashboard closed');
    if (opening) return opening;
    if (server?.listening) return;
    const s = https.createServer(identity(home,'orchestrator'), handle);
    server = s;
    s.requestTimeout = 10000;
    opening = new Promise((ok,fail) => {
      s.once('error',fail); s.listen(cfg().fleet?.enrollPort ?? 8091,'0.0.0.0',ok);
    }).finally(() => { opening = null; });
    return opening;
  }
  async function invite(name, fresh=false) {
    if (!active() || !safeName(name)) throw new Error('Save the orchestrator role and enter a unique worker name');
    await listen();
    const token = secret(), created = Date.now(), expires = created + 24 * hour;
    const {cert,key} = identity(home,'orchestrator');
    const config = cfg(), catalog = readCatalog(home);
    const model = catalog[config.server.modelId] || catalog['ornith-1.5-9b'];
    const components = fresh ? await downloadManifest(home,config,model) : undefined;
    const pkg = {components,version:1, profile:'worker', fleetId:fingerprint(cert), name, token, created, expires,
      hosts:[...addresses().map(n=>n.address),os.hostname()], port:server.address().port,
      model: model && {id:Object.keys(catalog).find(k => catalog[k] === model), url:model.url, sha256:model.sha256},
      runtime:config.downloads.llamaCppTag};
    const bytes=Buffer.from(JSON.stringify(pkg));
    const db = read();
    db.invites[digest(token)] = {name,created,expires}; save(store,db);
    return {package:pkg,signed:bytes.toString('base64'),cert,signature:crypto.sign('sha256',bytes,key).toString('base64')};
  }
  function pending() {
    const machines=readUser(home).fleet?.machines || [];
    return Object.values(read().requests).filter(r=>r.state === 'pending').map(({proof,cert,...r})=>{
      const warnings=[];
      if(machines.some(m=>m.name.toLowerCase()===r.name.toLowerCase()))warnings.push('Name already in the fleet');
      if(machines.some(m=>m.mac && r.macs.some(x=>x.toLowerCase()===m.mac.toLowerCase()))) warnings.push('MAC already in the fleet');
      if(!addresses().some(n=>n.cidr && sameSubnet(n.address,r.ip,n.netmask)))warnings.push('Connection from another subnet');
      if(r.nearExpiry)warnings.push('Invitation was close to expiry');
      return {...r,warnings};
    });
  }
  function decide({id,action,name,capacity,code}) {
    if (!active()) throw new Error('Orchestrator role required');
    const db = read(), r = db.requests[id];
    if (!r || r.state !== 'pending') throw new Error('Enrollment is no longer pending');
    if (!['approve','reject','block'].includes(action)) throw new Error('Unknown decision');
    if (action === 'approve') {
      const user = readUser(home);
      name = name || r.name;
      const previous = user.fleet?.machines || [];
      const replaced = previous.filter(m => revoked(home,m) && m.host === r.ip && (m.port || 8090) === r.port);
      const existing = previous.filter(m => !replaced.includes(m));
      if (!safeName(name) || existing.some(m => m.name?.toLowerCase() === name.toLowerCase() || m.host === r.ip && (m.port || 8090) === r.port)) throw new Error('Name or address already in the fleet. Remove its previous entry or choose another name.');
      if (code !== r.code) throw new Error('The code must match the worker screen');
      if (capacity != null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 256)) throw new Error('Capacity must be 1–256 slots');
      const file = machineKeyPath(home,id);
      fs.writeFileSync(file,secret(),{mode:0o600});
      user.fleet.machines = [...existing,{name, host:r.ip, port:r.port, mac:r.wake ? r.macs[0] : undefined, wake:r.wake,
        enrollmentId:id,cert:r.cert, ...(capacity ? {model:{tasks:capacity}} : {})}];
      writeUser(user,home); r.name = name;
      for (const m of replaced) if (m.enrollmentId) {
        fs.rmSync(machineKeyPath(home,m.enrollmentId),{force:true});
        delete db.requests[m.enrollmentId];
      }
    }
    if (action === 'block') db.blocked.push(...r.macs.map(m=>m.toLowerCase()));
    r.state = action === 'approve' ? 'approved' : 'rejected';
    save(store,db); audit(action,id);
    return {ok:true};
  }
  return {invite,pending,decide,revoke(id) { const db=read();delete db.requests[id];save(store,db);audit('revoke',id); }, resume:async () => {
    if (active() && fs.existsSync(store)) await listen();
  }, close:() => { closed = true; server?.close(); server?.closeAllConnections(); }};
}

async function pinnedPost(invite, route, body) {
  let error;
  for (const host of invite.package.hosts) {
    try {
      return await new Promise((resolve,reject) => {
        const req = https.request({hostname:host, port:invite.package.port, path:route, method:'POST', ca:invite.cert,
          servername:'lc-fleet', signal:AbortSignal.timeout(5000), headers:{'content-type':'application/json'}}, res => {
          let raw = ''; res.setEncoding('utf8'); res.on('data',c=>{raw+=c; if (raw.length > 32768) res.destroy(new Error('Response too large'));});
          res.on('error',reject); res.on('end',()=>{try {const data=JSON.parse(raw); resolve({status:res.statusCode,data});} catch (e) {reject(e);}});
        });
        req.on('error',reject); req.end(JSON.stringify(body));
      });
    } catch (err) { error = err; }
  }
  throw new Error('Cannot reach the pinned orchestrator: ' + (error?.message || 'no address'));
}
async function submitWorker(home, invite, {wake = false, fingerprint:confirmed} = {}) {
  const pkg = verifyInvite(invite), user = readUser(home);
  if (confirmed !== pkg.fleetId) throw new Error('Confirm the orchestrator fingerprint on this PC');
  if (isBlocked(home) && fs.readFileSync(blockFile(home),'utf8') !== 'awaiting-enrollment') throw new Error('Enable new enrollment locally first');
  if (user.fleet?.enabled) throw new Error('Choose the worker role first');
  const worker = user.worker || {}, cert = identity(home,'worker').cert, proof = secret();
  const {hw,diskGB,windows} = await setupTools(home).check(), interfaces = addresses();
  const r = await pinnedPost(invite,'/enroll',{token:pkg.token,proof,cert,wake,port:worker.port || 8090,
    computer:os.hostname(),user:os.userInfo().username,os:os.type()+' '+os.release(),diskGB,hyperV:windows?.hyperV || 'unknown',wakeAdapters:windows?.adapters?.join(', ') || 'unknown',
    ips:interfaces.map(n=>n.address),macs:interfaces.map(n=>n.mac),
    hardware:[hw.cpu?.name,hw.cpu?.cores+' cores',Math.round(hw.ramMB/1024)+' GiB RAM',hw.gpu?.name,hw.gpu?.vramMB && hw.gpu.vramMB+' MiB VRAM'].filter(Boolean).join(' · ')});
  if (r.status !== 200) throw new Error(r.data.error);
  save(path.join(home,'secrets','joining.json'),{invite,id:r.data.id,proof});
  return {state:'pending',code:r.data.code};
}
async function finishWorker(home) {
  const file = path.join(home,'secrets','joining.json'), pending = load(file,null);
  if (!pending) return {state:readUser(home).worker?.tls && !isBlocked(home)?'approved':'idle'};
  const {invite,id,proof} = pending;
  const r = await pinnedPost(invite,'/decision',{id,proof});
  if (load(file,null)?.id !== id || isBlocked(home) && fs.readFileSync(blockFile(home),'utf8') !== 'awaiting-enrollment') throw new Error('Access blocked locally');
  if (r.status !== 200 || r.data.state === 'rejected') {
    fs.rmSync(file,{force:true});
    return {state:'rejected',error:r.data.error || 'Enrollment rejected'};
  }
  if (r.data.state !== 'approved') return {state:'pending',code:r.data.code};
  if (!/^[a-f0-9]{64}$/.test(r.data.key)) throw new Error('Invalid worker credential');
  const user = readUser(home);
  if (user.fleet?.enabled) throw new Error('Choose the worker role to finish joining');
  const keyPath = machineKeyPath(home,id);
  fs.mkdirSync(path.dirname(keyPath),{recursive:true,mode:0o700});
  fs.writeFileSync(keyPath,r.data.key,{mode:0o600});
  user.worker = {...user.worker,name:r.data.name,keyFile:path.relative(home,keyPath),tls:true};
  writeUser(user,home);
  // The old daemon has the old identity in memory. Keep the access block through its exit.
  const quit = await runLc(home,'worker',['quit']);
  if (!quit.ok) throw new Error('Could not stop the previous worker: ' + quit.output);
  if (load(file,null)?.id !== id || isBlocked(home) && fs.readFileSync(blockFile(home),'utf8') !== 'awaiting-enrollment') throw new Error('Access blocked locally');
  setPause(home,null); fs.rmSync(blockFile(home),{force:true});
  const started = await runLc(home,'worker',['start']);
  if (!started.ok) throw new Error('Enrolled. Worker start failed: ' + started.output);
  if (process.platform === 'win32') {
    const installed = await runLc(home,'worker',['install']);
    if (!installed.ok) throw new Error('Enrolled. Windows sign-in setup failed: ' + installed.output);
  }
  fs.rmSync(file,{force:true});
  return {state:'approved'};
}

const joinLock = home => path.join(home,'state','enrollment.lock');
export function joinWorker(home, invite, options) {
  return withLock(joinLock(home),()=>submitWorker(home,invite,options),{waitMs:10000,staleMs:300000});
}
export function joinStatus(home) {
  return withLock(joinLock(home),()=>finishWorker(home),{waitMs:10000,staleMs:300000});
}
