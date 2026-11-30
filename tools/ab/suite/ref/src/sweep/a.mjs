import { formatMoney } from './fmt.mjs';
export function show_a(x) { return 'a:' + formatMoney(x) + ' / ' + formatMoney(x * 2); }
