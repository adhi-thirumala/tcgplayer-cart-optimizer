import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  manifest: ({ browser }) => ({
    name: 'TCGplayer Cart Optimizer',
    description: 'Rebuild your TCGplayer cart for the lowest total price, including each seller’s free-shipping threshold.',
    // Chrome hosts solver workers offscreen; Firefox uses an iframe in its background page.
    // webRequest (observe only) notices cart edits made on TCGplayer so the optimizer can reload the cart.
    permissions: browser === 'firefox' ? ['storage', 'webRequest'] : ['storage', 'webRequest', 'offscreen'],
    host_permissions: ['*://*.tcgplayer.com/*'],
    // The MILP solver (HiGHS) is WebAssembly bundled with the extension.
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: 'tcgplayer-cart-optimizer@adhithirumala.com',
              // First version (desktop 140, Android 142) that understands data_collection_permissions.
              strict_min_version: '142.0',
              data_collection_permissions: { required: ['none'] },
            },
            // AMO lists an add-on for Firefox for Android only when gecko_android is present.
            gecko_android: { strict_min_version: '142.0' },
          },
        }
      : {
          minimum_chrome_version: '140',
          // Cross-origin isolation lets the solver workers share memory (src/solver/team.ts).
          // Extension pages load no cross-origin subresources; the background is a service worker.
          cross_origin_embedder_policy: { value: 'require-corp' },
          cross_origin_opener_policy: { value: 'same-origin' },
        }),
  }),
});
