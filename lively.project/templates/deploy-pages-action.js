import { createWorkflow } from './workflow-base.js';

export const deployScript = createWorkflow({
  name: 'Deploy Project to GitHub Pages',
  permissions: '\npermissions:\n  pages: write\n  id-token: write%TOKEN_PERMISSIONS%\n',
  group: 'build-and-deploy',
  cancelInProgress: false,
  restoreName: 'Restore `lively.next` repo',
  saveName: 'Save `lively` repo in cache',
  extraSteps: `      - name: Build Project
        run: bun run --cwd local_projects/%PROJECT_NAME% build-minified
      - name: Upload artifact
        uses: actions/upload-pages-artifact@v2
        with:
          path: local_projects/%PROJECT_NAME%/build`,
  extraJobs: `
  deploy:
    needs: [build]
    runs-on: ubuntu-latest
    steps:
      - name: Setup Pages
        uses: actions/configure-pages@v3
      - name: Deploy to GitHub Pages
        uses: actions/deploy-pages@v2
      - name: Delete uploaded Artifact
        uses: geekyeggo/delete-artifact@v2
        with:
          name: github-pages`
});
