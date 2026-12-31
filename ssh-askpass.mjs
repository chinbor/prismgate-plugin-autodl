// 仅供 OpenSSH 按需启动的独立 Node 进程读取一次。凭据不落盘、不进入命令行。
import { writeSync } from 'node:fs';
if (process.env.SSH_ASKPASS === process.execPath && process.env.PRISMGATE_AUTODL_PASSWORD) {
  const password = process.env.PRISMGATE_AUTODL_PASSWORD;
  delete process.env.PRISMGATE_AUTODL_PASSWORD;
  if (!/password/i.test(process.argv[1] || '')) process.exit(1);
  writeSync(1, password + '\n');
  process.exit(0);
}
