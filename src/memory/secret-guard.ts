export interface SecretRule {
  readonly name: string;
  readonly pattern: RegExp;
}

/**
 * 12 条确定性密钥与凭据硬拦截规则。
 * 所有正则均不带 g 标志，避免多次调用 test() 产生 lastIndex 状态污染。
 */
export const SECRET_RULES: readonly SecretRule[] = [
  {
    name: '私钥块',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    name: 'OpenAI / Anthropic Key',
    pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  },
  {
    name: 'GitHub Token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/,
  },
  {
    name: 'AWS Access Key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    name: 'Google API Key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    name: 'Slack Token',
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  },
  {
    name: 'JWT',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  },
  {
    name: '通用凭据赋值',
    pattern: /\b(?:password|passwd|pwd|api[_-]?key|secret|access[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9_\-/+=.]{12,}/i,
  },
  {
    name: 'Stripe Key',
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  },
  {
    name: '数据库连接串凭据',
    pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]{6,}@[^\s/]+/i,
  },
  {
    name: 'Bearer Token',
    pattern: /\bBearer\s+[A-Za-z0-9._\-+/=]{20,}/i,
  },
  {
    name: '中文凭据赋值',
    pattern: /(?:密码|口令|密钥|秘钥|令牌)\s*(?:(?:是|为)\s*[:：=]?|[:：=])\s*["'「『]?[A-Za-z0-9_\-/+=.@#$%^&*!]{8,}/,
  },
];

export class SecretDetectedError extends Error {
  readonly matchedRules: string[];

  constructor(matchedRules: string[], message?: string) {
    const uniqueRules = Array.from(new Set(matchedRules));
    const defaultMessage = `检测到疑似密钥或敏感凭据（命中规则：${uniqueRules.join('、')}），已拦截写入。请脱敏移除后再重试。`;
    super(message ?? defaultMessage);
    this.name = 'SecretDetectedError';
    this.matchedRules = uniqueRules;
  }
}

export function scanSecrets(text: string): string[] {
  if (!text) {
    return [];
  }
  const matched = new Set<string>();
  for (const rule of SECRET_RULES) {
    if (rule.pattern.test(text)) {
      matched.add(rule.name);
    }
  }
  return Array.from(matched);
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

export function assertNoSecrets(input: unknown): void {
  const texts: string[] = [];
  collectStrings(input, texts);
  const matched = texts.flatMap((text) => scanSecrets(text));
  if (matched.length > 0) {
    throw new SecretDetectedError(matched);
  }
}
