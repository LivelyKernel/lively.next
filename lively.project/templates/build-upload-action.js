import { createWorkflow } from './workflow-base.js';

export const buildRemoteScript = createWorkflow({
  name: 'Build Project',
  group: 'build-and-upload',
  extraSteps: `      - name: Build Project
        run: bun run --cwd local_projects/%PROJECT_NAME% build-minified
      - name: Upload Build Artifacts
        uses: actions/upload-artifact@v4
        with:
          name: build
          path: local_projects/%PROJECT_NAME%/build`
});
