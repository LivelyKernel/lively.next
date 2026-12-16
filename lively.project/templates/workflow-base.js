export function createWorkflow ({
  name, permissions = '', group, cancelInProgress = true, jobName = 'build',
  cacheId = 'cache-lively', cacheName = 'lively-repo',
  restoreName = 'Restore `lively.next` installation', saveName = 'Save `lively` installation in cache',
  installCmd = './install.sh --freezer-only', extraSteps, extraJobs = ''
}) {
  return `name: ${name}

on:%ACTION_TRIGGER%
  workflow_dispatch:
${permissions}
concurrency:
  group: "${group}"
  cancel-in-progress: ${cancelInProgress}

jobs:
  ${jobName}:
    runs-on: ubuntu-latest
    steps:
      - name: Setup \`node\`
        uses: actions/setup-node@v3
        with:
          node-version: '24.20.0'
      - name: Setup bun
        uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.4.2
      - name: Setup Rust toolchain
        uses: dtolnay/rust-toolchain@1.95.0
        with:
          targets: wasm32-wasip1
      - name: ${restoreName}
        id: ${cacheId}
        uses: actions/cache/restore@v3
        env:
          cache-name: ${cacheName}
          ref: %LIVELY_VERSION%
        with:
          path: .            
          key: \${{ runner.os }}-\${{ env.cache-name }}-\${{ env.ref }}
      - name: Checkout \`lively.next\`
        if: \${{ steps.${cacheId}.outputs.cache-hit != 'true' }}
        uses: actions/checkout@v4
        with:
          repository: LivelyKernel/lively.next
          ref: %LIVELY_VERSION%
      - name: Prepare to install \`lively.next\`
        run: chmod a+x ./install.sh
      - name: Install \`lively.next\`
        uses: nick-fields/retry@v3
        with:
          timeout_minutes: 15
          max_attempts: 5
          retry_on: error
          command: ${installCmd}
      - name: ${saveName}
        if: \${{ steps.${cacheId}.outputs.cache-hit != 'true' }}
        uses: actions/cache/save@v3
        env:
          cache-name: ${cacheName}
          ref: %LIVELY_VERSION%
        with:
          path: .            
          key: \${{ runner.os }}-\${{ env.cache-name }}-\${{ env.ref }}     
      # lively.next:custom start before-project
      # lively.next:custom end before-project
      - name: Checkout Project Repository
        uses: actions/checkout@v4
        with:
          ref: \${{ github.ref }}
          path: local_projects/%PROJECT_NAME%%PROJECT_DEPENDENCIES%
      - name: Install Project Dependencies
        run: node lively.project/package-install.mjs local_projects/%PROJECT_NAME%
${extraSteps}${extraJobs}`;
}
