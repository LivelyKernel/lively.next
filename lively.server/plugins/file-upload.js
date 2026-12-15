/* global System */
import { resource, parseQuery, ChrootGuardStore } from 'lively.resources';
import formidable from 'formidable';
import path from 'path';
import fs from 'fs';

function findUnusedFilePath (dirPath, fileName) {
  const safeName = path.basename(String(fileName || 'upload'));
  const ext = path.extname(safeName);
  const baseStem = (ext ? safeName.slice(0, -ext.length) : safeName).replace(/-\d+$/, '');
  let candidate = path.join(dirPath, safeName);
  for (let i = 1; fs.existsSync(candidate); i++) candidate = path.join(dirPath, `${baseStem}-${i}${ext}`);
  return candidate;
}

export default class FileUploadPlugin {
  setOptions () { this.maxUpload = 2 ** 27; }
  get pluginId () { return 'file-upload'; }
  toString () { return `<${this.pluginId}>`; }
  get after () { return ['cors']; }
  get before () { return ['jsdav']; }
  setup () {}
  async close () {}

  async handleRequest (req, res, next) {
    if (!['POST', 'PUT'].includes(req.method.toUpperCase()) || !req.url.startsWith('/upload')) return next();

    const rootRef = resource(System.baseURL).asDirectory();
    let uploadDir;
    try {
      const guarded = new ChrootGuardStore(rootRef.url, null)._guard(rootRef.join(parseQuery(req.url).uploadPath || 'uploads/').asDirectory().ref);
      uploadDir = resource(guarded.url).asDirectory();
    } catch (err) {
      res.writeHead(err.statusCode || 403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', error: err.message }));
      return;
    }

    const form = new formidable.IncomingForm();
    const report = { status: 'not started', uploadedFiles: [] };
    let responseSent = false;
    await uploadDir.ensureExistance();
    Object.assign(form, { uploadDir: uploadDir.path(), keepExtensions: true, multiples: true, hash: 'sha1' });

    form.on('fileBegin', (name, file) => {
      file.path = findUnusedFilePath(form.uploadDir, file.name) + '.inprogress';
      console.log(`Uploading ${file.name} (${file.type}) to ${file.path}`);
    });
    form.on('file', (field, file) => {
      const realPath = file.path.replace(/\.inprogress$/, '');
      try {
        if (fs.existsSync(file.path)) fs.renameSync(file.path, realPath);
        report.uploadedFiles.push({ path: path.relative(rootRef.path(), realPath), type: file.type, hash: file.hash });
      } catch (err) {
        console.error(`[file upload] error moving ${file.path} to ${realPath}: ${err}`);
      }
    });
    form.on('progress', (bytesReceived, bytesExpected) => {
      console.log('file upload progress: ' + (bytesReceived / bytesExpected * 100).toFixed(0) + '%');
    });
    form.on('error', err => {
      console.error('Error uploading files:\n' + err.stack);
      if (!responseSent) { responseSent = true; res.writeHead(500); res.end(report.status + ' ' + String(err)); }
    });
    form.on('aborted', () => { console.log('file upload aborted'); report.status = 'aborted'; });
    form.on('end', () => {
      console.log('file upload done');
      if (!responseSent) {
        responseSent = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        report.status = 'done';
        res.end(JSON.stringify(report));
      }
    });
    form.parse(req, (err, fields, files) => {
      const fileList = files.file ? (Array.isArray(files.file) ? files.file : [files.file]) : [];
      console.log(`Uploading ${fileList.length} files.`);
    });
  }
}
