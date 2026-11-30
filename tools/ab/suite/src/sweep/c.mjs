import { fmt } from './fmt.mjs';
export function show_c(x) { return 'c:' + fmt(x) + ' / ' + fmt(x * 2); }
