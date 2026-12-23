// Bun test stand-in for WXT's virtual `#imports` module (unimport auto-imports).
import { fakeBrowser } from 'wxt/testing/fake-browser';

export const browser = fakeBrowser;
export { storage } from 'wxt/utils/storage';
