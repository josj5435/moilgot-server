import { userInfo } from 'node:os';

// On some Windows test hosts os.userInfo() raises ENOMEM. tsx uses it only
// to choose a temporary-directory name when process.geteuid is unavailable.
if (process.platform === 'win32' && typeof process.geteuid !== 'function') {
  try { userInfo(); }
  catch (error) {
    if (error?.info?.code !== 'ENOMEM') throw error;
    process.geteuid = () => 0;
  }
}
