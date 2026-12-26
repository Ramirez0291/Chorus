import path from 'node:path';
import { ProjectResolver } from '../flow/project-resolver.js';
import type { Topic } from '../memory/relevance.js';
import type { Task } from './types.js';
import { plainGoal } from './workflow.js';

/** 一个任务在讲什么、属于哪个仓库：给记忆检索用。在 worktree 或子目录里派的活，也认得出主仓的名字 */
export async function topicOf(task: Pick<Task, 'title' | 'goal' | 'repoPath'>): Promise<Topic> {
  const projects = task.repoPath
    ? [path.basename(task.repoPath), (await new ProjectResolver().resolve(task.repoPath)).name]
    : [];
  return { title: task.title, goal: plainGoal(task.goal), projects: [...new Set(projects)] };
}
