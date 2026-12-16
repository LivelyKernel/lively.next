import { createWorkflow } from './workflow-base.js';

export const workflowDefinition = createWorkflow({
  name: 'Run Tests',
  group: 'test',
  jobName: 'tests',
  cacheId: 'cache-lively-with-build',
  cacheName: 'lively-repo-with-build',
  installCmd: './install.sh',
  extraSteps: `      - name: Start \`lively.next\`
        run: |
          ./start-server.sh > /dev/null 2>&1 &
          # wait until server is guaranteed to be running
          sleep 30
      - name: Run CI Test Script 
        run:  ./scripts/test.sh %PROJECT_NAME%`
});
