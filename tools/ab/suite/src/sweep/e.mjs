import { fmt } from './fmt.mjs';
export function show_e(x) { return 'e:' + fmt(x) + ' / ' + fmt(x * 2); }
