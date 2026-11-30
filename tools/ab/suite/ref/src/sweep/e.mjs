import { formatMoney } from './fmt.mjs';
export function show_e(x) { return 'e:' + formatMoney(x) + ' / ' + formatMoney(x * 2); }
