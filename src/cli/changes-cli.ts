import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChorusError } from '../core/types.js';
import { plain } from '../flow/changes-text.js';
import { FlowService, ProjectResolver, changesText, fetchRemotes } from '../flow/index.js';
import type { ProjectChanges } from '../flow/index.js';

// chorus changes：在一个终端里看全部没合并的改动。和桌面端的「改动」视图读的是同一份数据

const WATCH_MS = 10_000;

export interface ChangesOptions {
  project?: string;
  days?: string;
  fetch?: boolean;
  watch?: boolean;
  all?: boolean;
  json?: boolean;
}

export async function changesCommand(home: string, options: ChangesOptions, print: (data: ProjectChanges, text: () => string) => void): Promise<number> {
  const repoPath = path.resolve(options.project ?? '.');
  if (!existsSync(repoPath)) throw new ChorusError('invalid_input', `找不到目录 ${repoPath}`);
  const days = options.days === undefined ? undefined : Number(options.days);
  if (days !== undefined && !(days > 0)) throw new ChorusError('invalid_input', '--days 要写大于 0 的天数');
  if (options.watch && (options.json || !process.stdout.isTTY)) throw new ChorusError('invalid_input', '--watch 会不断重画屏幕，只能直接在终端里用');

  const flow = new FlowService({ home });
  // 头一次读会话记录可能要半分钟，别让人以为卡住了
  const slow = setTimeout(() => process.stderr.write('正在读会话记录，头一次会久一点\n'), 2000);
  try {
    let failure: string | null = null;
    const read = async () => {
      const data = await flow.getProjectChanges({ repoPath, days });
      if (!data.project.isGitRepo) throw new ChorusError('invalid_input', `${repoPath} 不在 Git 仓库里，看不了改动`);
      if (options.fetch && !data.remotes.length) failure = '这个仓库没有配置远端，没有可拉取的';
      return data;
    };
    if (options.fetch) {
      const { repoRoot, gitCommonDir } = await new ProjectResolver().resolve(repoPath);
      const error = repoRoot && await fetchRemotes(repoRoot, gitCommonDir!);
      if (error) failure = `没能拉取远端，看到的还是上次拉取时的样子（${plain(error)}）`;
    }
    if (!options.watch) {
      const data = await read();
      clearTimeout(slow);
      print(data, () => changesText(data, { columns: process.stdout.columns, all: options.all }));
      // 桌面端的「拉取远端」按钮从标准错误里取失败原因
      if (failure) console.error(failure);
      return failure ? 1 : 0;
    }

    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    let last = '';
    while (!stop.signal.aborted) {
      const text = changesText(await read(), { columns: process.stdout.columns, all: options.all }) + (failure ? '\n' + failure : '');
      clearTimeout(slow);
      if (stop.signal.aborted) break;
      const lines = text.split('\n');
      const room = process.stdout.rows - 3;
      const view = lines.length > room ? [...lines.slice(0, room - 1), `下面还有 ${lines.length - room + 1} 行，把窗口拉高，或者用不带 --watch 的命令看全`] : lines;
      if (view.join('\n') !== last) {
        last = view.join('\n');
        console.clear();
        console.log(last + `\n\n每 ${WATCH_MS / 1000} 秒看一次，按 Ctrl+C 退出`);
      }
      await sleep(WATCH_MS, undefined, { signal: stop.signal }).catch(() => { /* 按了 Ctrl+C */ });
    }
    return 0;
  } finally {
    clearTimeout(slow);
    flow.close();
  }
}
