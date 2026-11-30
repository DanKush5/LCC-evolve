import { pathToFileURL } from 'node:url';
import { readUser, writeUser } from './config.mjs';

export function roleSettings(user, role) {
  if (!['single','orchestrator','worker'].includes(role)) throw new Error('Unknown installation role');
  return {
    fleet:{...user.fleet,enabled:role === 'orchestrator', ...(role === 'orchestrator' ? {useLocal:false} : {})},
    worker:role === 'worker' ? user.worker || {} : null
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const user = readUser(), settings = roleSettings(user,process.argv[2]);
  Object.assign(user,settings);
  if (!user.worker) delete user.worker;
  writeUser(user);
}

// What the installer sets up in the user's Claude Code home per role (brief 251).
// orchestrator: no local model, manager tier on; single: everything; worker: no Claude agents run there.
export function installPlan(role) {
  const plans = {
    orchestrator: { skills: true, agents: true, claudeMd: true, statusLine: false, managerTier: true, vmHint: false, steps: ['Prereqs', 'Profile', 'Install', 'Permissions', 'Finish'] },
    single: { skills: true, agents: true, claudeMd: true, statusLine: true, managerTier: true, vmHint: true, steps: ['Prereqs', 'Profile', 'Runtime', 'Models', 'Browser', 'Install', 'Permissions', 'Vm', 'Finish'] },
    worker: { skills: false, agents: false, claudeMd: false, statusLine: false, managerTier: false, vmHint: false, steps: ['Prereqs', 'Profile', 'Runtime', 'Models', 'Install', 'Finish'] }
  };
  if (!plans[role]) throw new Error('Unknown installation role: ' + role);
  return plans[role];
}
