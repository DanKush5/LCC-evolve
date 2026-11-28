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
