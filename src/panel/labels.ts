import type { Tone } from './types.js';

// 审计事件 → 中文说明和色调。detail 来自数据库，只取需要的字段拼进说明。

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const OUTCOME: Record<string, string> = {
  completed: '正常结束',
  failed: '运行失败',
  timeout: '超时被终止',
  interrupted: '被中断',
  start_failed: '没能启动',
};

const REPORT: Record<string, string> = { done: '做完了', question: '有问题', failed: '没做成' };

const TRIGGER: Record<string, string> = {
  relay: '接力派遣',
  wake: '叫醒来看留言',
  reply: '收到回复，接着干',
  tidy: '整理记忆，请它看看',
};

export function auditLabel(event: string, detailRaw: unknown, dispatchId: number | null): { label: string; tone: Tone } {
  const d = obj(detailRaw);
  const dn = dispatchId !== null ? `d${dispatchId}` : '';
  switch (event) {
    case 'task_created':
      return { label: '建了任务', tone: 'data' };
    case 'task_status':
      return { label: `任务状态改为 ${String(d.status ?? '')}`.trim(), tone: 'nominal' };
    case 'coordination_claimed':
      return { label: `协调权从 ${String(d.from ?? '?')} 交给 ${String(d.to ?? '?')}`, tone: 'data' };
    case 'dispatch_created':
      return { label: `${TRIGGER[String(d.trigger ?? '')] ?? '新建派遣'} ${dn}（${String(d.vendor ?? '?')} ${d.mode === 'write' ? '写' : '读'}）`, tone: 'data' };
    case 'auto_relay':
      return { label: `上一步做完，自动启动了 ${String(d.step ?? '')}（${dn}）`, tone: 'data' };
    case 'relay_stopped':
      return { label: `自动接力停下：${String(d.message ?? '')}`, tone: 'caution' };
    case 'dispatch_claimed':
      return { label: `runner 领取了 ${dn}`, tone: 'data' };
    case 'runner_detached':
      return { label: `后台 runner 启动`, tone: 'data' };
    case 'worker_spawned':
      return { label: `worker 进程启动（pid ${String(d.pid ?? '?')}）`, tone: 'data' };
    case 'run_finished': {
      const h = obj(d.handoff);
      const how = h.mode === 'resume' ? `续会话交接，约 ${String(h.estimatedTokens ?? '?')} tokens` : `完整交接，约 ${String(h.estimatedTokens ?? '?')} tokens`;
      const outcome = String(d.outcome ?? '');
      return { label: `worker ${OUTCOME[outcome] ?? outcome}（${how}）`, tone: outcome === 'completed' ? 'nominal' : 'critical' };
    }
    case 'write_checked': {
      const gates = Array.isArray(d.gates) ? d.gates.map(obj) : [];
      const bad = gates.find((g) => g.passed === false);
      const files = Number(d.filesChanged ?? 0);
      if (bad) return { label: `门禁拦截：${String(bad.command ?? '')}（exit ${String(bad.exitCode ?? '?')}）`, tone: 'critical' };
      if (files === 0) return { label: '没有改动任何文件', tone: 'caution' };
      return { label: `改动 ${files} 个文件${gates.length ? '，门禁通过' : ''}${d.commit ? '，已提交到派遣分支' : ''}`, tone: 'nominal' };
    }
    case 'dispatch_reported':
      return d.outcome === 'succeeded' ? { label: `${dn} 成功`, tone: 'nominal' } : { label: `${dn} 失败`, tone: 'critical' };
    case 'workflow_report':
      return { label: `worker 交了回报（${REPORT[String(d.status ?? '')] ?? '没按协议'}）`, tone: 'data' };
    case 'report_missing':
      return { label: 'worker 没按协议给回报', tone: 'caution' };
    case 'resume_failed':
      return { label: '原生会话续不上，丢弃游标后用新会话重来', tone: 'caution' };
    case 'session_dropped':
      return { label: '丢弃了会话游标', tone: 'caution' };
    case 'abandoned':
      return { label: d.reason === 'replaced' ? `${dn} 被新派遣替换` : `${dn} 被放弃${d.reason ? `：${String(d.reason)}` : ''}`, tone: 'caution' };
    case 'stale_dispatch':
      return { label: `${dn} 迟到的回报被围栏拒绝`, tone: 'caution' };
    case 'marked_unknown':
      return { label: `${dn} 的 runner 不在了，结果未知`, tone: 'caution' };
    case 'reconciled':
      return { label: `人工对账：${d.outcome === 'succeeded' ? '成功' : '失败'}`, tone: 'nominal' };
    case 'circuit_reset':
      return { label: '熔断已重置', tone: 'nominal' };
    case 'approval_requested':
      return { label: `申请审批：${String(d.action ?? '')}`, tone: 'caution' };
    case 'approval_decided': {
      const by = obj(d.by);
      const who = by.actor === 'human' ? '人' : by.actor === 'agent' ? `Agent ${String(by.name ?? '')}`.trim() : '';
      return { label: `审批${d.decision === 'approved' ? '已批准' : '已拒绝'}${who ? `（${who}）` : ''}`, tone: 'nominal' };
    }
    case 'approval_expired':
      return { label: '审批过期（不等于批准）', tone: 'caution' };
    case 'approval_forbidden':
      return { label: 'Agent 试图代批人类审批，被拒', tone: 'critical' };
    case 'settings_changed': {
      const changes = Array.isArray(d.changes) ? d.changes.map(obj) : [];
      return { label: `改了设置：${changes.map((c) => String(c.key)).join('、') || '无'}`, tone: 'data' };
    }
    default:
      return { label: event, tone: 'data' };
  }
}
