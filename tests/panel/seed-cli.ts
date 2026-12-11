// 生成面板演示数据：npx tsx tests/panel/seed-cli.ts <空目录>
import { existsSync, readdirSync } from 'node:fs';
import { seedPanelDemo } from './seed.js';

const home = process.argv[2];
if (!home) throw new Error('用法：npx tsx tests/panel/seed-cli.ts <空目录>');
if (existsSync(home) && readdirSync(home).length) throw new Error(`${home} 不是空目录，不往里写演示数据`);
const r = seedPanelDemo(home);
console.log(JSON.stringify(r, null, 2));
