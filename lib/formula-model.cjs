'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createRemoteDownloader, remoteError } = require('./remote-fetch.cjs');

const FILENAME = 'pix2text-mfd-1.5.onnx';
const SHA256 = '40d4fc852d99bcbf25a9478897d2f49fbbb8f7fdd6569c088cd1c31386293bd7';
const SIZE = 80311115;
const sourcePath = '/breezedeus/pix2text-mfd-1.5/resolve/f470a885e0fca1d3d2bfa2a54991db7ae01f1861/' + FILENAME;
const MODEL_ROUTE = '/api/models/pix2text-mfd-1.5-' + SHA256.slice(0, 8) + '.onnx';

async function downloadWeights() {
  for (const host of ['https://huggingface.co', 'https://hf-mirror.com']) {
    const transfer = createRemoteDownloader({ maxBytes: SIZE * 2, sizeLimit: () => SIZE });
    try {
      const { body } = await transfer.download(host + sourcePath);
      if (body.length === SIZE && createHash('sha256').update(body).digest('hex') === SHA256) return body;
    } catch {
      // A mirror can serve the same pinned release if the primary is unreachable.
    } finally {
      transfer.close();
    }
  }
  throw remoteError(503, '无法下载并校验公式模型。请检查网络后重试，或将官方权重放入文献库的 models 目录。');
}

// Concurrent tabs share a single verified download. Only the finished weight
// file is published, so a failed first run can be retried without clearing data.
function createFormulaModel(dataDir) {
  const file = path.join(dataDir, 'models', FILENAME);
  let verifiedMtime, pending;
  async function prepare() {
    try {
      const stat = await fs.stat(file);
      if (stat.size === SIZE && (verifiedMtime === stat.mtimeMs ||
          createHash('sha256').update(await fs.readFile(file)).digest('hex') === SHA256)) {
        verifiedMtime = stat.mtimeMs;
        return file;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const body = await downloadWeights();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, body, { flag: 'wx' });
      await fs.rename(temp, file);
      verifiedMtime = (await fs.stat(file)).mtimeMs;
    } finally {
      await fs.rm(temp, { force: true });
    }
    return file;
  }
  return () => pending ??= prepare().finally(() => { pending = undefined; });
}

module.exports = { createFormulaModel, MODEL_ROUTE, SIZE };
