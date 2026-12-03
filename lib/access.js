const { AsyncLocalStorage } = require('async_hooks');
const settings = require('./settingsStore');
const context = new AsyncLocalStorage();
const user = () => context.getStore();
const isReader = () => user()?.role === 'reader';
function enabledSourceIds(account) {
  if (account?.role !== 'reader') return null;
  return new Set(settings.snapshot().sources.filter(source => source.enabled).map(source => source.id));
}
function permitted(account, resource, sources) {
  if (!account || account.enabled === false || !resource) return false;
  if (account.role === 'admin') return true;
  return account.role === 'reader' && account.sourceIds?.includes(resource.sourceId) === true && sources.has(resource.sourceId);
}
function canUserRead(account, resource) {
  return permitted(account, resource, enabledSourceIds(account));
}
function canRead(resource) {
  const account = user();
  return !account || canUserRead(account, resource);
}
// A synchronous index/bundle projection sees a single committed configuration.
function resourceFilter() {
  const account = user();
  const sources = enabledSourceIds(account);
  return resource => !account || permitted(account, resource, sources);
}
module.exports = { context, user, isReader, canRead, canUserRead, resourceFilter };
