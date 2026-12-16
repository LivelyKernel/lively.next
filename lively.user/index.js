import { DefaultValueStore, JsonStore, PrefixStore, HeaderStore, OptionalLocalStorageStore, defaultHttpStore } from 'lively.resources';

const ghStore = new PrefixStore('gh_', new OptionalLocalStorageStore());
const ghJsonStore = new JsonStore(ghStore, { safe: true, defaultValue: null });
const currentUserStore = new DefaultValueStore(() => ({ login: 'guest' }), ghJsonStore);

export const currentUser = () => currentUserStore.getSync('user_data') || { login: 'guest' };
export const isUserLoggedIn = () => currentUser().login !== 'guest';
export const storeCurrentUser = userData => ghJsonStore.putSync('user_data', userData);
export const currentUserData = () => ghJsonStore.getSync('user_data') ?? null;
export const currentUsersOrganizations = () => ghJsonStore.getSync('user_organizations') ?? null;
export const storeCurrentUsersOrganizations = orgs => ghJsonStore.putSync('user_organizations', orgs);
export const currentUsername = () => currentUser().login;
export const currentUserToken = () => ghStore.getSync('access_token') ?? null;
export const storeCurrentUserToken = token => ghStore.putSync('access_token', token);
export const clearUserData = () => { ghStore.deleteSync('user_data'); ghStore.deleteSync('user_organizations'); };
export const clearAllUserData = () => { clearUserData(); ghStore.deleteSync('access_token'); };

export const createGitHubRestStore = (token = currentUserToken()) => new JsonStore(
  new PrefixStore('https://api.github.com/', new HeaderStore({
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28'
  }, defaultHttpStore)),
  { safe: true }
);
