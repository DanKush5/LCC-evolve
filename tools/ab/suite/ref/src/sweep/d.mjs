import { formatMoney } from './fmt.mjs';
export function show_d(x) { return 'd:' + formatMoney(x) + ' / ' + formatMoney(x * 2); }
