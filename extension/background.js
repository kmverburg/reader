// Updates the unread count on the icon about every 15 minutes (and when the browser starts).
import { updateBadge } from './common.js';

const refresh = () => updateBadge().catch(() => {});
chrome.alarms.create('badge', { periodInMinutes: 15 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'badge') refresh(); });
chrome.runtime.onInstalled.addListener(refresh);
chrome.runtime.onStartup.addListener(refresh);
refresh();
