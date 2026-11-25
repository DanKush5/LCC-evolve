# Third-party packages in runtime/browser

Installed with npm, exact versions pinned in package.json. Only permissive licences. Shipped unmodified.

| Package | Version | Licence | Use |
|---|---|---|---|
| puppeteer-core | ^25.16.0 (see package-lock.json) | Apache-2.0 | drives the installed Edge/Chrome (lc browse, ui-audit, in-VM browser tools) |
| axe-core | 4.14.1 | MPL-2.0 (unmodified) | optional accessibility rules for the UI audit (`axe: true`); injected into the page from `node_modules/axe-core/axe.min.js` |
| pixelmatch | 8.0.0 | ISC | pixel comparison for `lc vdiff` and `shot` baselines |
| pngjs | 7.0.0 | MIT | PNG read/write for vdiff and crop (`lc crop`, marks) |

The in-VM browser kit (`lc vm browser-prep`) copies this whole `node_modules` folder plus `bin/uiaudit.mjs`, so axe-core travels with it; pixelmatch and pngjs are host-side only and unused in the VM.
