import { formatMoney } from './fmt.mjs';
export function show_c(x) { return 'c:' + formatMoney(x) + ' / ' + formatMoney(x * 2); }
