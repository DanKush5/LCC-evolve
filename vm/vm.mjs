// Shared, pure helpers for lc test VMs.
// All Hyper-V work happens in the VM broker (vm/broker/broker.mjs + ops.ps1), which runs as its own account, the
// only non-administrator member of "Hyper-V Administrators". lc (the normal user) has no Hyper-V rights and talks
// to the broker through vm/broker-client.mjs. This file holds what both sides share (CPU maths, admission, name
// rules) plus lc's lease bookkeeping (which agent may let its local workers use which VM).
import fs from 'node:fs';
import path from 'node:path';

// lc-side settings (config.json "vm"); the broker's limits live in its protected config, not here.
export const VM_DEFAULTS = { execTimeoutSec: 600, maxOutputChars: 20000, leaseTtlMin: 240, maxToolCalls: 60 };
export const TAG = 'lc-managed';

export const vmName = n => { const s = String(n || ''); if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/.test(s)) throw new Error(`bad VM name: ${n}`); return s.startsWith('lc-') ? s : 'lc-' + s; };

// How many vCPUs and what limit give `share` of the host. Hyper-V's processor limit is a percentage of the VM's own
// vCPUs, so host share = count * limit% / logicalCpus.
export function cpuPlan(logicalCpus, share) {
  const target = Math.max(0.01, Math.min(1, share)) * logicalCpus; // in "whole logical CPUs"
  const count = Math.max(1, Math.min(logicalCpus, Math.ceil(target)));
  const limit = Math.max(1, Math.min(100, Math.floor((target / count) * 100)));
  return { count, limit, hostShare: (count * limit) / 100 / logicalCpus };
}
// Decide whether a new VM may start now. host = { logicalCpus, cpuLoadPct, freeMB, hyperv, vms: [{name, state, share}] }
// o = { cpuShare, memoryMB, maxTotalShare, ramReserveMB, maxHostCpuLoad }
export function admit(host, o) {
  const reasons = [];
  if (!host.hyperv?.available) reasons.push(`Hyper-V not usable: ${host.hyperv?.reason || 'unknown'}`);
  const cpu = cpuPlan(host.logicalCpus || 1, o.cpuShare);
  const running = (host.vms || []).filter(v => v.state === 'Running');
  const used = running.reduce((a, v) => a + (v.share || 0), 0);
  if (used + cpu.hostShare > o.maxTotalShare + 1e-9) reasons.push(`CPU budget: running lc VMs use ${(used * 100).toFixed(0)}% of the host, +${(cpu.hostShare * 100).toFixed(0)}% would exceed ${(o.maxTotalShare * 100).toFixed(0)}%`);
  if ((host.cpuLoadPct || 0) > o.maxHostCpuLoad) reasons.push(`host CPU busy (${host.cpuLoadPct}% > ${o.maxHostCpuLoad}%)`);
  // dynamic memory: a VM starts at memoryStartupMB and only grows under load (Hyper-V never gives it more than the host has)
  const need = o.memoryDynamic ? (o.memoryStartupMB || 2048) : o.memoryMB;
  if ((host.freeMB || 0) < need + o.ramReserveMB) reasons.push(`RAM: ${host.freeMB} MB free < ${need} MB for the VM + ${o.ramReserveMB} MB reserve`);
  return { ok: !reasons.length, reasons, cpu, memoryMB: o.memoryMB };
}

// ---------- leases (which agent may let its local workers use which VM) ----------
export function auditPath(home) { fs.mkdirSync(path.join(home, 'state'), { recursive: true }); return path.join(home, 'state', 'vm-audit.jsonl'); }
export function leasePath(home) { return path.join(home, 'state', 'vm-leases.json'); }
export function readLeases(home) { try { return JSON.parse(fs.readFileSync(leasePath(home), 'utf8')); } catch { return {}; } }
export function writeLeases(home, l) { fs.mkdirSync(path.dirname(leasePath(home)), { recursive: true }); fs.writeFileSync(leasePath(home), JSON.stringify(l, null, 2)); }
// Returns a function that puts the lease of VM `name` back if it existed when this was called and has vanished since
// (start/prep/reset/auto-start must never drop a lease). Synchronous, so it is safe in an exit handler.
export function keepLease(home, name) {
  const before = readLeases(home)[name];
  return () => { if (!before) return; try { const l = readLeases(home); if (!l[name]) { l[name] = before; writeLeases(home, l); } } catch {} };
}
export function leaseOk(home, name, agent, ttlMin = VM_DEFAULTS.leaseTtlMin) {
  const l = readLeases(home)[name];
  return !!l && l.agent === agent && Date.now() - Date.parse(l.since) < ttlMin * 60000;
}
