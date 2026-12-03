import { copyFile, access, constants } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../.env.example', import.meta.url));
const target = fileURLToPath(new URL('../.env', import.meta.url));

try {
  await access(target);
  console.log('.env already exists; existing settings were preserved.');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  await copyFile(source, target, constants.COPYFILE_EXCL);
  console.log('.env created. Configure DATABASE_URL for a running PostgreSQL database.');
}
