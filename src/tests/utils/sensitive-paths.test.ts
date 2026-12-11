/**
 * sensitive-paths.test.ts - Tests for checkSensitivePath
 *
 * The Unix system prefixes (/etc, /dev, /bin, ...) are POSIX-only. On Windows
 * a drive-stripped project path such as `D:\dev\app` normalizes to `/dev/app`,
 * so applying the prefix list there rejected ordinary project directories as
 * "device files". Those cases are therefore platform-split: POSIX pins the
 * blocking behaviour, Windows pins that such a path is NOT blocked.
 *
 * Home-relative security paths (.ssh, .gnupg, .aws, .gitconfig) are anchored on
 * the user's home and must block on every platform.
 */

import { describe, it, expect } from 'vite-plus/test';
import * as os from 'os';
import * as path from 'path';
import { checkSensitivePath } from '../../utils/sensitive-paths.js';

const isWindows = process.platform === 'win32';

describe('checkSensitivePath', () => {
  describe('POSIX system prefixes', () => {
    it.skipIf(isWindows)('should block /etc paths', () => {
      const result = checkSensitivePath('/etc/passwd');
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('system configuration');
    });

    it.skipIf(isWindows)('should block /etc subdirectories', () => {
      const result = checkSensitivePath('/etc/nginx/nginx.conf');
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('system configuration');
    });

    it.skipIf(isWindows)('should block /usr/lib', () => {
      const result = checkSensitivePath('/usr/lib/libc.so');
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('system libraries');
    });

    it.skipIf(isWindows)('should block /boot', () => {
      const result = checkSensitivePath('/boot/vmlinuz');
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('boot loader');
    });

    it.skipIf(isWindows)('should block /sys, /proc, /dev, /bin, /root', () => {
      expect(checkSensitivePath('/sys/kernel')).not.toBeNull();
      expect(checkSensitivePath('/proc/cpuinfo')).not.toBeNull();
      expect(checkSensitivePath('/dev/sda')).not.toBeNull();
      expect(checkSensitivePath('/bin/ls')).not.toBeNull();
      expect(checkSensitivePath('/root/.bashrc')).not.toBeNull();
    });

    it.skipIf(isWindows)('should allow a sibling that merely shares a sensitive prefix', () => {
      // '/etc-backup' must NOT be blocked just because it starts with '/etc'.
      expect(checkSensitivePath('/etc-backup/file.txt')).toBeNull();
    });

    it.skipIf(isWindows)('should return null for ordinary paths', () => {
      expect(checkSensitivePath('/home/user/project/file.ts')).toBeNull();
      expect(checkSensitivePath('/tmp/test.txt')).toBeNull();
    });
  });

  describe('Windows drive-stripped paths', () => {
    // `D:\dev\...` normalizes to `/dev/...`; it must stay writable because
    // Windows has no Unix device/config directories.
    const drivePaths = ['D:/dev/mycc-test/.mycc/test.md', 'C:/etc/passwd', 'E:/bin/tool.exe', 'D:/root/notes.md'];

    for (const target of drivePaths) {
      it.skipIf(!isWindows)(`should not block ordinary drive path ${target}`, () => {
        expect(checkSensitivePath(path.resolve(target))).toBeNull();
      });
    }
  });

  describe('home-relative security paths (all platforms)', () => {
    it('should block ~/.ssh directory', () => {
      const result = checkSensitivePath(path.join(os.homedir(), '.ssh'));
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('SSH');
    });

    it('should block ~/.ssh subdirectory', () => {
      const result = checkSensitivePath(path.join(os.homedir(), '.ssh', 'id_rsa'));
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('SSH');
    });

    it('should block ~/.gnupg', () => {
      const result = checkSensitivePath(path.join(os.homedir(), '.gnupg'));
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('GPG');
    });

    it('should block ~/.aws', () => {
      const result = checkSensitivePath(path.join(os.homedir(), '.aws'));
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('AWS');
    });

    it('should block ~/.gitconfig', () => {
      const result = checkSensitivePath(path.join(os.homedir(), '.gitconfig'));
      expect(result).not.toBeNull();
      expect(result?.reason).toContain('git configuration');
    });

    it('should allow ~/.mycc-store (not sensitive)', () => {
      expect(checkSensitivePath(path.join(os.homedir(), '.mycc-store'))).toBeNull();
    });
  });
});
