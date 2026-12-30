// Runs on Reader's own pages only: tells the page which version of the extension is installed, so its
// settings can show when a newer one is available. Nothing is read from the page.
document.documentElement.dataset.readerExtension = chrome.runtime.getManifest().version;
