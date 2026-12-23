import { fakeBrowser } from 'wxt/testing/fake-browser';

// WxtVitest stubs the extension API globals; Bun tests need the same setup.
Object.assign(globalThis, { browser: fakeBrowser, chrome: fakeBrowser });
