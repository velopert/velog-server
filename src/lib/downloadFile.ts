import tmp from 'tmp';
import axios from 'axios';
import mimeTypes from 'mime-types';
import fs from 'fs';
import { Readable } from 'stream';

const DEFAULT_TIMEOUT = 10000;

export default async function downloadFile(url: string, timeout: number = DEFAULT_TIMEOUT) {
  const response = await axios.get<Readable>(encodeURI(url), {
    responseType: 'stream',
    timeout,
  });
  const contentType = response.headers['content-type'];
  const extension = mimeTypes.extension(contentType);

  const tmpObject = tmp.fileSync();
  const cleanup = () => {
    tmpObject.removeCallback();
  };

  const source = response.data;

  try {
    await new Promise<void>((resolve, reject) => {
      const writeStream = fs.createWriteStream(tmpObject.name);
      let settled = false;

      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        source.destroy();
        writeStream.destroy();
        reject(e);
      };

      // axios timeout only covers the time until headers arrive,
      // so the body download needs its own timer
      const timer = setTimeout(() => fail(new Error('Download timed out')), timeout);

      // without these handlers a broken connection crashes the process
      // (unhandled 'error' event) or leaves this promise pending forever
      source.on('error', fail);
      source.on('aborted', () => fail(new Error('Download aborted')));
      writeStream.on('error', fail);
      writeStream.on('finish', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });

      source.pipe(writeStream);
    });
  } catch (e) {
    cleanup();
    throw e;
  }

  const stream = fs.createReadStream(tmpObject.name);
  const stats = fs.statSync(tmpObject.name);
  return {
    stream,
    extension,
    contentType,
    stats,
    cleanup,
  };
}
