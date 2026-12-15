import { currentUserToken } from 'lively.user';
import { default as libsod } from 'libsodium-wrappers';
import {
  PrefixStore,
  HeaderStore,
  JsonStore,
  CodecStore,
  defaultHttpStore
} from 'lively.resources';

export function createGitHubRestStore (getToken = currentUserToken) {
  return new PrefixStore(
    'https://api.github.com/',
    new HeaderStore(
      () => ({
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${typeof getToken === 'function' ? getToken() : getToken}`,
        'X-GitHub-Api-Version': '2022-11-28'
      }),
      new JsonStore(defaultHttpStore, { safe: true })
    )
  );
}

const githubStore = createGitHubRestStore();

export class GitHubAPIWrapper {
  static async remoteRepoInfos (repoOwner, repoName) {
    return githubStore.get(`gh:///repos/${repoOwner}/${repoName}`);
  }

  static async addDeployKey (repoOwner, repoName, title, key) {
    await githubStore.merge(`gh:///repos/${repoOwner}/${repoName}/keys`, {
      title,
      key,
      read_only: 'true'
    });
  }

  static async listActionSecrets (repoOwner, repoName) {
    const secretData = await githubStore.get(`gh:///repos/${repoOwner}/${repoName}/actions/secrets`);
    return secretData.secrets.map(s => s.name);
  }

  static async retrieveRepositoriesPublicKey (repoOwner, repoName) {
    const keyData = await githubStore.get(`gh:///repos/${repoOwner}/${repoName}/actions/secrets/public-key`);
    return {
      key: keyData.key,
      id: keyData.key_id
    };
  }

  static async addOrUpdateRepositorySecret (repoOwner, repoName, secretName, secret, publicKey, publicKeyId) {
    const sealedBoxStore = new CodecStore({
      encode: async plainSecret => {
        await libsod.ready;
        const binkey = libsod.from_base64(publicKey, libsod.base64_variants.ORIGINAL);
        const binsec = libsod.from_string(plainSecret);
        const encBytes = libsod.crypto_box_seal(binsec, binkey);
        return {
          encrypted_value: libsod.to_base64(encBytes, libsod.base64_variants.ORIGINAL),
          key_id: publicKeyId
        };
      }
    }, githubStore);
    await sealedBoxStore.put(`gh:///repos/${repoOwner}/${repoName}/actions/secrets/${secretName}`, secret);
  }

  static async deleteRepositorySecret (repoOwner, repoName, secretName) {
    await githubStore.delete(`gh:///repos/${repoOwner}/${repoName}/actions/secrets/${secretName}`);
  }

  static async deleteDeployKey (repoOwner, repoName, title) {
    const deployKeys = await githubStore.get(`gh:///repos/${repoOwner}/${repoName}/keys`);
    const keyIdToRemove = deployKeys.find(key => key.title === title).id;
    await githubStore.delete(`gh:///repos/${repoOwner}/${repoName}/keys/${keyIdToRemove}`);
  }

  static async listGithubBranches (repoOwner, repoName) {
    const branchData = await githubStore.get(`gh:///repos/${repoOwner}/${repoName}/branches`);
    return branchData.map(b => b.name);
  }
}
