import { formatMoney } from './fmt.mjs';
export function show_b(x) { return 'b:' + formatMoney(x) + ' / ' + formatMoney(x * 2); }
