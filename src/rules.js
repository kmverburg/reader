// Filter rules: pure matching logic (no storage). A rule is {id, scope: 'all'|'folder'|'feed', scope_id, field, cond, words, whole_word, action, enabled}.
export const FIELDS = ['title', 'text', 'author', 'category'];
export const CONDS = ['contains', 'not_contains'];
export const ACTIONS = ['hide', 'read', 'star', 'only'];
export const SCOPES = ['all', 'folder', 'feed'];
export const MAX_RULES = 200, MAX_WORDS = 10, MAX_WORD = 100;

// Upper/lower case and accents don't matter: decompose, drop the combining marks, lower-case.
export const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const reCache = new Map();
const wholeRe = (w) => {
  if (!reCache.has(w)) reCache.set(w, new RegExp('(?<![\\p{L}\\p{N}])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}])', 'u'));
  return reCache.get(w);
};

// A rule from its database row.
export const prepRule = (r) => {
  let words = [];
  try { words = JSON.parse(r.words); } catch {}
  return { id: r.id, scope: r.scope, scope_id: r.scope_id, field: r.field, cond: r.cond, words, whole_word: !!r.whole_word, action: r.action, enabled: !!r.enabled };
};

export const inScope = (r, feed) => r.scope === 'all' || (r.scope === 'folder' ? feed.folder_id === r.scope_id : feed.id === r.scope_id);

// Does the article satisfy the rule's condition? `cache` holds the folded fields of this article.
export function matches(r, a, cache = {}) {
  const hay = (cache[r.field] ??= fold(r.field === 'category' ? a.categories : a[r.field]));
  const folded = (r.folded ||= r.words.map(fold).filter(Boolean));
  const found = folded.some((w) => (r.whole_word ? wholeRe(w).test(hay) : hay.includes(w)));
  return r.cond === 'contains' ? found : !found;
}

// What the rules do to one article: {hidden_by (rule id or null), read, starred}.
// A rule that hides it gives hidden_by; "show only" hides what does not match; a matching star rule beats any hide.
// acts: true = every matching rule may mark read / star it, a rule id = only that rule, null = none (hiding is always worked out).
export function evaluate(rules, a, feed, acts = true) {
  const cache = {};
  let hidden = null, star = false, read = false, starred = false;
  for (const r of rules) {
    if (!r.enabled || !inScope(r, feed)) continue;
    const m = matches(r, a, cache), act = acts === true || acts === r.id;
    if (r.action === 'hide' && m) hidden ??= r.id;
    else if (r.action === 'only' && !m) hidden ??= r.id;
    else if (r.action === 'star' && m) { star = true; if (act) starred = true; }
    else if (r.action === 'read' && m && act) read = true;
  }
  return { hidden_by: star ? null : hidden, read, starred };
}

// Rule fields from a request body, checked. `base` holds the current values when changing a rule.
export function checkRule(b, base = {}) {
  const v = { ...base };
  for (const k of ['scope', 'scope_id', 'field', 'cond', 'words', 'whole_word', 'action', 'enabled']) if (k in b) v[k] = b[k];
  const bad = (m) => { throw new RuleError(m); };
  if (!SCOPES.includes(v.scope)) bad('scope must be all, folder or feed');
  if (v.scope === 'all') v.scope_id = null;
  else if (!Number.isInteger(v.scope_id)) bad('scope_id is required');
  if (!FIELDS.includes(v.field)) bad('field must be title, text, author or category');
  if (!CONDS.includes(v.cond)) bad('condition must be contains or not_contains');
  if (!ACTIONS.includes(v.action)) bad('action must be hide, read, star or only');
  if (!Array.isArray(v.words)) bad('words must be a list');
  v.words = [...new Set(v.words.map((w) => (typeof w === 'string' ? w.trim().slice(0, MAX_WORD) : '')).filter(Boolean))];
  if (!v.words.length) bad('at least one word is required');
  if (v.words.length > MAX_WORDS) bad('at most ' + MAX_WORDS + ' words');
  v.whole_word = !!v.whole_word;
  v.enabled = v.enabled === undefined ? true : !!v.enabled;
  return v;
}
export class RuleError extends Error {}
