// 仅在持有托管租约时运行。父进程断线后核对开机时间，绝不删除实例。
import { setTimeout as delay } from 'node:timers/promises';
import { allProInstances, powerOffProInstance, stopDeployment } from './autodl-api.mjs';

export async function cleanup({ token, uuid, enterprise, startedAt }) {
  if (enterprise) return stopDeployment(token, uuid);
  if (startedAt) {
    const row = (await allProInstances(token)).find(r => r.uuid === uuid);
    if (!row || row.status === 'shutdown' || row.startedAt !== startedAt) return;
  }
  await powerOffProInstance(token, uuid);
}

if (process.send) {
  let lease;
  process.on('message', message => {
    lease = message;
    if (!lease) process.disconnect();
    else if (process.connected) process.send('ready');
  });
  process.once('disconnect', async () => {
    if (!lease) return;
    for (let n = 0; n < 3; n++) {
      try { await cleanup(lease); return; }
      catch { if (n < 2) await delay(2000); }
    }
    process.exitCode = 1;
  });
}
